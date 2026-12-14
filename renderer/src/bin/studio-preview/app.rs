//! The player: the playhead and the clock, what the decoders are asked for, drawing a frame with the export's
//! draw code (draw::Renderer::compose), the window, input, frame comments, and reloading after a recompile.
use crate::audio::{Audio, Pcm};
use crate::bench::{Bench, Stats};
use crate::list::{List, Patch};
use crate::media::{self, Decoder};
use crate::ui;
use anyhow::{anyhow, Context, Result};
use foreign_types_shared::{ForeignType, ForeignTypeRef};
use skia_safe::gpu::{self as sk_gpu, mtl};
use skia_safe::{ColorType, Image, Surface};
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::sync::mpsc::{channel, Receiver};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};
use studio_render::decode::{Meta, PICK_LEAD_MS};
use studio_render::draw::Renderer;
use studio_render::drawlist::{Frame, Op};
use studio_render::gpu::Backend;
use studio_render::needs::{frame_videos, op_needs, Need};
use studio_render::overlay::{clock, timecode, Script};
use winit::dpi::{LogicalPosition, LogicalSize};
use winit::event_loop::{ActiveEventLoop, EventLoopProxy};
use winit::raw_window_handle::{HasWindowHandle, RawWindowHandle};
use winit::window::Window;

/// Height of the strip under the picture (timeline and readout), in points.
pub const BAR: f64 = 54.0;
/// Frames decoded ahead of the playhead while playing.
const AHEAD_PLAY: usize = 24;
/// A backward step that misses the cache decodes this many frames before it too, so the next steps hit.
const BACK_FILL: usize = 12;
/// Playing and behind: how far ahead of the clock to aim the decoders.
const CATCH_UP: usize = 12;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Kind {
    Random,
    StepFwd,
    StepBack,
    Drag,
}

pub struct Pending {
    pub t0: Instant,
    pub kind: Kind,
    pub cached: bool,
}

/// What `motion preview` hands over (main.rs reads the flags).
pub struct Config {
    pub drawlist: String,
    pub public: String,
    pub fonts: String,
    pub out_dir: String,
    pub timeline: Option<String>,
    pub status: Option<String>,
    /// draw-list src → the file to decode instead (a preview proxy)
    pub proxies: HashMap<String, String>,
    pub scale: f32,
    pub width: f64,
    pub focus: bool,
    pub volume: f32,
    pub threads: i32,
    pub title: String,
}

fn stamp(path: &str) -> Option<(SystemTime, u64)> {
    std::fs::metadata(path).ok().map(|m| (m.modified().unwrap_or(SystemTime::UNIX_EPOCH), m.len()))
}

pub struct App {
    pub cfg: Config,
    proxy: EventLoopProxy<()>,
    pub list: List,
    list_stamp: Option<(SystemTime, u64)>,
    pub script: Script,
    timeline_stamp: Option<(SystemTime, u64)>,
    /// the compile's own line (compiling, failed: …), from the status file
    pub status: String,
    status_stamp: Option<(SystemTime, u64)>,
    last_poll: Instant,
    reloading: Option<(Instant, Receiver<Result<List>>)>,
    patch_stamp: Option<(SystemTime, u64)>,
    /// a patch being read: when its file change was seen
    patching: Option<(Instant, Receiver<Result<Patch>>)>,
    /// a reload swapped in, waiting for its first exact frame: when the file change was seen
    reload_shown: Option<Instant>,
    mixing: Option<Receiver<Result<Pcm>>>,

    pub r: Renderer,
    /// the composition-size frame, drawn exactly as the export draws it
    surface: Surface,
    pub decoders: HashMap<String, Decoder>,
    metas: HashMap<(String, bool), Arc<Meta>>,
    /// the op stacks already drawn once (warm): a reload warms only new ones
    warmed: HashSet<Vec<String>>,
    /// uploaded pictures: (src, frame key, mips)
    uploads: HashMap<(String, i64, bool), Image>,
    /// the last picture of each source, shown while its next frame decodes
    last_img: HashMap<String, Image>,
    pub audio: Audio,

    window: Option<Arc<Window>>,
    layer: Option<metal::MetalLayer>,
    pub win_px: (i32, i32),
    pub scale: f64,
    pub font: skia_safe::Font,

    pub playing: bool,
    pub cur: usize,
    /// the frame on screen and whether every picture in it was the frame asked for
    pub shown: Option<(usize, bool)>,
    pub dirty: bool,
    pub woke: bool,
    pub quit: bool,
    cursor: (f64, f64),
    pub shift: bool,
    pub cmd: bool,
    pub dragging: bool,
    pub drag_to: Option<usize>,
    lead_until: usize,
    stale_run: u32,
    /// this play run, for the line logged when it stops (see `log_play_run`)
    run: PlayRun,
    last_grain: Instant,
    pub note: Option<String>,
    pub comments: u32,
    pub flash: Option<(String, Instant)>,

    pub pending: Option<Pending>,
    pub last_lat: f64,
    pub fps_now: f64,
    last_present: Option<Instant>,
    pub shot: Option<String>,
    pub stats: Stats,
    pub bench: Option<Bench>,
}

