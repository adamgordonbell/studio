//! Heavy layers drawn ahead. A photo card's entrance is a dozen motion samples, each an opacity layer holding the
//! plate and its depth slices, the photo cut out over them and the titles, every picture blurred in a layer of its
//! own: 125 ops, some 80 full-frame blurs, 15-40 ms of GPU a frame on an M5 Pro with the GPU to itself and several
//! times that when other apps share it. Drawn as the frame comes up, the GPU falls behind for the length of the
//! entrance and the picture stops while the sound goes on.
//!
//! Such a run of ops needs no video (stills only: the plate, the slices, the photo, its masks), so it can be drawn
//! before its frame is due, the way the decoders have video frames ready: onto a clear frame-size texture, one
//! motion sample per pass, a pass only when the GPU has finished the last, and kept (within a budget) for every
//! later showing and replay. When the frame comes up the export's own `compose_with` draws the video ops under it
//! and lays the finished run over them. A run starts and ends outside every opacity layer, so nothing in it reads
//! what is under it: the result is the same picture, to rounding (the run's faint motion samples blend on a clear
//! 8-bit frame instead of over the picture: up to 6/255 apart, about 1 on average, in an entrance's first frames).
//! STUDIO_PREVIEW_AHEAD=0 draws every frame in place.
use skia_safe::gpu::{self as sk_gpu};
use skia_safe::{Color, Image, ImageInfo, Surface};
use std::collections::HashMap;
use std::ops::Range;
use std::time::Instant;
use studio_render::drawlist::{Effect, Frame, Op};
use studio_render::needs::{op_needs, Need};

/// A run is drawn ahead when it has at least this many blurred or cut-out ops.
const MIN_WEIGHT: usize = 4;
/// The memory kept for finished runs, MB (each is one frame-size RGBA texture), or STUDIO_PREVIEW_AHEAD_MB.
fn budget_bytes() -> usize {
    std::env::var("STUDIO_PREVIEW_AHEAD_MB").ok().and_then(|v| v.parse().ok()).unwrap_or(768usize) << 20
}

/// A run of ops worth drawing ahead, and its passes (one per outermost layer: a motion sample).
#[derive(Clone, Debug, PartialEq)]
pub struct Run {
    pub ops: Range<usize>,
    pub passes: Vec<Range<usize>>,
}

/// The runs of a frame to draw ahead: each maximal stretch of ops inside opacity layers, when none of them needs a
/// video frame and enough of them are heavy.
pub fn runs(f: &Frame, k: f32) -> Vec<Run> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < f.ops.len() {
        if f.ops[i].layers().is_empty() {
            i += 1;
            continue;
        }
        let mut j = i;
        while j < f.ops.len() && !f.ops[j].layers().is_empty() {
            j += 1;
        }
        let ops = &f.ops[i..j];
        let still_only = ops.iter().all(|o| {
            let n = op_needs(o, k);
            !matches!(n.picture, Some(Need::Video { .. })) && !matches!(n.matte, Some(Need::Video { .. }))
        });
        let weight = ops
            .iter()
            .filter(|o| {
                matches!(o, Op::Occluder(_))
                    || o.picture().is_some_and(|p| p.effects.iter().any(|e| matches!(e, Effect::Blur { .. })))
            })
            .count();
        if still_only && weight >= MIN_WEIGHT {
            let mut passes = Vec::new();
            let mut a = i;
            for b in i + 1..=j {
                if b == j || f.ops[b].layers()[0].id != f.ops[a].layers()[0].id {
                    passes.push(a..b);
                    a = b;
                }
            }
            out.push(Run { ops: i..j, passes });
        }
        i = j;
    }
    out
}

/// A run being drawn: its texture and the next pass.
struct Work {
    fi: usize,
    run: Run,
    next: usize,
    surface: Surface,
}

#[derive(Default, Clone, Copy)]
pub struct AheadStats {
    pub passes: u64,
    pub runs: u64,
    pub cpu_ms: f64,
    pub evicted: u64,
    /// frames shown with a run drawn ahead / with a run that was not ready and was drawn in place
    pub hits: u64,
    pub misses: u64,
}

pub struct Ahead {
    /// every frame's runs, by frame index
    runs: Vec<(usize, Run)>,
    done: HashMap<(usize, usize), Image>,
    bytes: usize,
    budget: usize,
    work: Option<Work>,
    /// an empty command buffer committed after the last pass: complete once the GPU has done the pass
    fence: Option<metal::CommandBuffer>,
    pub stats: AheadStats,
}

impl Ahead {
    pub fn new(frames: &[Frame], k: f32) -> Ahead {
        let mut a = Ahead {
            runs: Vec::new(),
            done: HashMap::new(),
            bytes: 0,
            budget: budget_bytes(),
            work: None,
            fence: None,
            stats: AheadStats::default(),
        };
        a.reset(frames, k);
        a
    }

