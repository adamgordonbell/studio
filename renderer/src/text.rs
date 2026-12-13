//! Captions, drawn as text: one page of CaptionPhrase.tsx (src/renderer/components) laid out and painted with
//! Skia's shaper (HarfBuzz) and the fonts the React component loads (src/renderer/fonts). The draw list carries the
//! page's resolved style and tokens (CaptionOp in src/compositor/types.ts); what is here is what the browser did:
//! measuring, the fit to the longest word, wrapping inline blocks into centred lines, and the paint order.
use crate::color;
use crate::drawlist::{Caption, Token};
use crate::fonts::FontSet;
use anyhow::{anyhow, Result};
use skia_safe::shaper::run_handler::{Buffer, RunHandler, RunInfo};
use skia_safe::{
    canvas::SaveLayerRec, shaper::Feature, BlurStyle, Canvas, Font, FontMgr, GlyphId, Image, MaskFilter, Paint,
    PaintStyle, Point, RRect, Rect, Shaper, Typeface,
};
use std::collections::HashMap;

pub struct Fonts {
    mgr: FontMgr,
    dir: String,
    faces: HashMap<u32, Typeface>,
    /// fonts named by file (editorial type, type.rs)
    files: HashMap<String, Typeface>,
    mono: Option<Typeface>,
    shaper: Shaper,
    /// the draw list's own font files (fonts.rs): when set, the only faces used
    set: Option<FontSet>,
}

/// The bundled Montserrat files by CSS weight; a weight with no file of its own takes the nearest.
const WEIGHTS: [(u32, &str); 5] = [
    (400, "Montserrat-Regular.ttf"),
    (500, "Montserrat-Medium.ttf"),
    (600, "Montserrat-SemiBold.ttf"),
    (700, "Montserrat-Bold.ttf"),
    (900, "Montserrat-Black.ttf"),
];

#[derive(Default)]
struct Collect {
    glyphs: Vec<GlyphId>,
    pos: Vec<Point>,
    out: Vec<(GlyphId, f32)>,
    advance: f32,
}
impl RunHandler for Collect {
    fn begin_line(&mut self) {}
    fn run_info(&mut self, _: &RunInfo) {}
    fn commit_run_info(&mut self) {}
    fn run_buffer(&mut self, info: &RunInfo) -> Buffer<'_> {
        self.glyphs = vec![0; info.glyph_count];
        self.pos = vec![Point::default(); info.glyph_count];
        Buffer {
            glyphs: &mut self.glyphs,
            positions: &mut self.pos,
            offsets: None,
            clusters: None,
            point: Point::new(self.advance, 0.0),
        }
    }
    fn commit_run_buffer(&mut self, info: &RunInfo) {
        for i in 0..self.glyphs.len() {
            self.out.push((self.glyphs[i], self.pos[i].x));
        }
        self.advance += info.advance.x;
    }
    fn commit_line(&mut self) {}
}

/// A run of text shaped at a size: glyph ids, their pen x, and the run's advance.
pub struct Shaped {
    pub glyphs: Vec<GlyphId>,
    pub xs: Vec<f32>,
    pub width: f32,
    /// what the face has no glyph for (an emoji), in the face the system falls back to: face, glyphs, pen xs
    pub fallback: Vec<(Typeface, Vec<GlyphId>, Vec<f32>)>,
}

/// A character that belongs with the one before it whatever the face: joiners, variation selectors, skin tones.
fn attaches(c: char) -> bool {
    matches!(c as u32, 0x200D | 0xFE00..=0xFE0F | 0x1F3FB..=0x1F3FF | 0xE0020..=0xE007F)
}

fn tag(t: &[u8; 4]) -> u32 {
    u32::from_be_bytes(*t)
}

impl Fonts {
    /// `dir`: the folder with the Montserrat files (src/renderer/fonts).
    pub fn new(dir: &str) -> Fonts {
        let mgr = FontMgr::new();
        let shaper =
            skia_safe::shapers::hb::shape_dont_wrap_or_reorder(mgr.clone()).unwrap_or_else(|| Shaper::new(None));
        Fonts { mgr, dir: dir.into(), faces: HashMap::new(), files: HashMap::new(), mono: None, shaper, set: None }
    }

    /// The draw list's fonts from its header line (none in a list from before: --fonts and the system, as before).
    pub fn use_header(&mut self, header: &str, public: &str) -> Result<()> {
        self.set = FontSet::from_header(header, &self.dir, public, &self.mgr)?;
        Ok(())
    }