impl App {
    pub fn new(cfg: Config, bench: Option<Bench>, proxy: EventLoopProxy<()>) -> Result<App> {
        let t0 = Instant::now();
        let list = List::load(&cfg.drawlist)?;
        let list_stamp = stamp(&cfg.drawlist);
        let script = cfg.timeline.as_deref().map(Script::load).unwrap_or_default();
        let timeline_stamp = cfg.timeline.as_deref().and_then(stamp);
        let backend = Backend::new("metal")?;
        let k = list.header.render_scale * cfg.scale;
        let mut r = Renderer::new(backend, &cfg.public, &cfg.fonts, k);
        // the draw list's own font files and fallback chain, as studio-render draws with (docs/fonts.md)
        r.fonts.use_header(&list.header_line, &cfg.public)?;
        let (w, h) = ((list.header.width as f32 * k).round() as i32, (list.header.height as f32 * k).round() as i32);
        let surface = r.backend.surface(w, h)?;
        let audio = Audio::start(cfg.volume);
        let tf = studio_render::overlay::mono();
        let mut app = App {
            proxy,
            list,
            list_stamp,
            script,
            timeline_stamp,
            status: String::new(),
            status_stamp: None,
            last_poll: Instant::now(),
            reloading: None,
            // a patch left from before this window opened is not for its list
            patch_stamp: stamp(&format!(
                "{}.patch.jsonl",
                cfg.drawlist.strip_suffix(".jsonl").unwrap_or(&cfg.drawlist)
            )),
            patching: None,
            reload_shown: None,
            mixing: None,
            r,
            surface,
            decoders: HashMap::new(),
            metas: HashMap::new(),
            warmed: HashSet::new(),
            uploads: HashMap::new(),
            last_img: HashMap::new(),
            audio,
            window: None,
            layer: None,
            win_px: (0, 0),
            scale: 1.0,
            font: skia_safe::Font::from_typeface(tf, 11.0),
            playing: false,
            cur: 0,
            shown: None,
            dirty: true,
            woke: false,
            quit: false,
            cursor: (0.0, 0.0),
            shift: false,
            cmd: false,
            dragging: false,
            drag_to: None,
            lead_until: 0,
            stale_run: 0,
            run: PlayRun::default(),
            last_grain: Instant::now(),
            note: None,
            comments: 0,
            flash: None,
            pending: None,
            last_lat: 0.0,
            fps_now: 0.0,
            last_present: None,
            shot: None,
            stats: Stats::default(),
            bench,
            cfg,
        };
        app.open_decoders()?;
        app.mix_audio();
        app.plan(0..8);
        app.stats.startup_ms = t0.elapsed().as_secs_f64() * 1e3;
        Ok(app)
    }

    // ---- sources ----

    fn file_of(&self, src: &str) -> String {
        self.cfg.proxies.get(src).cloned().unwrap_or_else(|| self.r.pool.path(src))
    }

    /// A decoder for every video the list shows; one whose file changed since it was opened is opened again.
    fn open_decoders(&mut self) -> Result<()> {
        let want = self.list.videos();
        let names: HashSet<&String> = want.iter().map(|(s, _)| s).collect();
        self.decoders.retain(|k, _| names.contains(k));
        for (src, alpha) in &want {
            let file = self.file_of(src);
            let now = media::stamp(&file);
            if let Some(d) = self.decoders.get(src) {
                if d.stamp == now && d.meta.alpha == *alpha && d.meta.path == file {
                    continue;
                }
            }
            let key = (file.clone(), *alpha);
            let meta = match self.metas.get(&key) {
                Some(m) if self.decoders.get(src).map(|d| d.stamp == now).unwrap_or(true) => m.clone(),
                _ => {
                    let m = Arc::new(Meta::probe(&file, *alpha)?);
                    self.metas.insert(key, m.clone());
                    m
                }
            };
            let p = self.proxy.clone();
            let d = Decoder::open(
                meta,
                self.cfg.threads,
                Arc::new(move || {
                    let _ = p.send_event(());
                }),
            )
            .with_context(|| format!("opening {src}"))?;
            self.decoders.insert(src.clone(), d);
            self.uploads.retain(|k, _| &k.0 != src);
            self.last_img.remove(src);
        }
        Ok(())
    }

    fn mix_audio(&mut self) {
        let tracks = self.list.header.audio.clone();
        let public = self.cfg.public.clone();
        let to_ms = self.list.duration_ms;
        let (tx, rx) = channel();
        let p = self.proxy.clone();
        std::thread::spawn(move || {
            let path = |s: &str| if s.starts_with('/') { s.to_string() } else { format!("{public}/{s}") };
            let _ = tx.send(Pcm::mix(&tracks, &path, to_ms));
            let _ = p.send_event(());
        });
        self.mixing = Some(rx);
    }

    // ---- window ----

    pub fn open_window(&mut self, el: &ActiveEventLoop) -> Result<()> {
        if self.window.is_some() {
            return Ok(());
        }
        let w = self.cfg.width;
        let h = (w * self.list.header.height as f64 / self.list.header.width as f64).round() + BAR;
        let attrs = Window::default_attributes()
            .with_title(&self.cfg.title)
            .with_inner_size(LogicalSize::new(w, h))
            .with_min_inner_size(LogicalSize::new(320.0, 180.0 + BAR))
            .with_position(LogicalPosition::new(40.0, 60.0))
            .with_resizable(true)
            .with_active(self.cfg.focus);
        let window = Arc::new(el.create_window(attrs)?);
        let Backend::Metal(g) = &self.r.backend else { return Err(anyhow!("the preview needs Metal")) };
        let layer = metal::MetalLayer::new();
        layer.set_device(g.metal_device());
        layer.set_pixel_format(metal::MTLPixelFormat::BGRA8Unorm);
        layer.set_presents_with_transaction(false);
        layer.set_framebuffer_only(false); // so a screenshot can be read back
        layer.set_opaque(true);
        unsafe {
            use objc2::runtime::AnyObject;
            // the frame's numbers are sRGB-encoded, as the export writes them: say so, or a P3 panel oversaturates
            let cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
            let lp = layer.as_ptr() as *mut AnyObject;
            let _: () = objc2::msg_send![lp, setColorspace: cs];
            CGColorSpaceRelease(cs);
            match window.window_handle()?.as_raw() {
                RawWindowHandle::AppKit(h) => {
                    let view = h.ns_view.as_ptr() as *mut AnyObject;
                    let _: () = objc2::msg_send![view, setWantsLayer: true];
                    let _: () = objc2::msg_send![view, setLayer: lp];
                }
                _ => return Err(anyhow!("not an AppKit window")),
            }
        }
        self.window = Some(window);
        self.layer = Some(layer);
        self.resized();
        self.warm();
        Ok(())
    }

    pub fn resized(&mut self) {
        let (Some(w), Some(l)) = (&self.window, &self.layer) else { return };
        let s = w.inner_size();
        self.scale = w.scale_factor();
        self.win_px = (s.width.max(1) as i32, s.height.max(1) as i32);
        l.set_drawable_size(core_graphics_types::geometry::CGSize::new(s.width as f64, s.height as f64));
        self.font.set_size(11.0 * self.scale as f32);
        self.dirty = true;
    }

    /// Draw each kind of op stack in the list once, with grey stand-ins for the pictures, so Skia builds its Metal
    /// pipelines now rather than in the middle of playback (a first graded, blurred, rounded picture stalls for as
    /// long as its shaders take to compile).
    fn warm(&mut self) {
        self.warm_frames(0..self.list.frames.len());
    }

