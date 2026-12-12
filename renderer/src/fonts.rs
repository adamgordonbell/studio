//! The font files a draw list names (docs/fonts.md): the header's `fonts` (family, weight, style, path) and
//! `fontFallback` (families searched, in order, for a character the text's own face lacks). With them the
//! renderer draws from those files only and never asks the system for a face. A header without them is from
//! before: text.rs then uses its --fonts folder and the system's fallback, as it always did.
use anyhow::{anyhow, Context, Result};
use serde::Deserialize;
use skia_safe::{FontMgr, Typeface};
use std::path::Path;

#[derive(Deserialize)]
struct FontFile {
    family: String,
    weight: u32,
    #[serde(default)]
    style: String,
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Header {
    fonts: Option<Vec<FontFile>>,
    #[serde(default)]
    font_fallback: Vec<String>,
}

struct Face {
    family: String,
    weight: u32,
    italic: bool,
    path: std::path::PathBuf,
    /// read on first use: a header lists every family the composition has (Inter for the DOM overlays, in a
    /// .woff2 Skia may not read), and the renderer draws only the captions' and the fallback chain's
    tf: Option<Typeface>,
}

pub struct FontSet {
    mgr: FontMgr,
    faces: Vec<Face>,
    /// the fallback families' faces, in the chain's order
    fallback: Vec<Typeface>,
}

impl FontSet {
    /// The draw list's fonts, read from its header line. A file is loaded when a caption first needs it, the
    /// fallback chain's now; a missing or unreadable one is an error, not a substitution. `studio:<file>` is in `bundled` (--fonts), any other path under `public`.
    /// None for a header from before the list named its fonts.
    pub fn from_header(header: &str, bundled: &str, public: &str, mgr: &FontMgr) -> Result<Option<FontSet>> {
        let h: Header = serde_json::from_str(header).context("the draw list header's fonts")?;
        let Some(files) = h.fonts else { return Ok(None) };
        let mut faces = Vec::new();
        for f in files {
            let path = match f.path.strip_prefix("studio:") {
                Some(file) => Path::new(bundled).join(file),
                None => Path::new(public).join(&f.path),
            };
            faces.push(Face { family: f.family, weight: f.weight, italic: f.style == "italic", path, tf: None });
        }
        let mut set = FontSet { mgr: mgr.clone(), faces, fallback: Vec::new() };
        for fam in &h.font_fallback {
            let mut of: Vec<usize> = (0..set.faces.len()).filter(|&i| &set.faces[i].family == fam).collect();
            if of.is_empty() {
                return Err(anyhow!("fontFallback names {fam}, which the header's fonts do not have"));
            }
            // the family's regular upright face first, the rest after it
            of.sort_by_key(|&i| (set.faces[i].italic, set.faces[i].weight.abs_diff(400)));
            for i in of {
                let tf = set.load(i)?;
                set.fallback.push(tf);
            }
        }
        Ok(Some(set))
    }

    fn load(&mut self, i: usize) -> Result<Typeface> {
        let f = &mut self.faces[i];
        if let Some(tf) = &f.tf {
            return Ok(tf.clone());
        }
        let p = f.path.display();
        let bytes = std::fs::read(&f.path).map_err(|e| anyhow!("font {p}: {e}"))?;
        let tf = self
            .mgr
            .new_from_data(skia_safe::Data::new_copy(&bytes), None)
            .ok_or_else(|| anyhow!("font {p}: not a font Skia can read (a .ttf or .otf is safest)"))?;
        f.tf = Some(tf.clone());
        Ok(tf)
    }

    /// The upright face of `family` for `weight`, picked as CSS picks among a family's faces (css_weight_order).
    /// None when the list has no such family; an error when its file cannot be read.
    pub fn face(&mut self, family: &str, weight: u32) -> Result<Option<Typeface>> {
        let pick = (0..self.faces.len())
            .filter(|&i| self.faces[i].family == family && !self.faces[i].italic)
            .min_by_key(|&i| css_weight_order(weight, self.faces[i].weight));
        pick.map(|i| self.load(i)).transpose()
    }

    /// The first face of the fallback chain that has the character; none when no face does (the caller draws
    /// the text's own missing-glyph box: there is no system fallback).
    pub fn fallback_for(&self, ch: char) -> Option<Typeface> {
        self.fallback.iter().find(|tf| tf.unichar_to_glyph(ch as i32) != 0).cloned()
    }

