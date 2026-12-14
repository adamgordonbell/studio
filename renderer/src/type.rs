//! Editorial type (docs/editorial-type.md): big fitted lines around the speaker's head, word-timed.
//!
//! Two halves. `--shape` is the planner's measuring tape: it shapes each line with HarfBuzz through SkShaper
//! (kerning on, ligatures off, the block's tracking and word space) and answers glyph ids, pen xs and ink boxes in
//! em, so the TypeScript layout (src/compositor/type-layout.ts) fits lines with the very metrics drawn here. Then
//! the text op: a run of those glyphs at their placed xs, with its entrance state at this frame:
//!
//! ```text
//! save_layer(opacity, blur)              the run fades and blurs as one
//!   [stretch: scale y about the line]
//!   draw_glyphs_at                        glyph ids at their pen xs on the baseline
//!   [wipe: DstIn a horizontal ramp]       shown left of x0, gone right of x1
//! restore
//! ```
use crate::color;
use crate::drawlist::TextRun;
use crate::text::Fonts;
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use skia_safe::shaper::run_handler::{Buffer, RunHandler, RunInfo};
use skia_safe::{
    canvas::SaveLayerRec, image_filters, shaper::Feature, BlendMode, Canvas, Color, Font, FontMgr, GlyphId, Paint,
    PaintStyle, Point, Rect, Shaper, TileMode, Typeface,
};

const UPEM: f32 = 1000.0;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShapeLine {
    font: String,
    text: String,
    tracking_em: f32,
    word_space_em: f32,
    /// extra OpenType features, on for the whole line (`tnum`: tabular figures, for a count-up that must not jitter)
    #[serde(default)]
    features: Vec<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ShapedLine {
    text: String,
    font: String,
    cap_em: f32,
    glyphs: Vec<ShapedGlyph>,
}
#[derive(Serialize)]
struct ShapedGlyph {
    id: GlyphId,
    x: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    ink: Option<[f32; 4]>,
}

#[derive(Default)]
struct Collect {
    glyphs: Vec<GlyphId>,
    pos: Vec<Point>,
    clusters: Vec<u32>,
    out: Vec<(GlyphId, f32, u32)>,
    advance: f32,
}
impl RunHandler for Collect {
    fn begin_line(&mut self) {}
    fn run_info(&mut self, _: &RunInfo) {}
    fn commit_run_info(&mut self) {}
    fn run_buffer(&mut self, info: &RunInfo) -> Buffer<'_> {
        self.glyphs = vec![0; info.glyph_count];
        self.pos = vec![Point::default(); info.glyph_count];
        self.clusters = vec![0; info.glyph_count];
        Buffer {
            glyphs: &mut self.glyphs,
            positions: &mut self.pos,
            offsets: None,
            clusters: Some(&mut self.clusters),
            point: Point::new(self.advance, 0.0),
        }
    }
    fn commit_run_buffer(&mut self, info: &RunInfo) {
        for i in 0..self.glyphs.len() {
            self.out.push((self.glyphs[i], self.pos[i].x, self.clusters[i]));
        }
        self.advance += info.advance.x;
    }
    fn commit_line(&mut self) {}
}

fn tag(t: &[u8; 4]) -> u32 {
    u32::from_be_bytes(*t)
}

fn em_font(tf: &Typeface) -> Font {
    let mut font = Font::from_typeface(tf, UPEM);
    font.set_subpixel(true);
    font.set_linear_metrics(true);
    font.set_hinting(skia_safe::FontHinting::None);
    font
}

/// One line: HarfBuzz with kerning on and ligatures off, then the space advance replaced by `word_em` and `track_em`
/// added after every glyph. Ink boxes come from the outlines (Font::get_bounds is too coarse at large sizes).
fn shape_line(shaper: &Shaper, tf: &Typeface, l: &ShapeLine) -> ShapedLine {
    let font = em_font(tf);
    let text = l.text.as_str();
    let n = text.len();
    let mut feats = vec![
        Feature { tag: tag(b"kern"), value: 1, start: 0, end: n },
        Feature { tag: tag(b"liga"), value: 0, start: 0, end: n },
    ];
    for f in &l.features {
        if let Ok(t) = <[u8; 4]>::try_from(f.as_bytes()) {
            feats.push(Feature { tag: tag(&t), value: 1, start: 0, end: n });
        }
    }
    let mut h = Collect::default();
    shaper.shape_with_iterators_and_features(
        text,
        &mut Shaper::new_trivial_font_run_iterator(&font, n),
        &mut skia_safe::shapers::primitive::trivial_bidi_run_iterator(0, n),
        &mut skia_safe::shapers::primitive::trivial_script_run_iterator(0, n),
        &mut Shaper::new_trivial_language_run_iterator("en", n),
        &feats,
        f32::MAX,
        &mut h,
    );
    let mut glyphs = Vec::new();
    let mut x = 0.0f32;
    for (i, (id, px, cluster)) in h.out.iter().enumerate() {
        let next = h.out.get(i + 1).map(|g| g.1).unwrap_or(h.advance);
        let space = text[*cluster as usize..].starts_with(char::is_whitespace);
        let adv = if space { l.word_space_em } else { (next - px) / UPEM };
        let ink = if space {
            None
        } else {
            let b = font.get_path(*id).map(|p| p.compute_tight_bounds()).unwrap_or_default();
            Some([b.left / UPEM, -b.top / UPEM, b.width() / UPEM, b.height() / UPEM])
        };
        glyphs.push(ShapedGlyph { id: *id, x, ink });
        x += adv + l.tracking_em;
    }
    let cap = tf.unichar_to_glyph('H' as i32);
    let cap_em = font.get_path(cap).map(|p| -p.compute_tight_bounds().top / UPEM).unwrap_or(0.7);
    ShapedLine { text: l.text.clone(), font: l.font.clone(), cap_em, glyphs }
}