    /// warm, for these frames only (a patch's)
    fn warm_frames(&mut self, idxs: impl IntoIterator<Item = usize>) {
        let t = Instant::now();
        let mut greys: HashMap<(String, bool), Image> = HashMap::new();
        let mut seen = std::mem::take(&mut self.warmed);
        let mut kinds = 0;
        for fi in idxs {
            let f = &self.list.frames[fi];
            let sig: Vec<String> = f.ops.iter().map(|o| self.signature(o)).collect();
            if !seen.insert(sig) {
                continue;
            }
            let mut images = Vec::with_capacity(f.ops.len());
            // this frame's own mattes, never the last rendered frame's, which set_mattes left by op index: grey
            // stand-ins for every video, the real image for a still (as render() does)
            let mut mattes = Vec::with_capacity(f.ops.len());
            for op in &f.ops {
                let n = op_needs(op, self.r.k);
                let mut input = |need: Option<Need>| match need {
                    Some(Need::Still(src)) => self.r.still(src),
                    Some(Need::Video { src, mips, .. }) => grey(&mut self.r, &self.decoders, &mut greys, src, mips),
                    None => None,
                };
                images.push(input(n.picture));
                mattes.push(input(n.matte));
            }
            self.r.set_mattes(mattes);
            let f = &self.list.frames[fi];
            if let Err(e) = self.r.compose(self.surface.canvas(), &self.list.header, f, &images) {
                eprintln!("⚠ preview: warm-up of frame {}: {e:#}", f.frame);
            }
            self.r.backend.flush();
            kinds += 1;
        }
        if let Backend::Metal(g) = &mut self.r.backend {
            let _ = g.ctx.flush_submit_and_sync_cpu();
        }
        // the next render sets its own; until then no stand-in is left by op index
        self.r.set_mattes(Vec::new());
        self.warmed = seen;
        self.stats.warm_ms += t.elapsed().as_secs_f64() * 1e3;
        self.stats.warm_kinds += kinds;
    }

    fn signature(&self, o: &Op) -> String {
        match o {
            Op::Picture(p) => {
                let fx: String = p
                    .effects
                    .iter()
                    .map(|e| match e {
                        studio_render::drawlist::Effect::Grade { .. } => "g".to_string(),
                        // the look and teeth are runtime shaders (effects.rs): one kind each, and a LUT is a
                        // child shader of its own
                        studio_render::drawlist::Effect::Look(l) => format!("l{}", l.lut.is_some()),
                        studio_render::drawlist::Effect::Teeth(_) => "t".to_string(),
                        studio_render::drawlist::Effect::Blur { stage, group, .. } => {
                            format!("b{stage}{}", group.is_some())
                        }
                        studio_render::drawlist::Effect::Smear { kind, samples, .. } => format!("s{kind}{samples}"),
                        studio_render::drawlist::Effect::ZoomBlur { group, .. } => format!("z{group}"),
                    })
                    .collect();
                format!(
                    "p{}{}{}|{fx}|{}{}{}{}{}{}{}|{}|{}",
                    p.src,
                    p.still,
                    p.alpha,
                    p.corner_radius.rx > 0.0,
                    p.opacity < 1.0,
                    p.blend.as_deref().unwrap_or(""),
                    p.border.is_some(),
                    p.shadow.is_some(),
                    p.rotation.is_some(),
                    p.clip.is_some(),
                    p.layers.len(),
                    self.r.wants_mips(p)
                )
            }
            Op::Fill(f) => {
                format!("f{}{}{}{}", f.corner_radius.rx > 0.0, f.border.is_some(), f.shadow.is_some(), f.layers.len())
            }
            Op::Caption(c) => format!("c{}{}{}", c.plate.is_some(), c.stroke_ratio.is_some(), c.text_shadow.is_some()),
            // an occluder: the picture and its matte (layers.rs); a text run through type.rs
            Op::Occluder(_) => "o".to_string(),
            Op::Text(t) => format!("t{}{}", t.stroke.is_some(), t.shadow.is_some()),
            // a mark's strokes (stroke.rs): what changes the pipeline is the blend, the shadow and the cap
            Op::Stroke(s) => format!("s{}{}{}", s.blend.as_deref().unwrap_or(""), s.shadow.is_some(), s.cap),
            // a chart's line or area (path.rs)
            Op::Path(p) => format!("p{}{}{}", p.stroke.is_some(), p.fill.is_some(), p.blur.is_some()),
        }
    }

    // ---- time ----

    pub fn fps(&self) -> f64 {
        self.list.header.fps
    }
    pub fn len(&self) -> usize {
        self.list.frames.len()
    }
    /// The composition frame number at index `i`.
    pub fn frame_no(&self, i: usize) -> u32 {
        self.list.frames[i].frame
    }
    /// Composition time of index `i`, ms.
    pub fn ms(&self, i: usize) -> f64 {
        self.frame_no(i) as f64 * 1e3 / self.fps()
    }

    /// Tell each decoder which of its frames to have, in the order of the timeline frames given.
    fn plan(&mut self, idxs: std::ops::Range<usize>) {
        let idxs = idxs.start.min(self.len())..idxs.end.min(self.len());
        let mut wanted: HashMap<&str, Vec<f64>> = HashMap::new();
        for i in idxs {
            // every video frame the export decodes for this frame: pictures and mattes (studio_render::needs)
            for (src, t) in frame_videos(&self.list.frames[i], self.r.k).filter_map(|n| n.video()) {
                let t = t + PICK_LEAD_MS;
                let v = wanted.entry(src).or_default();
                if !v.iter().any(|x| (x - t).abs() < 1e-6) {
                    v.push(t);
                }
            }
        }
        let cur = &self.list.frames[self.cur];
        for (src, d) in &self.decoders {
            let w = wanted.remove(src.as_str()).unwrap_or_default();
            let center = frame_videos(cur, self.r.k)
                .filter_map(|n| n.video())
                .find_map(|(s, t)| (s == src).then_some(t + PICK_LEAD_MS))
                .or(w.first().copied());
            match center {
                Some(c) => d.want(w, c),
                None => d.want(w, f64::NAN),
            }
        }
    }