    pub fn face(&mut self, family: &str, weight: u32) -> Result<Typeface> {
        if let Some(set) = &mut self.set {
            return set.face(family, weight)?.ok_or_else(|| anyhow!("caption font: the draw list has no {family}"));
        }
        let (w, file) = *WEIGHTS.iter().min_by_key(|(w, _)| w.abs_diff(weight)).unwrap();
        if let Some(t) = self.faces.get(&w) {
            return Ok(t.clone());
        }
        let path = format!("{}/{}", self.dir, file);
        let bytes = std::fs::read(&path).map_err(|e| anyhow!("caption font {path}: {e} (pass --fonts <dir>)"))?;
        let tf = self
            .mgr
            .new_from_data(skia_safe::Data::new_copy(&bytes), None)
            .ok_or_else(|| anyhow!("{path}: not a font Skia can read"))?;
        self.faces.insert(w, tf.clone());
        Ok(tf)
    }

    /// A font file in the fonts folder, by name (editorial type: type.rs).
    pub fn file(&mut self, name: &str) -> Result<Typeface> {
        if let Some(t) = self.files.get(name) {
            return Ok(t.clone());
        }
        if name.contains('/') || name.contains("..") {
            return Err(anyhow!("font {name}: a file name in the fonts folder, not a path"));
        }
        let path = format!("{}/{}", self.dir, name);
        let bytes = std::fs::read(&path).map_err(|e| anyhow!("font {path}: {e} (pass --fonts <dir>)"))?;
        let tf = self
            .mgr
            .new_from_data(skia_safe::Data::new_copy(&bytes), None)
            .ok_or_else(|| anyhow!("{path}: not a font Skia can read"))?;
        self.files.insert(name.into(), tf.clone());
        Ok(tf)
    }

    /// The code pill's face at the caption's weight: with the list's fonts, the first family of the component's
    /// stack that they have (Studio bundles JetBrains Mono), else none (the caption's own face) and never the
    /// system's; a list from before: the first installed, bold, as before.
    fn mono(&mut self, weight: u32) -> Option<Typeface> {
        let stack = ["JetBrains Mono", "SF Mono", "Fira Code", "Menlo", "Courier New", "monospace"];
        if let Some(set) = self.set.as_mut() {
            return set.first_of(&stack, weight);
        }
        if self.mono.is_none() {
            self.mono = stack.iter().find_map(|f| self.mgr.match_family_style(f, skia_safe::FontStyle::bold()));
        }
        self.mono.clone()
    }

    fn font(tf: &Typeface, size: f32) -> Font {
        let mut f = Font::from_typeface(tf, size);
        f.set_subpixel(true);
        f.set_linear_metrics(true);
        f.set_hinting(skia_safe::FontHinting::None);
        f.set_edging(skia_safe::font::Edging::AntiAlias);
        f
    }

    /// Shape with kerning and the font's default ligatures, as the browser does. Characters the face lacks (emoji)
    /// are shaped in the face the system falls back to for them, as the browser's font fallback does.
    pub fn shape(&self, tf: &Typeface, size: f32, text: &str) -> Shaped {
        let mut out = Shaped { glyphs: vec![], xs: vec![], width: 0.0, fallback: vec![] };
        // runs of text by whether the face has the characters
        let mut runs: Vec<(usize, usize, bool)> = Vec::new();
        for (i, ch) in text.char_indices() {
            let has = tf.unichar_to_glyph(ch as i32) != 0;
            let end = i + ch.len_utf8();
            match runs.last_mut() {
                Some(r) if r.2 == has || attaches(ch) => r.1 = end,
                _ => runs.push((i, end, has)),
            }
        }
        for (from, to, has) in runs {
            let part = &text[from..to];
            let first = part.chars().next().unwrap_or(' ');
            let other = match (&self.set, has) {
                (_, true) => None,
                // the draw list's fallback chain, and nothing else
                (Some(set), false) => set.fallback_for(first),
                (None, false) => {
                    self.mgr.match_family_style_character("", skia_safe::FontStyle::normal(), &["en"], first as i32)
                }
            };
            let (glyphs, xs, advance) = self.shape_run(other.as_ref().unwrap_or(tf), size, part);
            let xs: Vec<f32> = xs.iter().map(|x| x + out.width).collect();
            match other {
                Some(face) => out.fallback.push((face, glyphs, xs)),
                None => {
                    out.glyphs.extend(glyphs);
                    out.xs.extend(xs);
                }
            }
            out.width += advance;
        }
        out
    }