/// `studio-render --shape <request.json> [--fonts <dir>]`: the request's lines shaped, as JSON on stdout.
pub fn shape_cmd(request: &str, fonts_dir: &str) -> Result<()> {
    let lines: Vec<ShapeLine> =
        serde_json::from_str(&std::fs::read_to_string(request).with_context(|| format!("reading {request}"))?)
            .context("the shape request: [{font, text, trackingEm, wordSpaceEm}]")?;
    let mut fonts = Fonts::new(fonts_dir);
    let shaper =
        skia_safe::shapers::hb::shape_dont_wrap_or_reorder(FontMgr::new()).unwrap_or_else(|| Shaper::new(None));
    let mut out = Vec::new();
    for l in &lines {
        let tf = fonts.file(&l.font)?;
        out.push(shape_line(&shaper, &tf, l));
    }
    println!("{}", serde_json::to_string(&out)?);
    Ok(())
}

/// Draw one text op.
pub fn draw(canvas: &Canvas, fonts: &mut Fonts, t: &TextRun) -> Result<()> {
    if t.opacity <= 0.0 || t.glyphs.is_empty() || t.size <= 0.0 {
        return Ok(());
    }
    let tf = fonts.file(&t.font)?;
    let mut font = Font::from_typeface(&tf, t.size);
    font.set_subpixel(true);
    font.set_linear_metrics(true);
    font.set_hinting(skia_safe::FontHinting::None);
    font.set_edging(skia_safe::font::Edging::AntiAlias);

    let mut lp = Paint::default();
    lp.set_alpha_f(t.opacity.clamp(0.0, 1.0));
    if let Some([sx, sy]) = t.blur {
        if sx > 0.0 || sy > 0.0 {
            lp.set_image_filter(image_filters::blur((sx, sy), TileMode::Decal, None, None));
        }
    }
    canvas.save_layer(&SaveLayerRec::default().paint(&lp));
    let saved = canvas.save();
    if let Some([s, y]) = t.stretch {
        canvas.translate((0.0, y));
        canvas.scale((1.0, s));
        canvas.translate((0.0, -y));
    }
    let pts: Vec<Point> = t.xs.iter().map(|x| Point::new(*x, 0.0)).collect();
    if let Some(sh) = &t.shadow {
        let mut p = Paint::new(color::parse(&sh.color), None);
        p.set_anti_alias(true);
        // The blur as an image filter (the run drawn into a layer, then blurred), not a blur mask filter: on a
        // photo card's 250 px capitals, whose size changes every frame, the mask filter cost about 4 ms a line, most
        // of the card's draw time. Same Gaussian (SSIM 0.9999 against it); sigma stays in device px, as the mask
        // filter's was (respect_ctm false).
        if sh.sigma > 0.0 {
            let m = canvas.local_to_device_as_3x3();
            let k = (m.scale_x().powi(2) + m.skew_y().powi(2)).sqrt().max(1e-6);
            p.set_image_filter(image_filters::blur((sh.sigma / k, sh.sigma / k), TileMode::Decal, None, None));
        }
        // the outline's width, and the spread grown all round (a stroke of twice it, centred on the edge)
        let grow = t.stroke.as_ref().map_or(0.0, |st| st.width) + 2.0 * sh.spread.max(0.0);
        if grow > 0.0 {
            p.set_style(PaintStyle::StrokeAndFill);
            p.set_stroke_width(grow);
            if sh.spread > 0.0 {
                p.set_stroke_join(skia_safe::paint::Join::Round);
            }
        }
        canvas.draw_glyphs_at(&t.glyphs, pts.as_slice(), (sh.dx, t.y + sh.dy), &font, &p);
    }
    if let Some(st) = &t.stroke {
        let mut p = Paint::new(color::parse(&st.color), None);
        p.set_anti_alias(true);
        p.set_style(PaintStyle::Stroke);
        p.set_stroke_width(st.width);
        p.set_stroke_join(skia_safe::paint::Join::Round);
        canvas.draw_glyphs_at(&t.glyphs, pts.as_slice(), (0.0, t.y), &font, &p);
    }
    let mut paint = Paint::new(color::parse(&t.color), None);
    paint.set_anti_alias(true);
    if let Some(g) = &t.gradient {
        #[allow(deprecated)]
        paint.set_shader(skia_safe::gradient_shader::linear(
            (Point::new(g.from[0], g.from[1]), Point::new(g.to[0], g.to[1])),
            &[color::parse(&t.color).to_color(), color::parse(&g.color).to_color()][..],
            None,
            TileMode::Clamp,
            None,
            None,
        ));
    }
    canvas.draw_glyphs_at(&t.glyphs, pts.as_slice(), (0.0, t.y), &font, &paint);
    canvas.restore_to_count(saved);
    if let Some([x0, x1]) = t.wipe {
        let mut m = Paint::default();
        m.set_blend_mode(BlendMode::DstIn);
        let (a, b) = (x0.min(x1 - 0.01), x1);
        // the two-stop ramp of the older gradient API (its replacement, skia_safe::gradient, wants more ceremony)
        #[allow(deprecated)]
        m.set_shader(skia_safe::gradient_shader::linear(
            (Point::new(a, 0.0), Point::new(b, 0.0)),
            &[Color::BLACK, Color::TRANSPARENT][..],
            None,
            TileMode::Clamp,
            None,
            None,
        ));
        // everywhere: DstIn leaves alone what it does not cover
        canvas.draw_rect(Rect::from_ltrb(-1e5, -1e5, 1e5, 1e5), &m);
    }
    canvas.restore();
    Ok(())
}