    pub fn all_cached(&self, i: usize) -> bool {
        frame_videos(&self.list.frames[i], self.r.k)
            .filter_map(|n| n.video())
            .all(|(src, t)| self.decoders.get(src).map(|d| d.has(t + PICK_LEAD_MS)).unwrap_or(true))
    }

    // ---- transport ----

    /// One stderr line per play run, so a stutter can be told from the video itself: how long it played, frames shown,
    /// dropped (and where, as composition frames), shown late (a neighbouring picture), catch-ups, and the load average.
    fn log_play_run(&mut self) {
        let r = &self.run;
        let Some(t0) = r.t0 else { return };
        let secs = t0.elapsed().as_secs_f64();
        let shown = self.stats.presented - r.presented0;
        let dropped = self.stats.dropped - r.dropped0;
        let stale = self.stats.stale - r.stale0;
        let catch_ups = self.stats.catch_ups - r.catch_ups0;
        let fps = if secs > 0.0 { shown as f64 / secs } else { 0.0 };
        let first = self.list.frames.get(r.from).map(|f| f.frame).unwrap_or(0);
        let last = self.list.frames.get(self.cur).map(|f| f.frame).unwrap_or(0);
        let at = if r.drops.is_empty() {
            String::new()
        } else {
            let mut v: Vec<String> = r.drops.iter().take(12).map(|(f, n)| format!("{f}+{n}")).collect();
            if r.drops.len() > 12 {
                v.push(format!("… {} more", r.drops.len() - 12));
            }
            format!("  at {}", v.join(" "))
        };
        let mut load = [0f64; 3];
        let load = if unsafe { libc::getloadavg(load.as_mut_ptr(), 3) } == 3 {
            format!("  load {:.1} {:.1} {:.1}", load[0], load[1], load[2])
        } else {
            String::new()
        };
        eprintln!(
            "▶ play f{first}–f{last} {secs:.1}s: {shown} shown ({fps:.1} fps), dropped {dropped}, late {stale}, catch-ups {catch_ups}{load}{at}"
        );
        self.run = PlayRun::default();
    }

    pub fn toggle_play(&mut self) {
        if self.playing {
            self.playing = false;
            self.audio.pause();
            self.stats.end_play();
            self.log_play_run();
        } else {
            if self.cur + 1 >= self.len() {
                self.cur = 0;
            }
            self.pending = None;
            self.lead_until = 0;
            self.stale_run = 0;
            self.playing = true;
            self.stats.start_play();
            self.run = PlayRun::start(self.cur, &self.stats);
            self.plan(self.cur..self.cur + AHEAD_PLAY);
            self.audio.play(self.ms(self.cur));
        }
        self.dirty = true;
    }

    /// Move the paused playhead: plan the decode, play a grain, start the latency timer.
    pub fn seek(&mut self, i: usize, kind: Kind) {
        if self.playing {
            self.toggle_play();
        }
        let i = i.min(self.len() - 1);
        if i == self.cur && self.shown == Some((i, true)) {
            self.drag_to = None;
            return;
        }
        if kind != Kind::Drag || self.last_grain.elapsed() > Duration::from_millis(40) {
            self.audio.grain(self.ms(i), 60.0);
            self.last_grain = Instant::now();
        }
        self.dirty = true;
        self.drag_to = None;
        if kind == Kind::Drag && self.pending.as_ref().map(|p| p.kind == Kind::Drag).unwrap_or(false) {
            // a drag's seek is in flight: let it land and be shown, then go where the hand is by then. Chasing
            // every mouse position restarts the decoders each time and nothing is ever shown.
            self.drag_to = Some(i);
            return;
        }
        self.cur = i;
        let cached = self.all_cached(i);
        self.pending = Some(Pending { t0: Instant::now(), kind, cached });
        match kind {
            Kind::StepFwd => self.plan(i..i + 8),
            Kind::StepBack if cached => self.plan(i..i + 1),
            Kind::StepBack => {
                // the frame itself first, then the ones before it that the same decode passes through
                self.plan(i..i + 2);
                let from = i.saturating_sub(BACK_FILL);
                let mut order: Vec<usize> = vec![i];
                order.extend((from..i).rev());
                self.plan_order(&order);
            }
            Kind::Random | Kind::Drag => self.plan(i..i + 4),
        }
    }

    fn plan_order(&mut self, order: &[usize]) {
        let mut wanted: HashMap<String, Vec<f64>> = HashMap::new();
        for &i in order {
            for op in &self.list.frames[i].ops {
                if let Op::Picture(p) = op {
                    if !p.still {
                        wanted.entry(p.src.clone()).or_default().push(p.src_time_ms + PICK_LEAD_MS);
                    }
                }
            }
        }
        for (src, w) in wanted {
            if let Some(d) = self.decoders.get(&src) {
                let c = w[0];
                d.want(w, c);
            }
        }
    }

    pub fn head(&self) -> usize {
        self.drag_to.unwrap_or(self.cur)
    }

    pub fn step(&mut self, n: i64) {
        let to = (self.cur as i64 + n).clamp(0, self.len() as i64 - 1) as usize;
        let kind = if n == 1 {
            Kind::StepFwd
        } else if n == -1 {
            Kind::StepBack
        } else {
            Kind::Random
        };
        self.seek(to, kind);
    }

    // ---- input ----

    fn bar_frame(&self, x: f64) -> usize {
        let w = self.win_px.0 as f64;
        ((x / w).clamp(0.0, 1.0) * (self.len() - 1) as f64).round() as usize
    }
    pub fn on_mouse_move(&mut self, x: f64, y: f64) {
        self.cursor = (x, y);
        if self.dragging {
            self.seek(self.bar_frame(x), Kind::Drag);
        }
    }
    pub fn on_mouse(&mut self, down: bool) {
        if down && self.cursor.1 >= self.win_px.1 as f64 - BAR * self.scale {
            self.dragging = true;
            self.seek(self.bar_frame(self.cursor.0), Kind::Drag);
        } else if down {
            self.toggle_play();
        } else {
            self.dragging = false;
        }
    }