    /// A new list (or a patch): find the runs again; drop every finished one (its stills may have changed).
    pub fn reset(&mut self, frames: &[Frame], k: f32) {
        // STUDIO_PREVIEW_AHEAD=0: draw every frame in place, as before
        if std::env::var("STUDIO_PREVIEW_AHEAD").is_ok_and(|v| v == "0") {
            self.runs.clear();
            self.done.clear();
            self.bytes = 0;
            self.work = None;
            return;
        }
        self.runs =
            frames.iter().enumerate().flat_map(|(fi, f)| runs(f, k).into_iter().map(move |r| (fi, r))).collect();
        self.done.clear();
        self.bytes = 0;
        self.work = None;
    }

    /// A patch: find these frames' runs again and drop what was drawn for them (their ops changed: type, timing);
    /// every other frame keeps what it has.
    pub fn reset_frames(&mut self, frames: &[Frame], k: f32, idxs: &[usize]) {
        if std::env::var("STUDIO_PREVIEW_AHEAD").is_ok_and(|v| v == "0") {
            return;
        }
        let set: std::collections::HashSet<usize> = idxs.iter().copied().collect();
        if self.work.as_ref().is_some_and(|w| set.contains(&w.fi)) {
            self.work = None;
        }
        let gone: Vec<(usize, usize)> = self.done.keys().filter(|(fi, _)| set.contains(fi)).copied().collect();
        for key in gone {
            if let Some(img) = self.done.remove(&key) {
                self.bytes -= (img.width() * img.height() * 4) as usize;
            }
        }
        self.runs.retain(|(fi, _)| !set.contains(fi));
        for &fi in idxs {
            if let Some(f) = frames.get(fi) {
                self.runs.extend(runs(f, k).into_iter().map(|r| (fi, r)));
            }
        }
        self.runs.sort_by_key(|(fi, r)| (*fi, r.ops.start));
    }

    /// Every run of the frame is drawn.
    pub fn ready(&self, fi: usize) -> bool {
        self.runs.iter().filter(|(i, _)| *i == fi).all(|(i, r)| self.done.contains_key(&(*i, r.ops.start)))
    }

    pub fn has_runs(&self, fi: usize) -> bool {
        self.runs.iter().any(|(i, _)| *i == fi)
    }

    /// The frame's runs drawn ahead, in op order; a run not ready yet is left out (it is drawn in place).
    pub fn drawn(&mut self, fi: usize) -> Vec<(Range<usize>, Image)> {
        let mut out = Vec::new();
        let mut missed = false;
        for (i, r) in &self.runs {
            if *i != fi {
                continue;
            }
            match self.done.get(&(fi, r.ops.start)) {
                Some(img) => out.push((r.ops.clone(), img.clone())),
                None => missed = true,
            }
        }
        if missed {
            self.stats.misses += 1;
        } else if !out.is_empty() {
            self.stats.hits += 1;
        }
        out
    }

    fn gpu_busy(&mut self) -> bool {
        match &self.fence {
            Some(cb) => {
                use metal::MTLCommandBufferStatus::*;
                if matches!(cb.status(), Completed | Error) {
                    self.fence = None;
                    false
                } else {
                    true
                }
            }
            None => false,
        }
    }

    /// Forward distance from the playhead (what comes up soonest is nearest; what is behind it comes up last).
    fn dist(&self, fi: usize, cur: usize, n: usize) -> usize {
        if fi >= cur {
            fi - cur
        } else {
            n + fi - cur
        }
    }

    /// The nearest run ahead of `cur` not drawn yet (index into `runs`).
    fn next_target(&self, cur: usize, n: usize) -> Option<usize> {
        let n = n.max(1);
        self.runs
            .iter()
            .enumerate()
            .filter(|(_, (fi, r))| !self.done.contains_key(&(*fi, r.ops.start)))
            .min_by_key(|(_, (fi, _))| self.dist(*fi, cur, n))
            .map(|(k, _)| k)
    }

    /// Room for one more finished run of `bytes`, for a frame at forward distance `d`: drop finished runs further
    /// away than it. False when there is no room (everything kept is nearer).
    fn make_room(&mut self, bytes: usize, d: usize, cur: usize, n: usize) -> bool {
        while self.bytes + bytes > self.budget {
            let far = self.done.keys().copied().max_by_key(|(fi, _)| self.dist(*fi, cur, n));
            match far {
                Some(key) if self.dist(key.0, cur, n) > d => {
                    if let Some(img) = self.done.remove(&key) {
                        self.bytes -= (img.width() * img.height() * 4) as usize;
                        self.stats.evicted += 1;
                    }
                }
                _ => return false,
            }
        }
        true
    }

