//! What the preview plays: the whole composition's draw list (the export's format, drawlist.rs), held in memory.
//! (The script's words and cues at the playhead come from timeline.json: overlay::Script.) `motion preview --engine=native` rewrites
//! both files on each recompile (by rename), and the player reloads them when they change.
use anyhow::{anyhow, Context, Result};
use serde::Deserialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader};
use studio_render::drawlist::{Frame, Header, Op};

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
}

pub struct List {
    pub header: Header,
    pub sources: HashMap<String, SourceSize>,
    pub unsupported: HashMap<String, u32>,
    /// the header line as written: a change in its audio means the sound is mixed again
    pub audio_key: String,
    /// the header line itself: its `fonts` are the faces text is drawn in (text.rs Fonts::use_header)
    pub header_line: String,
    pub frames: Vec<Frame>,
    pub duration_ms: f64,
}

impl List {
    pub fn load(path: &str) -> Result<List> {
        let f = std::fs::File::open(path).with_context(|| format!("opening {path}"))?;
        let mut lines = BufReader::with_capacity(1 << 20, f).lines();
        let first = lines.next().ok_or_else(|| anyhow!("{path}: empty draw list"))??;
        let header: Header = serde_json::from_str(&first).context("the draw list's header line")?;
        let extra: Extra = serde_json::from_str(&first).unwrap_or_default();
        let audio_key = serde_json::to_string(&serde_json::from_str::<serde_json::Value>(&first)?["audio"])?;
        let mut frames = Vec::new();
        for (n, line) in lines.enumerate() {
            let line = line?;
            if line.trim().is_empty() {
                continue;
            }
            let f: Frame = serde_json::from_str(&line).with_context(|| format!("draw list line {}", n + 2))?;
            frames.push(f);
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
            header_line: first,
            frames,
            duration_ms,
        })
    }

    /// The index of composition frame `n` (the list need not start at 0).
    pub fn index_of(&self, n: u32) -> usize {
        let first = self.frames[0].frame;
        (n.saturating_sub(first) as usize).min(self.frames.len() - 1)
    }

    /// Each source a picture op shows, with whether it has alpha.
    pub fn videos(&self) -> Vec<(String, bool)> {
        let mut out: Vec<(String, bool)> = Vec::new();
        for f in &self.frames {
            for op in &f.ops {
                if let Op::Picture(p) = op {
                    if !p.still && !out.iter().any(|(s, _)| s == &p.src) {
                        out.push((p.src.clone(), p.alpha));
                    }
                }
            }
        }
        out
    }
}