    pub fn on_key(&mut self, k: crate::K) {
        use crate::K;
        if let Some(note) = self.note.as_mut() {
            match k {
                K::Enter => {
                    if let Err(e) = self.save_comment() {
                        eprintln!("✗ comment: {e:#}");
                        self.flash = Some((format!("comment not saved: {e}"), Instant::now()));
                    }
                }
                K::Esc => self.note = None,
                K::Backspace => drop(note.pop()),
                K::Space => note.push(' '),
                K::Text(t) => note.push_str(&t),
                _ => {}
            }
            self.dirty = true;
            return;
        }
        let second = self.fps().round() as i64;
        match k {
            K::Space => self.toggle_play(),
            K::Right => self.step(if self.shift { second } else { 1 }),
            K::Left => self.step(if self.shift { -second } else { -1 }),
            K::Home => self.seek(0, Kind::Random),
            K::End => self.seek(self.len() - 1, Kind::Random),
            K::Esc => self.quit = true,
            K::Text(t) if t == "q" && !self.cmd => self.quit = true,
            K::Text(t) if t == "w" && self.cmd => self.quit = true,
            K::Text(t) if t == "y" || (t == "c" && self.cmd) => self.copy(),
            K::Text(t) if t == "c" => {
                if self.playing {
                    self.toggle_play();
                }
                self.note = Some(String::new());
                self.dirty = true;
            }
            _ => {}
        }
    }

    // ---- referring to a spot ----

    /// "frame 4512 · 2:30.400 · 00:02:30:12"
    pub fn spot(&self, i: usize) -> String {
        let n = self.frame_no(i);
        format!("frame {n} · {} · {}", clock(self.ms(i)), timecode(n, self.fps()))
    }

    pub fn copy(&mut self) {
        let text = self.spot(self.cur);
        let ok = std::process::Command::new("pbcopy")
            .stdin(std::process::Stdio::piped())
            .spawn()
            .and_then(|mut c| {
                c.stdin.take().unwrap().write_all(text.as_bytes())?;
                c.wait()
            })
            .map(|s| s.success())
            .unwrap_or(false);
        self.flash = Some((if ok { format!("copied: {text}") } else { "pbcopy failed".into() }, Instant::now()));
        self.dirty = true;
    }