    /// Draw passes ahead: when the GPU has finished the last one, at most `max_passes` and for at most `cpu_ms`.
    /// Returns whether there is more to do.
    #[allow(clippy::too_many_arguments)]
    pub fn step(
        &mut self,
        r: &mut studio_render::draw::Renderer,
        frames: &[Frame],
        info: &ImageInfo,
        cur: usize,
        max_passes: usize,
        cpu_ms: f64,
    ) -> bool {
        let t = Instant::now();
        let n = frames.len();
        let mut passes = 0;
        while passes < max_passes && t.elapsed().as_secs_f64() * 1e3 < cpu_ms {
            if self.gpu_busy() {
                break;
            }
            if self.work.is_none() {
                let Some(k) = self.next_target(cur, n) else {
                    self.stats.cpu_ms += t.elapsed().as_secs_f64() * 1e3;
                    return false;
                };
                let (fi, run) = self.runs[k].clone();
                // the frame's own 8-bit format: what drawing in place blends in (half floats land further from it)
                let bytes = (info.width() * info.height() * 4) as usize;
                if !self.make_room(bytes, self.dist(fi, cur, n), cur, n) {
                    return false;
                }
                let studio_render::gpu::Backend::Metal(g) = &mut r.backend else { return false };
                // not budgeted: a finished run is kept, never purged for the stills' textures (or they for it)
                let Some(surface) = sk_gpu::surfaces::render_target(
                    &mut g.ctx,
                    sk_gpu::Budgeted::No,
                    info,
                    None,
                    sk_gpu::SurfaceOrigin::TopLeft,
                    None,
                    false,
                    None,
                ) else {
                    return false;
                };
                self.work = Some(Work { fi, run, next: 0, surface });
            }
            let w = self.work.as_mut().unwrap();
            let f = &frames[w.fi];
            let pass = w.run.passes[w.next].clone();
            // the run's own pictures: stills only (a still matte is read in draw.rs's inputs)
            let mut images: Vec<Option<Image>> = vec![None; f.ops.len()];
            for i in pass.clone() {
                if let Some(Need::Still(src)) = op_needs(&f.ops[i], r.k).picture {
                    images[i] = r.still(src);
                }
            }
            r.set_mattes(Vec::new());
            let canvas = w.surface.canvas();
            canvas.reset_matrix();
            if w.next == 0 {
                canvas.clear(Color::TRANSPARENT);
            }
            canvas.scale((r.k, r.k));
            if let Err(e) = r.draw_ops(canvas, f, &images, pass) {
                eprintln!("⚠ preview: drawing frame {} ahead: {e:#}", f.frame);
            }
            r.backend.flush();
            if let studio_render::gpu::Backend::Metal(g) = &r.backend {
                let cb = g.queue().new_command_buffer().to_owned();
                cb.commit();
                self.fence = Some(cb);
            }
            self.stats.passes += 1;
            passes += 1;
            w.next += 1;
            if w.next == w.run.passes.len() {
                let mut w = self.work.take().unwrap();
                let img = w.surface.image_snapshot();
                self.bytes += (img.width() * img.height() * 4) as usize;
                self.done.insert((w.fi, w.run.ops.start), img);
                self.stats.runs += 1;
            }
        }
        self.stats.cpu_ms += t.elapsed().as_secs_f64() * 1e3;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(ops: &str) -> Frame {
        serde_json::from_str(&format!(r#"{{"frame":0,"tMs":0,"ops":[{ops}]}}"#)).unwrap()
    }
    const PIC: &str = r#""z":0,"layer":"x","crop":{"x":0,"y":0,"w":10,"h":10},"dst":{"x":0,"y":0,"w":10,"h":10},"cornerRadius":{"rx":0,"ry":0},"opacity":1"#;

    fn still(layer: &str, blur: bool) -> String {
        let fx = if blur { r#"{"type":"blur","sigmaX":4,"sigmaY":4,"stage":"layer"}"# } else { "" };
        format!(
            r#"{{{PIC},"src":"a.png","srcTimeMs":0,"still":true,"effects":[{fx}],"layers":[{{"id":"{layer}","opacity":0.5}}]}}"#
        )
    }

    #[test]
    fn a_heavy_still_run_in_layers_is_drawn_ahead_one_layer_a_pass() {
        let video = format!(r#"{{{PIC},"src":"v.mp4","srcTimeMs":0,"effects":[]}}"#);
        let ops = [
            video.clone(),
            still("s0", true),
            still("s0", true),
            still("s1", true),
            still("s1", true),
            still("s1", false),
            video,
        ]
        .join(",");
        let r = runs(&frame(&ops), 1.0);
        assert_eq!(r, vec![Run { ops: 1..6, passes: vec![1..3, 3..6] }]);
    }

    #[test]
    fn a_light_run_or_one_with_video_is_drawn_in_place() {
        let light = [still("s0", true), still("s0", false)].join(",");
        assert!(runs(&frame(&light), 1.0).is_empty());
        let video = format!(
            r#"{{{PIC},"src":"v.mp4","srcTimeMs":0,"effects":[{{"type":"blur","sigmaX":4,"sigmaY":4,"stage":"layer"}}],"layers":[{{"id":"s0","opacity":1}}]}}"#
        );
        let ops = [still("s0", true), still("s0", true), still("s0", true), video].join(",");
        assert!(runs(&frame(&ops), 1.0).is_empty());
    }
}
