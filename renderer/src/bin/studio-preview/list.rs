//! What the preview plays: the whole composition's draw list (the export's format, drawlist.rs), held in memory.
//! (The script's words and cues at the playhead come from timeline.json: overlay::Script.) `motion preview
//! --engine=native` rewrites both files on each recompile (by rename). After an edit it also writes a patch beside
//! the list (<list>.patch.jsonl: `{"patch": {"base", "gen"}}` and the frames that changed,
//! src/render/preview-list.ts): the player applies a patch to the gen it shows, and reads the whole list only when
//! the list's gen is one it has not got.
use anyhow::{anyhow, Context, Result};
use serde::Deserialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use studio_render::drawlist::{Frame, Header};
use studio_render::needs::{frame_videos, Need};

/// The size of a source as the composition knows it (the header's `sources`): the draw list's crops are in these
/// pixels, whatever size the file decoded is (a preview proxy is smaller).
#[derive(Deserialize, Clone, Copy, Debug)]
pub struct SourceSize {
    pub width: f32,
    pub height: f32,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct Extra {
    #[serde(default)]
    sources: HashMap<String, SourceSize>,
    #[serde(default)]
    unsupported: HashMap<String, u32>,
    duration_ms: Option<f64>,
    gen: Option<u64>,
}

pub struct List {
    pub header: Header,
    pub sources: HashMap<String, SourceSize>,
    pub unsupported: HashMap<String, u32>,
    /// the header line as written: a change in its audio means the sound is mixed again
    pub audio_key: String,
    /// the header line itself, less its gen: its `fonts` are the faces text is drawn in (text.rs Fonts::use_header)
    pub header_line: String,
    /// which writing of the list this is (0: one with none); a patch applies to the gen it names as its base
    pub gen: u64,
    /// What is drawn for each frame: the list's own frame, or one in a rendered segment of the cache (cache.rs)
    pub frames: Vec<Frame>,
    /// each frame's line as the list file has it, for the cache's hashes and for studio-render
    pub lines: Vec<String>,
    /// the list's own frame at each index `frames` holds a cached picture for
    pub originals: HashMap<usize, Frame>,
    pub duration_ms: f64,
}

impl List {
    pub fn load(path: &str) -> Result<List> {
        let f = std::fs::File::open(path).with_context(|| format!("opening {path}"))?;
        let mut lines = BufReader::with_capacity(1 << 20, f).lines();
        let first = lines.next().ok_or_else(|| anyhow!("{path}: empty draw list"))??;
        let header: Header = serde_json::from_str(&first).context("the draw list's header line")?;
        let extra: Extra = serde_json::from_str(&first).unwrap_or_default();
        let mut value = serde_json::from_str::<serde_json::Value>(&first)?;
        let audio_key = serde_json::to_string(&value["audio"])?;
        if let Some(o) = value.as_object_mut() {
            o.remove("gen");
        }
        let header_line = serde_json::to_string(&value)?;
        let mut frames = Vec::new();
        let mut raw = Vec::new();
        for (n, line) in lines.enumerate() {
            let line = line?;
            if line.trim().is_empty() {
                continue;
            }
            let f: Frame = serde_json::from_str(&line).with_context(|| format!("draw list line {}", n + 2))?;
            frames.push(f);
            raw.push(line);
        }
        if frames.is_empty() {
            return Err(anyhow!("{path}: no frames"));
        }
        let duration_ms = extra.duration_ms.unwrap_or(frames.len() as f64 * 1e3 / header.fps);
        Ok(List {
            header,
            sources: extra.sources,
            unsupported: extra.unsupported,
            audio_key,
            header_line,
            gen: extra.gen.unwrap_or(0),
            frames,
            lines: raw,
            originals: HashMap::new(),
            duration_ms,
        })
    }

    /// Replace the frames a patch carries, in place. False (and nothing changed) when the patch is not for this
    /// gen or names a frame the list does not have: the whole list is read instead.
    pub fn apply(&mut self, patch: Patch) -> bool {
        if patch.base != self.gen {
            return false;
        }
        let first = self.frames[0].frame;
        let len = self.frames.len() as u32;
        if patch.frames.iter().any(|f| f.frame < first || f.frame - first >= len) {
            return false;
        }
        for (f, line) in patch.frames.into_iter().zip(patch.lines) {
            let i = (f.frame - first) as usize;
            self.frames[i] = f;
            self.lines[i] = line;
            self.originals.remove(&i);
        }
        self.gen = patch.gen;
        true
    }

    /// The list's own frame at `i`, whatever is drawn for it.
    pub fn original(&self, i: usize) -> &Frame {
        self.originals.get(&i).unwrap_or(&self.frames[i])
    }

    /// Draw `f` (a cached picture) for frame `i` in place of the list's own.
    pub fn substitute(&mut self, i: usize, f: Frame) {
        let old = std::mem::replace(&mut self.frames[i], f);
        self.originals.entry(i).or_insert(old);
    }

    /// Draw the list's own frame at `i` again. False when it already was.
    pub fn restore(&mut self, i: usize) -> bool {
        match self.originals.remove(&i) {
            Some(f) => {
                self.frames[i] = f;
                true
            }
            None => false,
        }
    }