    /// The first family of a CSS font stack ("'JetBrains Mono', 'SF Mono', monospace") that the list has.
    pub fn first_of(&mut self, stack: &[&str], weight: u32) -> Option<Typeface> {
        stack.iter().find_map(|f| self.face(f, weight).ok().flatten())
    }
}

/// CSS Fonts 4 § font matching, weight: for a desired weight from 400 to 500, the weights from it up to 500
/// ascending, then those below it descending, then those above 500 ascending; below 400, those below descending,
/// then those above ascending; above 500, those above ascending, then those below descending. Lower sorts first.
fn css_weight_order(want: u32, have: u32) -> (u8, u32) {
    let lighter = (2, want.saturating_sub(have));
    let heavier = |rank| (rank, have.saturating_sub(want));
    match want {
        _ if have == want => (0, 0),
        400..=500 if have > want && have <= 500 => heavier(1),
        400..=500 if have < want => lighter,
        400..=500 => heavier(3),
        0..=399 if have < want => (1, want - have),
        0..=399 => heavier(2),
        _ if have > want => heavier(1),
        _ => lighter,
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn weights_are_matched_as_css_matches_them() {
        let pick = |want, have: &[u32]| *have.iter().min_by_key(|h| super::css_weight_order(want, **h)).unwrap();
        assert_eq!(pick(800, &[400, 700, 900]), 900);
        assert_eq!(pick(600, &[400, 500]), 500);
        assert_eq!(pick(400, &[300, 500]), 500);
        assert_eq!(pick(450, &[400, 600]), 400);
        assert_eq!(pick(300, &[200, 400]), 200);
        assert_eq!(pick(700, &[700, 900]), 700);
    }

    use super::*;

    fn bundled() -> String {
        concat!(env!("CARGO_MANIFEST_DIR"), "/../src/renderer/fonts").to_string()
    }

    #[test]
    fn no_fonts_in_the_header_is_the_old_behaviour() {
        let set = FontSet::from_header(r#"{"width":10}"#, &bundled(), "/", &FontMgr::new()).unwrap();
        assert!(set.is_none());
    }

    #[test]
    fn loads_the_named_files_and_falls_back_only_along_the_chain() {
        let h = r#"{"fonts":[
            {"family":"Montserrat","weight":400,"style":"normal","path":"studio:Montserrat-Regular.ttf"},
            {"family":"Montserrat","weight":700,"style":"normal","path":"studio:Montserrat-Bold.ttf"},
            {"family":"Noto Color Emoji","weight":400,"style":"normal","path":"studio:NotoColorEmoji-sbix.ttf"}],
            "fontFallback":["Noto Color Emoji"]}"#;
        let mut set = FontSet::from_header(h, &bundled(), "/", &FontMgr::new()).unwrap().unwrap();
        let bold = set.face("Montserrat", 800).unwrap().unwrap();
        assert_eq!(bold.font_style().weight(), skia_safe::font_style::Weight::BOLD);
        assert!(set.face("Inter", 700).unwrap().is_none());
        let emoji = set.fallback_for('🤖').expect("the bundled emoji has the robot");
        assert_ne!(emoji.unichar_to_glyph('🤖' as i32), 0);
        // a character no face in the chain has: no face, not a system one
        assert!(set.fallback_for('\u{0F00}').is_none());
    }

    #[test]
    fn the_code_face_is_the_first_family_of_the_stack_the_list_has_at_the_nearest_weight() {
        let h = r#"{"fonts":[
            {"family":"JetBrains Mono","weight":700,"style":"normal","path":"studio:JetBrainsMono-Bold.ttf"},
            {"family":"JetBrains Mono","weight":800,"style":"normal","path":"studio:JetBrainsMono-ExtraBold.ttf"}],
            "fontFallback":[]}"#;
        let mut set = FontSet::from_header(h, &bundled(), "/", &FontMgr::new()).unwrap().unwrap();
        let tf = set.first_of(&["Nope Mono", "JetBrains Mono", "monospace"], 900).unwrap();
        assert_eq!(tf.font_style().weight(), skia_safe::font_style::Weight::EXTRA_BOLD);
        assert!(set.first_of(&["SF Mono", "monospace"], 700).is_none());
    }

    #[test]
    fn a_missing_file_is_an_error_when_it_is_used() {
        let h = r#"{"fonts":[{"family":"X","weight":400,"style":"normal","path":"nope/X.ttf"}],"fontFallback":[]}"#;
        let mut set = FontSet::from_header(h, &bundled(), "/tmp", &FontMgr::new()).unwrap().unwrap();
        assert!(set.face("X", 400).is_err());
        let h = r#"{"fonts":[{"family":"X","weight":400,"style":"normal","path":"nope/X.ttf"}],"fontFallback":["X"]}"#;
        assert!(FontSet::from_header(h, &bundled(), "/tmp", &FontMgr::new()).is_err());
    }
}