    fn shape_run(&self, tf: &Typeface, size: f32, text: &str) -> (Vec<GlyphId>, Vec<f32>, f32) {
        let font = Self::font(tf, size);
        let n = text.len();
        let feats = [Feature { tag: tag(b"kern"), value: 1, start: 0, end: n }];
        let mut h = Collect::default();
        self.shaper.shape_with_iterators_and_features(
            text,
            &mut Shaper::new_trivial_font_run_iterator(&font, n),
            &mut skia_safe::shapers::primitive::trivial_bidi_run_iterator(0, n),
            &mut skia_safe::shapers::primitive::trivial_script_run_iterator(0, n),
            &mut Shaper::new_trivial_language_run_iterator("en", n),
            &feats,
            f32::MAX,
            &mut h,
        );
        (h.out.iter().map(|g| g.0).collect(), h.out.iter().map(|g| g.1).collect(), h.advance)
    }
}

/// Ascent and descent as Blink lays text out with them: each rounded to a whole pixel.
fn ascent_descent(tf: &Typeface, size: f32) -> (f32, f32) {
    let (_, m) = Fonts::font(tf, size).metrics();
    ((-m.ascent).round(), m.descent.round())
}

/// A line box's extent above and below the baseline for text of this face and size at a line height: the leading
/// is split in two, the upper half rounded down (LayoutNG's FontHeight::AddLeading).
fn strut(tf: &Typeface, size: f32, line_height: f32) -> (f32, f32) {
    let (a, d) = ascent_descent(tf, size);
    let above = a + ((line_height - (a + d)) / 2.0).floor();
    (above, line_height - above)
}

/// An atomic inline of the caption's line: a token's inline-block, or a badge image.
struct Item {
    width: f32,
    /// extent above and below the line's baseline
    above: f32,
    below: f32,
    /// a space separates it from the item before
    space_before: bool,
    what: What,
}
enum What {
    Word { token: usize, shaped: Shaped, face: Typeface, size: f32, pad_x: f32, margin: f32 },
    Badge { image: Image, h: f32 },
}

pub struct Laid {
    font_size: f32,
    items: Vec<Item>,
    /// (first item, one past the last, width, above, below) per line
    lines: Vec<(usize, usize, f32, f32, f32)>,
    /// the text block's content width (the div's): the widest line, or max_width once it wraps
    width: f32,
    height: f32,
    space: f32,
}

/// Lay one page out. `badge`: loads a badge image by its path under the public dir.
pub fn layout(c: &Caption, fonts: &mut Fonts, badge: &mut dyn FnMut(&str) -> Option<Image>) -> Result<Laid> {
    // fitText: the longest word at 100 px, regular weight (the component passes no weight), scaled to the width
    let regular = fonts.face(&c.font_family, 400)?;
    let w100 = fonts.shape(&regular, 100.0, &c.longest_word).width;
    let fs = if w100 > 0.0 { c.max_font_size.min(c.max_width / w100 * 100.0) } else { c.max_font_size };
    let face = fonts.face(&c.font_family, c.font_weight)?;
    let line_h = c.line_height * fs;
    let (strut_above, strut_below) = strut(&face, fs, line_h);
    let space = fonts.shape(&face, fs, " ").width;

    let mut items: Vec<Item> = Vec::new();
    for (i, t) in c.tokens.iter().enumerate() {
        if t.text.is_empty() {
            continue;
        }
        let mut space_before = !items.is_empty();
        if let Some(img) = t.badge.as_deref().and_then(&mut *badge) {
            // an inline-block 2.5 em high, vertical-align: middle (its middle half an x-height above the
            // baseline), 0.1 em from the word
            let h = fs * 2.5;
            let w = img.width() as f32 * h / img.height().max(1) as f32;
            let (_, m) = Fonts::font(&face, fs).metrics();
            let mid = m.x_height / 2.0;
            items.push(Item {
                width: w + fs * 0.1,
                above: h / 2.0 + mid,
                below: h / 2.0 - mid,
                space_before,
                what: What::Badge { image: img, h },
            });
            space_before = false;
        }
        let (tf, size, pad_x, pad_y, margin) = if t.code {
            (fonts.mono(c.font_weight).unwrap_or_else(|| face.clone()), fs * 0.88, fs * 0.12, fs * 0.04, fs * 0.02)
        } else {
            (face.clone(), fs, 0.0, 0.0, 0.0)
        };
        let shaped = fonts.shape(&tf, size, &t.text);
        let (mut above, mut below) =
            if t.code { strut(&tf, size, c.line_height * size) } else { (strut_above, strut_below) };
        above += pad_y;
        below += pad_y;
        if t.underline.is_some() {
            // the bar is a block under the text inside the inline-block: 0.01 em margin, 0.1 em high
            below += fs * 0.11;
        }
        items.push(Item {
            width: shaped.width + 2.0 * pad_x + 2.0 * margin,
            above,
            below,
            space_before,
            what: What::Word { token: i, shaped, face: tf, size, pad_x, margin },
        });
    }

    // greedy line breaking at the spaces (and around a badge)
    let mut lines = Vec::new();
    let (mut first, mut w) = (0usize, 0.0f32);
    for (i, it) in items.iter().enumerate() {
        let gap = if i > first && it.space_before { space } else { 0.0 };
        if i > first && w + gap + it.width > c.max_width + 0.01 {
            lines.push((first, i, w));
            first = i;
            w = it.width;
        } else {
            w += gap + it.width;
        }
    }
    if first < items.len() {
        lines.push((first, items.len(), w));
    }
    let lines: Vec<(usize, usize, f32, f32, f32)> = lines
        .into_iter()
        .map(|(a, b, w)| {
            let above = items[a..b].iter().fold(strut_above, |m, it| m.max(it.above));
            let below = items[a..b].iter().fold(strut_below, |m, it| m.max(it.below));
            (a, b, w, above, below)
        })
        .collect();
    let widest = lines.iter().fold(0.0f32, |m, l| m.max(l.2));
    let width = if lines.len() > 1 { c.max_width } else { widest.min(c.max_width) };
    let height = lines.iter().map(|l| l.3 + l.4).sum();
    Ok(Laid { font_size: fs, items, lines, width, height, space })
}

