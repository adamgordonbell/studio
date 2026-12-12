//! Text over the picture that says where it is: the frame number, the time and the timecode, and the script's words
//! and the deck's cue there (timeline.json). The preview's readout shows these lines under its window; a review
//! render (`studio-render --stamp`, `motion review`) burns them into a band under each frame, so a spot in a video
//! watched anywhere can be named exactly ("at frame 4512", "at 2:30.400"). Never drawn in a final render.
use serde::Deserialize;
use skia_safe::{Canvas, Color, Font, FontMgr, FontStyle, Paint, Rect, Typeface};

/// "2:30.400" (or "1:02:30.400")
pub fn clock(ms: f64) -> String {
    let total = (ms.max(0.0) + 0.5).floor() as u64;
    let (h, m, s, milli) = (total / 3_600_000, total / 60_000 % 60, total / 1000 % 60, total % 1000);
    if h > 0 {
        format!("{h}:{m:02}:{s:02}.{milli:03}")
    } else {
        format!("{m}:{s:02}.{milli:03}")
    }
}

/// SMPTE-style HH:MM:SS:FF at the composition's whole frame rate (Studio renders at 30).
pub fn timecode(frame: u32, fps: f64) -> String {
    let r = fps.round().max(1.0) as u32;
    let (ff, secs) = (frame % r, frame / r);
    format!("{:02}:{:02}:{:02}:{ff:02}", secs / 3600, secs / 60 % 60, secs % 60)
}