    /// The gen written on a list file's first line, without reading the rest.
    pub fn gen_of(path: &str) -> Option<u64> {
        let f = std::fs::File::open(path).ok()?;
        let mut first = String::new();
        BufReader::new(f).read_line(&mut first).ok()?;
        let extra: Extra = serde_json::from_str(&first).ok()?;
        Some(extra.gen.unwrap_or(0))
    }

    /// The index of composition frame `n` (the list need not start at 0).
    pub fn index_of(&self, n: u32) -> usize {
        let first = self.frames[0].frame;
        (n.saturating_sub(first) as usize).min(self.frames.len() - 1)
    }

    /// Each video the list decodes (a picture's or an occluder's matte), with whether it has alpha: what the
    /// export decodes for the same frames (studio_render::needs).
    pub fn videos(&self) -> Vec<(String, bool)> {
        let mut out: Vec<(String, bool)> = Vec::new();
        for f in &self.frames {
            for n in frame_videos(f, 1.0) {
                let Need::Video { src, alpha, .. } = n else { continue };
                if !out.iter().any(|(s, _)| s == src) {
                    out.push((src.to_string(), alpha));
                }
            }
        }
        out
    }
}

/// The frames one edit changed (src/render/preview-list.ts), for the list of gen `base`; applied, the list is `gen`.
pub struct Patch {
    pub base: u64,
    pub gen: u64,
    pub frames: Vec<Frame>,
    pub lines: Vec<String>,
}

#[derive(Deserialize)]
struct PatchHead {
    patch: PatchGens,
}
#[derive(Deserialize)]
struct PatchGens {
    base: u64,
    gen: u64,
}

impl Patch {
    pub fn load(path: &str) -> Result<Patch> {
        let f = std::fs::File::open(path).with_context(|| format!("opening {path}"))?;
        let mut lines = BufReader::with_capacity(1 << 20, f).lines();
        let first = lines.next().ok_or_else(|| anyhow!("{path}: empty patch"))??;
        let head: PatchHead = serde_json::from_str(&first).context("the patch's header line")?;
        let (mut frames, mut raw) = (Vec::new(), Vec::new());
        for (n, line) in lines.enumerate() {
            let line = line?;
            if line.trim().is_empty() {
                continue;
            }
            frames.push(serde_json::from_str(&line).with_context(|| format!("patch line {}", n + 2))?);
            raw.push(line);
        }
        Ok(Patch { base: head.patch.base, gen: head.patch.gen, frames, lines: raw })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use studio_render::drawlist::Op;

    /// A frame of one fill, `w` wide.
    fn frame(n: u32, w: u32) -> String {
        let fill = format!(
            r#"{{"kind":"fill","z":0,"layer":"l","component":"c","entry":0,"dst":{{"x":0,"y":0,"w":{w},"h":10}},"color":"white","opacity":1}}"#
        );
        format!(r#"{{"frame":{n},"tMs":{},"ops":[{fill}]}}"#, n * 33)
    }
    fn width(f: &Frame) -> f32 {
        match &f.ops[0] {
            Op::Fill(x) => x.dst.w,
            _ => panic!("not a fill"),
        }
    }

    #[test]
    fn a_patch_replaces_its_frames_for_its_base_gen_only() {
        let dir = std::env::temp_dir().join(format!("preview-list-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let list = dir.join("l.jsonl");
        let head = r#"{"gen":3,"version":1,"width":1920,"height":1080,"fps":30,"background":"black","audio":[]}"#;
        let body: Vec<String> = (0..5).map(|n| frame(n, 10)).collect();
        std::fs::write(&list, format!("{head}\n{}\n", body.join("\n"))).unwrap();
        let mut l = List::load(list.to_str().unwrap()).unwrap();
        assert_eq!(l.gen, 3);
        assert!(!l.header_line.contains("gen"));
        assert_eq!(List::gen_of(list.to_str().unwrap()), Some(3));

        let patch = dir.join("p.jsonl");
        std::fs::write(&patch, format!("{{\"patch\":{{\"base\":3,\"gen\":4}}}}\n{}\n", frame(2, 7))).unwrap();
        assert!(l.apply(Patch::load(patch.to_str().unwrap()).unwrap()));
        assert_eq!(l.gen, 4);
        assert_eq!(l.frames[2].frame, 2);
        assert_eq!(width(&l.frames[2]), 7.0);
        assert_eq!(width(&l.frames[1]), 10.0);
        // the same patch again is for a gen the list has left
        assert!(!l.apply(Patch::load(patch.to_str().unwrap()).unwrap()));
        // a frame past the end: refused whole
        std::fs::write(&patch, format!("{{\"patch\":{{\"base\":4,\"gen\":5}}}}\n{}\n", frame(9, 1))).unwrap();
        assert!(!l.apply(Patch::load(patch.to_str().unwrap()).unwrap()));
        assert_eq!(l.gen, 4);
        std::fs::remove_dir_all(&dir).ok();
    }
}