    /// A frame comment: one line of out/preview-comments.jsonl and the frame as a PNG beside it
    /// (renderer/README.md § Preview describes the format).
    pub fn save_comment(&mut self) -> Result<()> {
        let note = self.note.take().unwrap_or_default();
        let exact = self.render();
        let (i, n) = (self.cur, self.frame_no(self.cur));
        let at = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH)?;
        let dir = format!("{}/preview-comments", self.cfg.out_dir);
        std::fs::create_dir_all(&dir)?;
        let png = format!("preview-comments/f{n:06}-{}.png", at.as_millis());
        save_png(&mut self.surface, &format!("{}/{png}", self.cfg.out_dir))?;
        let t_ms = self.ms(i);
        let line = serde_json::json!({
            "frame": n,
            "time": clock(t_ms),
            "timecode": timecode(n, self.fps()),
            "tMs": (t_ms * 1e3).round() / 1e3,
            "note": note,
            "png": png,
            "words": self.script.words_around(t_ms, 6, 6),
            "cue": self.script.cue_at(t_ms),
            "exact": exact,
            "drawlist": self.cfg.drawlist,
            "at": iso8601(at.as_secs()),
        });
        let path = format!("{}/preview-comments.jsonl", self.cfg.out_dir);
        let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&path)?;
        writeln!(f, "{line}")?;
        self.comments += 1;
        self.flash = Some((format!("comment saved: frame {n} → {path}"), Instant::now()));
        eprintln!("comment: frame {n} → {path}");
        Ok(())
    }

    // ---- reload ----

    /// Every 100 ms (a stat of four files): has the compile rewritten the draw list, the timeline or the status
    /// line, or written a patch?
    fn poll_files(&mut self) {
        if self.last_poll.elapsed() < Duration::from_millis(100) {
            return;
        }
        self.last_poll = Instant::now();
        if let Some(p) = &self.cfg.status {
            let s = stamp(p);
            if s != self.status_stamp {
                self.status_stamp = s;
                self.status = std::fs::read_to_string(p).unwrap_or_default().trim().to_string();
                self.dirty = true;
            }
        }
        if let Some(p) = self.cfg.timeline.clone() {
            let s = stamp(&p);
            if s != self.timeline_stamp && s.is_some() {
                self.timeline_stamp = s;
                self.script = Script::load(&p);
                self.dirty = true;
            }
        }
        // a patch first: the compile writes it before the whole list, which then names the gen the patch made
        let patch = self.patch_path();
        let s = stamp(&patch);
        if s.is_some() && s != self.patch_stamp && self.patching.is_none() && self.reloading.is_none() {
            self.patch_stamp = s;
            let (tx, rx) = channel();
            let p = self.proxy.clone();
            std::thread::spawn(move || {
                let _ = tx.send(Patch::load(&patch));
                let _ = p.send_event(());
            });
            self.patching = Some((Instant::now(), rx));
        }
        let s = stamp(&self.cfg.drawlist);
        if s.is_some() && s != self.list_stamp && self.reloading.is_none() && self.patching.is_none() {
            self.list_stamp = s;
            // the list a patch already made: nothing to read
            if List::gen_of(&self.cfg.drawlist) == Some(self.list.gen) && self.list.gen > 0 {
                return;
            }
            let (tx, rx) = channel();
            let (path, p) = (self.cfg.drawlist.clone(), self.proxy.clone());
            std::thread::spawn(move || {
                let _ = tx.send(List::load(&path));
                let _ = p.send_event(());
            });
            self.reloading = Some((Instant::now(), rx));
        }
    }

    fn patch_path(&self) -> String {
        format!("{}.patch.jsonl", self.cfg.drawlist.strip_suffix(".jsonl").unwrap_or(&self.cfg.drawlist))
    }

    /// Apply a patch read in the background: its frames replace the list's in place, while playing. Pictures
    /// already decoded and uploaded stay; a source whose file changed (a deck rendered again) is opened again.
    fn take_patch(&mut self) {
        let Some((seen, rx)) = &self.patching else { return };
        let seen = *seen;
        let Ok(got) = rx.try_recv() else { return };
        self.patching = None;
        let patch = match got {
            Ok(p) => p,
            Err(e) => {
                eprintln!("⚠ preview: the patch did not load ({e:#}); reading the whole list");
                self.list_stamp = None;
                return;
            }
        };
        let t = Instant::now();
        let first = self.list.frames[0].frame;
        let idxs: Vec<usize> = patch.frames.iter().map(|f| f.frame.saturating_sub(first) as usize).collect();
        let n = idxs.len();
        if !self.list.apply(patch) {
            // for another gen than the one shown (one was missed): the whole list, which names its gen
            self.list_stamp = None;
            return;
        }
        if let Err(e) = self.open_decoders() {
            eprintln!("⚠ preview: {e:#}");
        }
        self.r.forget_changed_stills();
        self.warm_frames(idxs.iter().copied());
        if self.playing {
            let from = self.cur.max(self.lead_until.min(self.len() - 1));
            self.plan(from..from + AHEAD_PLAY);
        } else {
            self.plan(self.cur..self.cur + 8);
        }
        if idxs.contains(&self.cur) {
            self.shown = None;
            self.dirty = true;
        }
        self.stats.patch_swap_ms.push(t.elapsed().as_secs_f64() * 1e3);
        self.stats.patch_frames.push(n);
        self.reload_shown = Some(seen);
        self.flash = Some((format!("{n} frames changed"), Instant::now()));
        self.dirty = true;
    }

    fn take_reload(&mut self) {
        let Some((seen, rx)) = &self.reloading else { return };
        let seen = *seen;
        let Ok(got) = rx.try_recv() else { return };
        self.reloading = None;
        let list = match got {
            Ok(l) => l,
            Err(e) => {
                // a half-written file, or a broken one: say so and keep playing the last
                eprintln!("⚠ preview: the new draw list did not load ({e:#})");
                self.flash = Some((format!("reload failed: {e}"), Instant::now()));
                return;
            }
        };
        let t = Instant::now();
        let frame = self.frame_no(self.cur);
        let was_playing = self.playing;
        if was_playing {
            self.toggle_play();
        }
        if list.header_line != self.list.header_line {
            if let Err(e) = self.r.fonts.use_header(&list.header_line, &self.cfg.public) {
                eprintln!("⚠ preview: the new draw list's fonts did not load ({e:#}); keeping the last ones");
            }
        }
        let remix = list.audio_key != self.list.audio_key || (list.duration_ms - self.list.duration_ms).abs() > 1.0;
        self.list = list;
        self.cur = self.list.index_of(frame);
        self.drag_to = None;
        self.pending = None;
        self.r.forget_stills();
        if let Err(e) = self.open_decoders() {
            eprintln!("⚠ preview: {e:#}");
        }
        if remix {
            self.mix_audio();
        }
        self.warm();
        self.plan(self.cur..self.cur + 8);
        self.shown = None;
        self.dirty = true;
        self.stats.reload_swap_ms.push(t.elapsed().as_secs_f64() * 1e3);
        self.reload_shown = Some(seen);
        if was_playing {
            self.toggle_play();
        }
        self.flash = Some(("reloaded".into(), Instant::now()));
    }

    // ---- the loop ----

    /// One pass of the event loop. Returns when to wake next (None: on the next event).
    pub fn tick(&mut self) -> Option<Instant> {
        if let Some(mut b) = self.bench.take() {
            b.step(self);
            self.bench = Some(b);
        }
        self.poll_files();
        self.take_patch();
        self.take_reload();
        if let Some(rx) = &self.mixing {
            if let Ok(got) = rx.try_recv() {
                self.mixing = None;
                match got {
                    Ok(pcm) => {
                        self.audio.set_pcm(Arc::new(pcm));
                        self.stats.audio_ready_ms = self.stats.since_start();
                    }
                    Err(e) => eprintln!("⚠ preview: no sound: {e:#}"),
                }
            }
        }
        let mut pick_ms = 0.0;
        if self.playing {
            // the clock is the sound: show the frame for what is being heard
            pick_ms = self.audio.clock_ms();
            let n = ((pick_ms + 1e-6) * self.fps() / 1e3).floor() as i64;
            let idx = (n - self.list.frames[0].frame as i64).max(0) as usize;
            if idx >= self.len() || !self.audio.playing() {
                self.toggle_play();
                self.cur = self.len() - 1;
            } else if idx != self.cur {
                if idx > self.cur + 1 {
                    self.stats.dropped += (idx - self.cur - 1) as u64; // behind: skip, never stall the sound
                    self.run.drop_at(self.list.frames[self.cur + 1].frame as u64, (idx - self.cur - 1) as u64);
                }
                self.cur = idx;
                // behind three frames running: aim the decoders ahead of the clock and hold the picture until the
                // clock gets there (chasing the clock from behind would restart them on every frame)
                self.stale_run = if self.all_cached(idx) { 0 } else { self.stale_run + 1 };
                if self.stale_run >= 3 && idx >= self.lead_until {
                    self.lead_until = idx + CATCH_UP;
                    self.stats.catch_ups += 1;
                }
                let from = idx.max(self.lead_until.min(self.len() - 1));
                self.plan(from..from + AHEAD_PLAY);
                self.dirty = true;
            }
        }
        let late = self.woke && self.shown.map(|(i, exact)| i != self.cur || !exact).unwrap_or(true);
        self.woke = false;
        if let Some((_, t)) = &self.flash {
            if t.elapsed() > Duration::from_secs(3) {
                self.flash = None;
                self.dirty = true;
            }
        }
        if (self.dirty || late) && self.layer.is_some() {
            self.dirty = false;
            let t = Instant::now();
            let exact = self.render();
            self.r.backend.flush();
            let draw_ms = t.elapsed().as_secs_f64() * 1e3;
            let t = Instant::now();
            self.present();
            let present_ms = t.elapsed().as_secs_f64() * 1e3;
            let new_frame = self.shown.map(|(i, _)| i != self.cur).unwrap_or(true);
            if self.playing && new_frame {
                let after = self.audio.clock_ms();
                let start = self.ms(self.cur);
                self.stats.frame(pick_ms - start, after - start, draw_ms, present_ms, exact, 1e3 / self.fps());
                if let Some(lp) = self.last_present {
                    let dt = lp.elapsed().as_secs_f64();
                    self.fps_now = self.fps_now * 0.9 + 0.1 / dt.max(1e-4);
                }
                self.last_present = Some(Instant::now());
            }
            self.shown = Some((self.cur, exact));
            if exact {
                if let Some(p) = self.pending.take() {
                    self.last_lat = p.t0.elapsed().as_secs_f64() * 1e3;
                    self.stats
                        .lat
                        .entry(format!("{:?}{}", p.kind, if p.cached { "-cached" } else { "" }))
                        .or_default()
                        .push(self.last_lat);
                }
                if let Some(seen) = self.reload_shown.take() {
                    self.stats.reload_shown_ms.push(seen.elapsed().as_secs_f64() * 1e3);
                    self.stats.reload_shown_at.push(crate::bench::epoch_ms());
                }
                if let Some(i) = self.drag_to.take() {
                    self.seek(i, Kind::Drag);
                }
            }
        }
        if self.playing {
            // sleep to the next frame boundary of the clock (at most 8 ms: the clock is an estimate)
            let now_ms = self.audio.clock_ms();
            let next_ms = (self.frame_no(self.cur) + 1) as f64 * 1e3 / self.fps();
            Some(Instant::now() + Duration::from_secs_f64(((next_ms - now_ms) / 1e3).clamp(0.001, 0.008)))
        } else {
            // the files are polled even when nothing moves
            Some(Instant::now() + Duration::from_millis(if self.bench.is_some() { 4 } else { 100 }))
        }
    }

    /// Draw the playhead's frame into the composition-size surface with the export's code. False when a picture's
    /// frame is not decoded yet (it shows the nearest one it has meanwhile).
    fn render(&mut self) -> bool {
        let fi = self.cur;
        let n_ops = self.list.frames[fi].ops.len();
        let mut images: Vec<Option<Image>> = Vec::with_capacity(n_ops);
        let mut mattes: Vec<Option<Image>> = vec![None; n_ops];
        let mut exact = true;
        let mut used: HashSet<(String, i64, bool)> = HashSet::new();
        // a preview proxy is smaller than the file the list's crops are measured in: scale them to it
        let mut scaled: Option<Frame> = None;
        for oi in 0..n_ops {
            // what the export's draw.rs decodes for this op (studio_render::needs): a picture, and an occluder's
            // matte (docs/layers.md, docs/parallax.md), each a still or a video frame
            let op = self.list.frames[fi].ops[oi].clone();
            let n = op_needs(&op, self.r.k);
            let image = match &n.picture {
                Some(Need::Still(src)) => self.r.still(src),
                Some(Need::Video { src, time_ms, mips, .. }) if self.decoders.contains_key(*src) => {
                    let p = op.picture().expect("a video need is a picture's");
                    // a preview proxy is smaller than the file the list's crops are measured in: scale them to it
                    let d = &self.decoders[*src];
                    let (mw, mh) = (d.meta.width as f32, d.meta.height as f32);
                    let mut mips = *mips;
                    if let Some(sz) = self.list.sources.get(&p.src) {
                        if (sz.width - mw).abs() > 0.5 || (sz.height - mh).abs() > 0.5 {
                            let (sx, sy) = (mw / sz.width, mh / sz.height);
                            let mut q = p.clone();
                            q.crop.x *= sx;
                            q.crop.w *= sx;
                            q.crop.y *= sy;
                            q.crop.h *= sy;
                            mips = self.r.wants_mips(&q);
                            let f = scaled.get_or_insert_with(|| Frame {
                                frame: self.list.frames[fi].frame,
                                ops: self.list.frames[fi].ops.clone(),
                            });
                            match &mut f.ops[oi] {
                                Op::Occluder(o) => o.picture = q,
                                op => *op = Op::Picture(q),
                            }
                        }
                    }
                    let (img, hit) = self.frame_image(src, time_ms + PICK_LEAD_MS, mips, &mut used);
                    exact &= hit;
                    img
                }
                _ => None,
            };
            images.push(image);
            mattes[oi] = match &n.matte {
                Some(Need::Still(src)) => self.r.still(src),
                Some(Need::Video { src, time_ms, mips, .. }) => {
                    let (mi, hit) = self.frame_image(src, time_ms + PICK_LEAD_MS, *mips, &mut used);
                    exact &= hit;
                    mi
                }
                None => None,
            };
        }
        self.uploads.retain(|k, _| used.contains(k));
        self.r.set_mattes(mattes);
        let f = scaled.as_ref().unwrap_or(&self.list.frames[fi]);
        if let Err(e) = self.r.compose(self.surface.canvas(), &self.list.header, f, &images) {
            eprintln!("⚠ preview: frame {}: {e:#}", f.frame);
        }
        exact
    }

    /// Headless: draw composition frames `frames` exactly as the window would (render(), at the composition's size
    /// times --scale, no window and no bar) and save each as `<dir>/frame-NNNNNN.png`, the names studio-render's
    /// --png-dir writes, so the two can be held side by side. Waits for each frame's pictures to decode (up to 20 s;
    /// a frame saved with a neighbouring picture is reported).
    pub fn dump(&mut self, frames: &[u32], dir: &str) -> Result<()> {
        std::fs::create_dir_all(dir)?;
        for &n in frames {
            let Some(i) = (0..self.len()).find(|&i| self.frame_no(i) == n) else {
                eprintln!("⚠ dump: frame {n} is not in the list");
                continue;
            };
            self.cur = i;
            self.plan(i..i + 1);
            let t = Instant::now();
            while !self.all_cached(i) && t.elapsed() < Duration::from_secs(20) {
                std::thread::sleep(Duration::from_millis(5));
            }
            let exact = self.render();
            self.r.backend.flush();
            if let Backend::Metal(g) = &mut self.r.backend {
                let _ = g.ctx.flush_submit_and_sync_cpu();
            }
            let path = format!("{dir}/frame-{n:06}.png");
            save_png(&mut self.surface, &path)?;
            eprintln!("{path}{}", if exact { "" } else { " (a picture not decoded in time: a neighbouring frame)" });
        }
        Ok(())
    }

    /// Source `src`'s frame at `t` ms, uploaded (once per frame and mip choice), or the nearest decoded meanwhile;
    /// true when it is the frame asked for.
    fn frame_image(
        &mut self,
        src: &str,
        t: f64,
        mips: bool,
        used: &mut HashSet<(String, i64, bool)>,
    ) -> (Option<Image>, bool) {
        let Some(d) = self.decoders.get(src) else { return (None, true) };
        let (pic, hit) = match d.get(t) {
            Some(pic) => (Some(pic), true),
            None => (d.nearest(t), false),
        };
        let img = match pic.filter(|p| !p.planes.is_empty()) {
            Some(pic) => {
                let key = (src.to_string(), (pic.pts * 1000.0).floor() as i64, mips);
                used.insert(key.clone());
                if !self.uploads.contains_key(&key) {
                    let meta = self.decoders[src].meta.clone();
                    let t = Instant::now();
                    if let Some(img) = self.r.backend.picture(&meta, &pic.planes, mips) {
                        self.uploads.insert(key.clone(), img);
                    }
                    self.stats.upload_ms.push(t.elapsed().as_secs_f64() * 1e3);
                }
                self.uploads.get(&key).cloned()
            }
            None => None,
        };
        let img = img.or_else(|| self.last_img.get(src).cloned());
        if let Some(i) = &img {
            self.last_img.insert(src.to_string(), i.clone());
        }
        (img, hit)
    }

    /// The window: the frame scaled to fit, the timeline and the readout, into the layer's next drawable.
    fn present(&mut self) {
        let Some(layer) = self.layer.clone() else { return };
        objc2::rc::autoreleasepool(|_| {
            let Some(drawable) = layer.next_drawable() else { return };
            let (w, h) = self.win_px;
            let info = unsafe { mtl::TextureInfo::new(drawable.texture().as_ptr() as mtl::Handle) };
            let target = sk_gpu::backend_render_targets::make_mtl((w, h), &info);
            let Backend::Metal(g) = &mut self.r.backend else { return };
            let Some(mut surf) = sk_gpu::surfaces::wrap_backend_render_target(
                &mut g.ctx,
                &target,
                sk_gpu::SurfaceOrigin::TopLeft,
                ColorType::BGRA8888,
                None,
                None,
            ) else {
                return;
            };
            let frame = self.surface.image_snapshot();
            ui::draw(surf.canvas(), &frame, self);
            drop(frame);
            let Backend::Metal(g) = &mut self.r.backend else { return };
            let _ = g.ctx.flush_and_submit();
            if let Some(path) = self.shot.take() {
                if let Err(e) = save_png(&mut surf, &path) {
                    eprintln!("shot: {e:#}");
                }
            }
            drop(surf);
            let Backend::Metal(g) = &self.r.backend else { return };
            let cb = g.queue().new_command_buffer();
            cb.present_drawable(drawable);
            cb.commit();
        });
    }

    /// Per pixel column of the timeline: is every picture of the frame there decoded (the green marks).
    pub fn ready_marks(&self, columns: usize) -> Vec<bool> {
        let spans: HashMap<&String, Vec<(f64, f64)>> = self.decoders.iter().map(|(n, d)| (n, d.spans())).collect();
        let mut out = vec![false; columns];
        if spans.values().all(|s| s.is_empty()) {
            return out;
        }
        let n = self.len();
        // only frames near the playhead can be cached: look at those
        let lo = self.cur.saturating_sub(120);
        let hi = (self.cur + 120).min(n);
        for i in lo..hi {
            let f = &self.list.frames[i];
            let ok = frame_videos(f, self.r.k).filter_map(|n| n.video()).all(|(src, t)| {
                let t = t + PICK_LEAD_MS;
                spans.get(&src.to_string()).map(|s| s.iter().any(|(a, b)| *a <= t && t < *b)).unwrap_or(true)
            });
            if ok {
                out[(i * columns / n).min(columns - 1)] = true;
            }
        }
        out
    }

    pub fn finish(&mut self) {
        if self.playing {
            self.toggle_play();
        }
        if let Some(b) = self.bench.take() {
            b.finish(self);
        }
        self.decoders.clear();
    }
}