fn glyphs(canvas: &Canvas, s: &Shaped, face: &Typeface, size: f32, x: f32, y: f32, paint: &Paint) {
    let pts: Vec<Point> = s.xs.iter().map(|gx| Point::new(*gx, 0.0)).collect();
    canvas.draw_glyphs_at(&s.glyphs, pts.as_slice(), (x, y), &Fonts::font(face, size), paint);
}

/// The fallback runs (emoji): in their own colours, at the fill's alpha, with no stroke.
fn fallback_glyphs(canvas: &Canvas, s: &Shaped, size: f32, x: f32, y: f32) {
    let mut paint = Paint::default();
    paint.set_anti_alias(true);
    for (face, ids, xs) in &s.fallback {
        let pts: Vec<Point> = xs.iter().map(|gx| Point::new(*gx, 0.0)).collect();
        canvas.draw_glyphs_at(ids, pts.as_slice(), (x, y), &Fonts::font(face, size), &paint);
    }
}

/// Paint a laid-out page (layout px; the canvas carries the render scale).
pub fn draw(canvas: &Canvas, c: &Caption, l: &Laid) {
    if c.opacity <= 0.0 || l.items.is_empty() {
        return;
    }
    let fs = l.font_size;
    let (pad_x, pad_y) = if c.plate.is_some() { (fs * 0.42, fs * 0.24) } else { (0.0, 0.0) };
    // the div (text plus the plate's padding) is centred in the box both ways
    let (bw, bh) = (l.width + 2.0 * pad_x, l.height + 2.0 * pad_y);
    let bx = c.bx.x + (c.bx.w - bw) / 2.0;
    let by = c.bx.y + (c.bx.h - bh) / 2.0;

    let saved = canvas.save();
    if c.opacity < 1.0 {
        let mut p = Paint::default();
        p.set_alpha_f(c.opacity);
        canvas.save_layer(&SaveLayerRec::default().paint(&p));
    }
    if c.scale != 1.0 || c.translate_y != 0.0 {
        // transform: scale(s) translateY(y), about the div's centre
        let (cx, cy) = (bx + bw / 2.0, by + bh / 2.0);
        canvas.translate((cx, cy));
        canvas.scale((c.scale, c.scale));
        canvas.translate((-cx, -cy + c.translate_y));
    }
    if let Some(plate) = &c.plate {
        let mut p = Paint::new(color::parse(&plate.color), None);
        p.set_anti_alias(true);
        canvas.draw_rrect(RRect::new_rect_xy(Rect::from_xywh(bx, by, bw, bh), fs * 0.28, fs * 0.28), &p);
    }
    let stroke_w = match (&c.plate, c.stroke_ratio) {
        (None, Some(r)) => (fs * r).round(),
        _ => 0.0,
    };

    let mut top = by + pad_y;
    for (a, b, w, above, below) in &l.lines {
        let baseline = (top + above).round();
        let mut x = bx + pad_x + (l.width - w) / 2.0;
        for (i, it) in l.items[*a..*b].iter().enumerate() {
            if i > 0 && it.space_before {
                x += l.space;
            }
            match &it.what {
                What::Badge { image, h } => {
                    let r = Rect::from_xywh(x, baseline - it.above, it.width - fs * 0.1, *h);
                    // filter: drop-shadow(0 2px 6px rgba(0,0,0,0.5))
                    let shadow = skia_safe::image_filters::drop_shadow(
                        (0.0, 2.0),
                        (3.0, 3.0),
                        skia_safe::Color::from_argb(128, 0, 0, 0),
                        None,
                        None,
                        None,
                    );
                    let mut p = Paint::default();
                    p.set_image_filter(shadow);
                    canvas.draw_image_rect_with_sampling_options(
                        image,
                        None,
                        r,
                        skia_safe::SamplingOptions::new(skia_safe::FilterMode::Linear, skia_safe::MipmapMode::Linear),
                        &p,
                    );
                }
                What::Word { token, shaped, face, size, pad_x: px, margin } => {
                    let t: &Token = &c.tokens[*token];
                    let k = t.scale.unwrap_or(1.0);
                    canvas.save();
                    if k != 1.0 {
                        // transform: scale() about the inline-block's centre
                        let (cx, cy) = (x + it.width / 2.0, baseline + (it.below - it.above) / 2.0);
                        canvas.translate((cx, cy));
                        canvas.scale((k, k));
                        canvas.translate((-cx, -cy));
                    }
                    if t.code {
                        let r = Rect::from_ltrb(
                            x + margin,
                            baseline - it.above,
                            x + it.width - margin,
                            baseline + it.below,
                        );
                        let mut p = Paint::new(color::parse("rgba(255,255,255,0.12)"), None);
                        p.set_anti_alias(true);
                        canvas.draw_rrect(RRect::new_rect_xy(r, fs * 0.15, fs * 0.15), &p);
                    }
                    let tx = x + margin + px;
                    if let Some(sh) = &c.text_shadow {
                        if c.plate.is_none() {
                            let mut p = Paint::new(color::parse(&sh.color), None);
                            p.set_anti_alias(true);
                            p.set_mask_filter(MaskFilter::blur(BlurStyle::Normal, sh.blur / 2.0, None));
                            glyphs(canvas, shaped, face, *size, tx + sh.dx, baseline + sh.dy, &p);
                        }
                    }
                    if stroke_w > 0.0 {
                        // -webkit-text-stroke with paint-order: stroke: the outline first, centred on the glyph's
                        // edge, then the fill over its inner half
                        let mut p = Paint::new(color::parse("#000"), None);
                        p.set_anti_alias(true);
                        p.set_style(PaintStyle::Stroke);
                        p.set_stroke_width(stroke_w);
                        p.set_stroke_join(skia_safe::PaintJoin::Miter);
                        glyphs(canvas, shaped, face, *size, tx, baseline, &p);
                    }
                    let mut p = Paint::new(color::parse(&t.color), None);
                    p.set_anti_alias(true);
                    glyphs(canvas, shaped, face, *size, tx, baseline, &p);
                    fallback_glyphs(canvas, shaped, *size, tx, baseline);
                    if let Some(u) = t.underline.as_ref().filter(|u| u.shown) {
                        let bar = Rect::from_xywh(x, baseline + it.below - fs * 0.1, it.width, fs * 0.1);
                        let rr = RRect::new_rect_xy(bar, fs * 0.05, fs * 0.05);
                        let col = color::parse(&u.color);
                        // box-shadow: 0 0 0.08em: a blurred copy under the bar (sigma is half the CSS radius)
                        let mut glow = Paint::new(col, None);
                        glow.set_anti_alias(true);
                        glow.set_mask_filter(MaskFilter::blur(BlurStyle::Normal, fs * 0.04, None));
                        canvas.draw_rrect(rr, &glow);
                        let mut p = Paint::new(col, None);
                        p.set_anti_alias(true);
                        canvas.draw_rrect(rr, &p);
                    }
                    canvas.restore();
                }
            }
            x += it.width;
        }
        top += above + below;
    }
    canvas.restore_to_count(saved);
}