/// The line that names a frame: "4512  2:30.400  00:02:30:12".
pub fn spot(frame: u32, fps: f64) -> String {
    format!("{frame}  {}  {}", clock(frame as f64 * 1e3 / fps), timecode(frame, fps))
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Word {
    pub text: String,
    pub start_ms: f64,
    pub end_ms: f64,
}

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct Action {
    verb: String,
    start_ms: f64,
    slide_name: Option<String>,
    step_name: Option<String>,
    click: Option<u32>,
}

#[derive(Deserialize, Default)]
struct TimelineFile {
    #[serde(default)]
    tokens: Vec<Word>,
    #[serde(default)]
    actions: Vec<Action>,
}

/// The script at a time: its words, and the deck's slide and step (timeline.json, composition ms).
#[derive(Default)]
pub struct Script {
    pub words: Vec<Word>,
    /// (start ms, "slide intro" / "step name") in time order
    pub cues: Vec<(f64, String)>,
}

impl Script {
    pub fn load(path: &str) -> Script {
        let Ok(text) = std::fs::read_to_string(path) else { return Script::default() };
        let t: TimelineFile = serde_json::from_str(&text).unwrap_or_default();
        let mut cues: Vec<(f64, String)> = t
            .actions
            .iter()
            .filter_map(|a| match a.verb.as_str() {
                "slide" => Some((
                    a.start_ms,
                    format!(
                        "slide {}{}",
                        a.slide_name.as_deref().unwrap_or("?"),
                        a.click.filter(|c| *c > 0).map(|c| format!(":{c}")).unwrap_or_default()
                    ),
                )),
                "step" => Some((a.start_ms, format!("step {}", a.step_name.as_deref().unwrap_or("?")))),
                _ => None,
            })
            .collect();
        cues.sort_by(|a, b| a.0.total_cmp(&b.0));
        Script { words: t.tokens, cues }
    }

    /// The index of the word being said at `ms`, or the last one before it.
    pub fn word_at(&self, ms: f64) -> Option<usize> {
        let i = self.words.partition_point(|w| w.start_ms <= ms);
        i.checked_sub(1)
    }

    /// Words around `ms`, the one being said in [brackets] (or a | where the playhead sits between words).
    pub fn words_around(&self, ms: f64, before: usize, after: usize) -> String {
        if self.words.is_empty() {
            return String::new();
        }
        let at = self.word_at(ms);
        let speaking = at.map(|i| ms < self.words[i].end_ms).unwrap_or(false);
        let centre = at.unwrap_or(0);
        let lo = centre.saturating_sub(before);
        let hi = (centre + after + 1).min(self.words.len());
        let mut out = Vec::new();
        if at.is_none() {
            out.push("|".to_string());
        }
        for i in lo..hi {
            let w = self.words[i].text.trim();
            if Some(i) == at && speaking {
                out.push(format!("[{w}]"));
            } else {
                out.push(w.to_string());
                if Some(i) == at {
                    out.push("|".into());
                }
            }
        }
        out.join(" ")
    }

    pub fn cue_at(&self, ms: f64) -> Option<&str> {
        let i = self.cues.partition_point(|c| c.0 <= ms);
        i.checked_sub(1).map(|i| self.cues[i].1.as_str())
    }
}

/// The stamp a review render burns in: a band under the picture (so it never hides any of it) with the spot on
/// the left and the deck's cue and the script's words after it.
pub struct Stamp {
    font: Font,
    script: Script,
}

/// One row of the band in layout px: 7% of the picture's short side (76 px under 1080p, 38 px at half size).
fn row(width: i32, height: i32) -> f32 {
    (width.min(height) as f32 * 0.07).round()
}

/// The band's height in layout px: one row on a wide picture (spot, then the script); two on a tall one, where
/// the spot fills the width and the script goes under it.
pub fn band(width: i32, height: i32) -> f32 {
    row(width, height) * if width < height { 2.0 } else { 1.0 }
}

/// A monospaced face: Menlo on a Mac, else what the system has.
pub fn mono() -> Typeface {
    let mgr = FontMgr::new();
    ["Menlo", "DejaVu Sans Mono", "Liberation Mono", "Courier New"]
        .iter()
        .find_map(|f| mgr.match_family_style(f, FontStyle::normal()))
        .or_else(|| mgr.legacy_make_typeface(None, FontStyle::normal()))
        .expect("no typeface at all")
}

impl Stamp {
    pub fn new(script: Script) -> Stamp {
        Stamp { font: Font::from_typeface(mono(), 1.0), script }
    }

    /// The band under a `width` × `height` layout, under the canvas's scale `k` (output px per layout px).
    pub fn draw(&mut self, canvas: &Canvas, frame: u32, fps: f64, width: f32, height: f32, k: f32) {
        let ms = frame as f64 * 1e3 / fps;
        let (rh, bh) = (row(width as i32, height as i32), band(width as i32, height as i32));
        let two = bh > rh;
        let pad = rh * 0.3;
        canvas.save();
        canvas.reset_matrix();
        canvas.scale((k, k));
        let mut p = Paint::default();
        p.set_anti_alias(true);
        p.set_color(Color::from_rgb(12, 12, 12));
        canvas.draw_rect(Rect::from_xywh(0.0, height, width, bh + 1.0), &p);
        // the spot large enough to read on a phone, smaller only if it would not fit the width
        let head = spot(frame, fps);
        self.font.set_size(rh * 0.5);
        let w = self.font.measure_str(&head, None).0;
        if w > width - pad * 2.0 {
            self.font.set_size(rh * 0.5 * (width - pad * 2.0) / w);
        }
        let base = |r: f32, size: f32| height + rh * r + rh / 2.0 + size * 0.36;
        p.set_color(Color::WHITE);
        canvas.draw_str(&head, (pad, base(0.0, self.font.size())), &self.font, &p);
        let x = if two { pad } else { pad * 3.0 + self.font.measure_str(&head, None).0 };
        let small = rh * 0.38;
        self.font.set_size(small);
        let cue = self.script.cue_at(ms).map(|c| format!("{c} · ")).unwrap_or_default();
        let words = fit(&format!("{cue}{}", self.script.words_around(ms, 3, 8)), &self.font, width - x - pad);
        p.set_color(Color::from_rgb(0xb8, 0xc4, 0xff));
        let y = base(if two { 1.0 } else { 0.0 }, small);
        canvas.draw_str(&words, (x, y), &self.font, &p);
        canvas.restore();
    }
}

/// `text` cut to fit `width` px, with an ellipsis.
pub fn fit(text: &str, font: &Font, width: f32) -> String {
    if font.measure_str(text, None).0 <= width {
        return text.to_string();
    }
    let mut s: Vec<char> = text.chars().collect();
    while !s.is_empty() && font.measure_str(format!("{}…", s.iter().collect::<String>()), None).0 > width {
        s.pop();
    }
    format!("{}…", s.iter().collect::<String>())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn times() {
        assert_eq!(clock(150_400.0), "2:30.400");
        assert_eq!(clock(3_750_000.0), "1:02:30.000");
        assert_eq!(timecode(4512, 30.0), "00:02:30:12");
        assert_eq!(spot(4512, 30.0), "4512  2:30.400  00:02:30:12");
    }
    fn w(t: &str, a: f64, b: f64) -> Word {
        Word { text: t.into(), start_ms: a, end_ms: b }
    }
    #[test]
    fn words_around_the_playhead() {
        let s = Script {
            words: vec![w("Hey", 240.0, 640.0), w("I'm", 640.0, 840.0), w("Adam", 900.0, 1200.0)],
            cues: vec![],
        };
        assert_eq!(s.words_around(700.0, 1, 1), "Hey [I'm] Adam");
        assert_eq!(s.words_around(850.0, 1, 1), "Hey I'm | Adam");
        assert_eq!(s.words_around(100.0, 1, 1), "| Hey I'm");
    }
}