fn iso8601(secs: u64) -> String {
    // civil from days (Howard Hinnant's algorithm), UTC
    let (days, rem) = ((secs / 86400) as i64, secs % 86400);
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + (m <= 2) as i64;
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem / 60 % 60, rem % 60)
}

pub fn save_png(surface: &mut Surface, path: &str) -> Result<()> {
    let img = surface.image_snapshot();
    let raster = img.make_raster_image(None, None).ok_or_else(|| anyhow!("no raster image"))?;
    let data = raster.encode(None, skia_safe::EncodedImageFormat::PNG, None).ok_or_else(|| anyhow!("png encode"))?;
    std::fs::write(path, data.as_bytes()).with_context(|| format!("writing {path}"))
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    static kCGColorSpaceSRGB: *const std::ffi::c_void;
    fn CGColorSpaceCreateWithName(name: *const std::ffi::c_void) -> *mut std::ffi::c_void;
    fn CGColorSpaceRelease(cs: *mut std::ffi::c_void);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn times() {
        assert_eq!(iso8601(1_765_555_200), "2025-12-12T16:00:00Z");
    }
}

/// A mid-grey frame of source `src` (a picture's or a matte's) for the warm-up, uploaded once per source and mip
/// choice.
fn grey(
    r: &mut Renderer,
    decoders: &HashMap<String, Decoder>,
    greys: &mut HashMap<(String, bool), Image>,
    src: &str,
    mips: bool,
) -> Option<Image> {
    let key = (src.to_string(), mips);
    if !greys.contains_key(&key) {
        let d = decoders.get(src)?;
        let grey = vec![128u8; d.meta.plane_bytes()];
        let img = r.backend.picture(&d.meta, &grey, mips)?;
        greys.insert(key.clone(), img);
    }
    greys.get(&key).cloned()
}

/// The counters at the start of a play run and where it dropped frames, for `log_play_run`.
#[derive(Default)]
struct PlayRun {
    t0: Option<Instant>,
    from: usize,
    presented0: u64,
    dropped0: u64,
    stale0: u64,
    catch_ups0: u64,
    /// (first skipped composition frame, how many), merged when they run on
    drops: Vec<(u64, u64)>,
}

impl PlayRun {
    fn start(from: usize, s: &Stats) -> Self {
        PlayRun {
            t0: Some(Instant::now()),
            from,
            presented0: s.presented,
            dropped0: s.dropped,
            stale0: s.stale,
            catch_ups0: s.catch_ups,
            drops: Vec::new(),
        }
    }
    fn drop_at(&mut self, frame: u64, n: u64) {
        if let Some((f, m)) = self.drops.last_mut() {
            if *f + *m + 3 >= frame {
                *m += n;
                return;
            }
        }
        self.drops.push((frame, n));
    }
}
