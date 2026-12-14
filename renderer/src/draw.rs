//! One frame of the draw list onto a Skia canvas. The only code that knows both the list's ops and Skia.
//!
//! Everything is drawn in layout pixels under one canvas scale (the composition's renderScale, times --scale), on
//! gamma-encoded values with no colour management: that is how Chrome composites the same picture, and the list's
//! numbers (sigmas, radii, the grade's levels) are stated that way.
use crate::color;
use crate::decode::{Pool, Shown};
use crate::drawlist::{
    Border, Caption, EdgeFade, Effect, Fill, Frame, Header, Op, OpLayer, Picture, Radius, Shadow, R,
};
use crate::gpu::Backend;
use crate::text::{self, Fonts};
use anyhow::{anyhow, Result};
use skia_safe::{
    canvas::{SaveLayerRec, SrcRectConstraint},
    color_filters, image_filters, BlendMode, BlurStyle, Canvas, ClipOp, Color, FilterMode, Image, MaskFilter,
    MipmapMode, Paint, Point, RRect, Rect, SamplingOptions, TileMode,
};
use std::collections::HashMap;

// Below MIP_BELOW a picture is drawn from mipmaps (a 4K recording in a corner PiP is a tenth of its size: plain
// bilinear would alias).
use crate::needs::{op_needs, Need, OpNeeds, MIP_BELOW};

pub struct Renderer {
    pub backend: Backend,
    pub pool: Pool,
    pub fonts: Fonts,
    /// uploaded frames by track: (the frame's serial, has mipmaps, image)
    images: HashMap<u64, (u64, bool, Image)>,
    stills: HashMap<String, Option<Image>>,
    /// each still's file modification time when it was read
    still_stamps: HashMap<String, Option<std::time::SystemTime>>,
    /// the canvas scale: output px per layout px
    pub k: f32,
    pub upload_s: f64,
    /// the look and teeth shaders (effects.rs)
    fx: crate::effects::Effects,
    /// this frame's matte images, by op index (layers.rs: an occluder's alpha)
    mattes: Vec<Option<Image>>,
    /// a whip's or zoom's sub-frame accumulation (smear.rs)
    smearer: crate::smear::Smearer,
}

/// The smear an op carries (a whip or zoom, smear.rs): a picture's, or a cut-out's, from its picture.
fn smear_of(op: &Op) -> Option<crate::smear::Smear> {
    op.picture().and_then(crate::smear::of)
}

/// The zoom blur an op carries (one plane of a camera punch, zoomblur.rs).
fn zoom_of(op: &Op) -> Option<crate::zoomblur::ZoomBlur> {
    op.picture().and_then(crate::zoomblur::of)
}

pub(crate) fn rect(r: &R) -> Rect {
    Rect::from_xywh(r.x, r.y, r.w, r.h)
}
pub(crate) fn rrect(r: Rect, rad: &Radius, grow: f32) -> RRect {
    let r = r.with_outset((grow, grow));
    RRect::new_rect_xy(r, (rad.rx + grow).max(0.0), (rad.ry + grow).max(0.0))
}

/// The grade as a colour matrix on 0..1 values: out8 = (in8 × gain − black) × scale + 6. Chrome rounds the graded
/// value down where Skia rounds to nearest, so half a level comes off first.
fn grade_matrix(gain: &[f32; 3], black: f32, scale: f32) -> [f32; 20] {
    let mut m = [0f32; 20];
    for c in 0..3 {
        m[c * 5 + c] = gain[c] * scale;
        m[c * 5 + 4] = (6.0 - black * scale - 0.5) / 255.0;
    }
    m[18] = 1.0;
    m
}

pub(crate) fn blend_mode(name: &str) -> Option<BlendMode> {
    Some(match name {
        "multiply" => BlendMode::Multiply,
        "screen" => BlendMode::Screen,
        "overlay" => BlendMode::Overlay,
        "darken" => BlendMode::Darken,
        "lighten" => BlendMode::Lighten,
        "color-dodge" => BlendMode::ColorDodge,
        "color-burn" => BlendMode::ColorBurn,
        "hard-light" => BlendMode::HardLight,
        "soft-light" => BlendMode::SoftLight,
        "difference" => BlendMode::Difference,
        "exclusion" => BlendMode::Exclusion,
        "hue" => BlendMode::Hue,
        "saturation" => BlendMode::Saturation,
        "color" => BlendMode::Color,
        "luminosity" => BlendMode::Luminosity,
        "plus-lighter" => BlendMode::Plus,
        _ => return None,
    })
}

struct Fx<'a> {
    grade: Option<[f32; 20]>,
    content_blur: Option<(f32, f32)>,
    layer_blur: Option<(f32, f32)>,
    group: Option<&'a str>,
}
fn effects(p: &Picture) -> Fx<'_> {
    let mut fx = Fx { grade: None, content_blur: None, layer_blur: None, group: None };
    for e in &p.effects {
        match e {
            Effect::Grade { gain, black, scale } => fx.grade = Some(grade_matrix(gain, *black, *scale)),
            Effect::Blur { sigma_x, sigma_y, stage, group } if *sigma_x > 0.0 || *sigma_y > 0.0 => {
                if stage == "content" {
                    fx.content_blur = Some((*sigma_x, *sigma_y));
                } else {
                    fx.layer_blur = Some((*sigma_x, *sigma_y));
                    fx.group = group.as_deref();
                }
            }
            Effect::Blur { .. } | Effect::Look(_) | Effect::Teeth(_) => {} // look, teeth: effects.rs
            Effect::Smear { .. } | Effect::ZoomBlur { .. } => {}           // the group's: smear.rs, zoomblur.rs
        }
    }
    fx
}

/// The box's own decoration, under its content: a CSS box-shadow (not painted under the box itself) and a border
/// ring. `inner` is the op's dst: the area inside the border, with the op's radii; the border lies outside it.
fn decorate(canvas: &Canvas, inner: Rect, rad: &Radius, border: &Option<Border>, shadow: &Option<Shadow>) {
    let bw = border.as_ref().map(|b| b.width).unwrap_or(0.0);
    let outer = rrect(inner, rad, bw);
    if let Some(sh) = shadow {
        canvas.save();
        canvas.clip_rrect(outer, ClipOp::Difference, true);
        let mut p = Paint::new(color::parse(&sh.color), None);
        p.set_anti_alias(true);
        if sh.blur > 0.0 {
            // CSS's blur radius is twice the Gaussian's sigma
            p.set_mask_filter(MaskFilter::blur(BlurStyle::Normal, sh.blur / 2.0, None));
        }
        canvas.draw_rrect(outer.with_offset((sh.dx, sh.dy)), &p);
        canvas.restore();
    }
    if let Some(b) = border {
        let mut p = Paint::new(color::parse(&b.color), None);
        p.set_anti_alias(true);
        canvas.draw_drrect(outer, rrect(inner, rad, 0.0), &p);
    }
}

/// The paint a finished layer is composited with (blur, then opacity, then the blend), or None when the op can be
/// drawn straight onto the frame.
fn layer_paint(opacity: f32, blur: Option<(f32, f32)>, blend: Option<BlendMode>) -> Option<Paint> {
    if opacity >= 1.0 && blur.is_none() && blend.is_none() {
        return None;
    }
    let mut p = Paint::default();
    p.set_alpha_f(opacity.clamp(0.0, 1.0));
    if let Some((sx, sy)) = blur {
        p.set_image_filter(image_filters::blur((sx, sy), TileMode::Decal, None, None));
    }
    if let Some(b) = blend {
        p.set_blend_mode(b);
    }
    Some(p)
}

impl Renderer {
    pub fn new(backend: Backend, public: &str, fonts_dir: &str, k: f32) -> Renderer {
        let pool = Pool::new(public, backend.wants_rgba());
        let fx = crate::effects::Effects::new(public);
        Renderer {
            backend,
            pool,
            fonts: Fonts::new(fonts_dir),
            images: HashMap::new(),
            stills: HashMap::new(),
            still_stamps: HashMap::new(),
            k,
            upload_s: 0.0,
            fx,
            mattes: Vec::new(),
            smearer: crate::smear::Smearer::new(),
        }
    }

    /// Read still images again when next drawn (the preview, after a recompile may have rewritten them).
    pub fn forget_stills(&mut self) {
        self.stills.clear();
        self.still_stamps.clear();
    }

    /// Forget the still images whose files changed since they were read (the rest stay uploaded). Returns how many.
    pub fn forget_changed_stills(&mut self) -> usize {
        let changed: Vec<String> = self
            .still_stamps
            .iter()
            .filter(|(src, t)| std::fs::metadata(self.pool.path(src)).and_then(|m| m.modified()).ok() != **t)
            .map(|(src, _)| src.clone())
            .collect();
        let n = changed.len();
        for src in changed {
            self.stills.remove(&src);
            self.still_stamps.remove(&src);
        }
        n
    }

    /// A still image op's picture, read once and kept.
    pub fn still(&mut self, src: &str) -> Option<Image> {
        if let Some(i) = self.stills.get(src) {
            return i.clone();
        }
        let path = self.pool.path(src);
        let img = std::fs::read(&path).ok().and_then(|b| Image::from_encoded(skia_safe::Data::new_copy(&b)));
        if img.is_none() {
            eprintln!("⚠ {path}: not an image Skia can read; not drawn");
        }
        self.still_stamps.insert(src.into(), std::fs::metadata(&path).and_then(|m| m.modified()).ok());
        self.stills.insert(src.into(), img.clone());
        img
    }

    /// Decode and upload what the frame's ops need (needs.rs: the same function the preview asks). Returns each
    /// op's picture by op index, and leaves each occluder's matte in `self.mattes`.
    fn pictures(&mut self, f: &Frame) -> Result<Vec<Option<Image>>> {
        let mut demands: Vec<(String, bool, f64)> = Vec::new();
        let mut mips: Vec<bool> = Vec::new();
        // a demand some drawn op needs (not only decode_only ones): only those are uploaded
        let mut drawn: Vec<bool> = Vec::new();
        let mut demand = |n: &Need, is_drawn: bool| -> Option<usize> {
            let Need::Video { src, alpha, time_ms, mips: m } = *n else { return None };
            let at = demands.iter().position(|d| d.0 == src && (d.2 - time_ms).abs() < 1e-6);
            let i = at.unwrap_or_else(|| {
                demands.push((src.to_string(), alpha, time_ms));
                mips.push(false);
                drawn.push(false);
                demands.len() - 1
            });
            mips[i] |= m;
            drawn[i] |= is_drawn;
            Some(i)
        };
        let needs: Vec<OpNeeds> = f.ops.iter().map(|op| op_needs(op, self.k)).collect();
        let mut which: Vec<Option<usize>> = Vec::with_capacity(needs.len());
        let mut matte_at: Vec<Option<usize>> = Vec::with_capacity(needs.len());
        for n in &needs {
            which.push(n.picture.as_ref().and_then(|p| demand(p, n.drawn)));
            matte_at.push(n.matte.as_ref().and_then(|m| demand(m, true)));
        }
        let shown: Vec<Shown> = self.pool.resolve(&demands)?;
        // two demands can land on one track (two times inside one source frame): it wants mips if either does
        let mut want_mips: HashMap<u64, bool> = HashMap::new();
        for (s, m) in shown.iter().zip(&mips) {
            *want_mips.entry(s.track).or_default() |= *m;
        }
        let t = std::time::Instant::now();
        let mut upload: HashMap<u64, bool> = HashMap::new();
        for (s, d) in shown.iter().zip(&drawn) {
            *upload.entry(s.track).or_default() |= *d;
        }
        for s in &shown {
            if !upload[&s.track] {
                continue;
            }
            let m = want_mips[&s.track];
            let fresh =
                matches!(self.images.get(&s.track), Some((serial, has, _)) if *serial == s.serial && (*has || !m));
            if !fresh {
                let img = self
                    .pool
                    .picture(&mut self.backend, s, m)
                    .ok_or_else(|| anyhow!("{}: upload failed", s.meta.path))?;
                self.images.insert(s.track, (s.serial, m, img));
            }
        }
        self.upload_s += t.elapsed().as_secs_f64();
        let live = self.pool.live_tracks();
        self.images.retain(|id, _| live.contains(id));
        let video = |i: Option<usize>, images: &HashMap<u64, (u64, bool, Image)>| {
            i.and_then(|i| images.get(&shown[i].track)).map(|e| e.2.clone())
        };
        let mut mattes = Vec::with_capacity(needs.len());
        let mut out = Vec::with_capacity(needs.len());
        for (k, n) in needs.iter().enumerate() {
            // a still (a clean plate, a photo, a near object's mask) is read once and kept
            out.push(match &n.picture {
                Some(Need::Still(src)) => self.still(src),
                Some(Need::Video { .. }) => video(which[k], &self.images),
                None => None,
            });
            mattes.push(match &n.matte {
                Some(Need::Still(src)) => self.still(src),
                Some(Need::Video { .. }) => video(matte_at[k], &self.images),
                None => None,
            });
        }
        self.mattes = mattes;
        Ok(out)
    }

    /// The picture is drawn well under its size, so its image needs mipmaps.
    pub fn wants_mips(&self, p: &Picture) -> bool {
        crate::needs::wants_mips(p, self.k)
    }

    /// The preview brings its own frames: this frame's matte images, by op index (an occluder's alpha, layers.rs).
    pub fn set_mattes(&mut self, mattes: Vec<Option<Image>>) {
        self.mattes = mattes;
    }

    pub fn draw(&mut self, canvas: &Canvas, h: &Header, f: &Frame) -> Result<()> {
        let images = self.pictures(f)?;
        self.compose(canvas, h, f, &images)
    }

    /// Draw the frame's ops with the pictures already in hand: `images[i]` is op i's (None: not drawn). `draw`
    /// decodes them with the pool; the preview (src/bin/studio-preview) brings its own.
    pub fn compose(&mut self, canvas: &Canvas, h: &Header, f: &Frame, images: &[Option<Image>]) -> Result<()> {
        self.compose_with(canvas, h, f, images, &[])
    }

    /// compose, with some runs of ops already drawn: each `(ops, image)` is those ops drawn alone onto a clear
    /// canvas of this size (draw_ops), and is laid over what is below it in their place. The preview draws a photo
    /// card's heavy layers ahead this way (src/bin/studio-preview/ahead.rs). A run starts and ends outside every
    /// opacity layer, so what its ops draw never reads what is under it: drawn apart and laid over, it is the same
    /// picture, to rounding.
    pub fn compose_with(
        &mut self,
        canvas: &Canvas,
        h: &Header,
        f: &Frame,
        images: &[Option<Image>],
        drawn: &[(std::ops::Range<usize>, Image)],
    ) -> Result<()> {
        canvas.reset_matrix();
        canvas.clear(color::parse(&h.background));
        canvas.scale((self.k, self.k));
        let mut at = 0;
        for (run, img) in drawn {
            self.draw_ops(canvas, f, images, at..run.start)?;
            canvas.save();
            canvas.reset_matrix();
            canvas.draw_image(img, (0, 0), None);
            canvas.restore();
            at = run.end;
        }
        self.draw_ops(canvas, f, images, at..f.ops.len())
    }

    /// Draw the frame's ops in `ops`, opening the opacity layers they are in and closing them all at the end. The
    /// canvas is already cleared and scaled.
    pub fn draw_ops(
        &mut self,
        canvas: &Canvas,
        f: &Frame,
        images: &[Option<Image>],
        ops: std::ops::Range<usize>,
    ) -> Result<()> {
        let end = ops.end.min(f.ops.len());
        // the opacity layers open at this point of the list, outermost first, over the canvas's own save count
        let base = canvas.save_count();
        let mut open: Vec<&OpLayer> = Vec::new();
        let mut i = ops.start;
        while i < end {
            let want = f.ops[i].layers();
            let keep = open.iter().zip(want).take_while(|(a, b)| a.id == b.id).count();
            if keep < open.len() {
                canvas.restore_to_count(base + keep);
                open.truncate(keep);
            }
            for l in &want[keep..] {
                canvas.save_layer_alpha_f(None, l.opacity.clamp(0.0, 1.0));
                open.push(l);
            }
            match &f.ops[i] {
                op if smear_of(op).is_some() => {
                    // a whip or zoom: the run of ops that carry its smear, pictures and the cut-outs over them (the
                    // person over a push with depth's plate), is drawn as one layer stack and smeared (smear.rs)
                    let s = smear_of(op).unwrap();
                    let layers = op.layers();
                    let mut j = i;
                    while j < end
                        && f.ops[j].layers() == layers
                        && smear_of(&f.ops[j]).is_some_and(|t| t.group == s.group)
                    {
                        j += 1;
                    }
                    // a picture under the run: its edge, pulled off the frame by a shifted copy, is filled back in
                    let normalise = f.ops[i..j].iter().any(|o| matches!(o, Op::Picture(_)));
                    let inputs: Vec<_> = (i..j).map(|k| self.inputs(&f.ops[k], images[k].as_ref(), k)).collect();
                    self.smearer.draw(canvas, &s, normalise, |c| {
                        for (k, (img, m)) in (i..j).zip(&inputs) {
                            self.plain(c, &f.ops[k], img.as_ref(), m.as_ref(), false);
                        }
                    });
                    i = j;
                    continue;
                }
                op if zoom_of(op).is_some() => {
                    // one plane of a camera punch: its run of ops (the room and the plate over it; the person) drawn
                    // as one layer and zoom-blurred about the eyes (zoomblur.rs)
                    let z = zoom_of(op).unwrap();
                    let layers = op.layers();
                    let mut j = i;
                    while j < end
                        && f.ops[j].layers() == layers
                        && zoom_of(&f.ops[j]).is_some_and(|t| t.group == z.group)
                    {
                        j += 1;
                    }
                    let inputs: Vec<_> = (i..j).map(|k| self.inputs(&f.ops[k], images[k].as_ref(), k)).collect();
                    let mut paint = Paint::default();
                    if let Some(filter) = self.smearer.zoom.filter(canvas, z.cx, z.cy, z.amount, 0.0, z.clear) {
                        paint.set_image_filter(filter);
                    }
                    canvas.save_layer(&SaveLayerRec::default().paint(&paint));
                    for (k, (img, m)) in (i..j).zip(&inputs) {
                        self.plain(canvas, &f.ops[k], img.as_ref(), m.as_ref(), true);
                    }
                    canvas.restore();
                    i = j;
                    continue;
                }
                Op::Picture(p) if p.decode_only => {}
                Op::Picture(p) => {
                    let fx = effects(p);
                    // ops that share a blur group are blurred as one layer (a push switch: both shots together)
                    if let (Some(g), Some(blur)) = (fx.group, fx.layer_blur) {
                        let mut j = i;
                        let paint = layer_paint(1.0, Some(blur), None).unwrap();
                        canvas.save_layer(&SaveLayerRec::default().paint(&paint));
                        while j < end {
                            let Op::Picture(q) = &f.ops[j] else { break };
                            if effects(q).group != Some(g) || q.layers != p.layers {
                                break;
                            }
                            if let Some(img) = &images[j] {
                                self.picture(canvas, q, img, false);
                            }
                            j += 1;
                        }
                        canvas.restore();
                        i = j;
                        continue;
                    }
                    if let Some(img) = &images[i] {
                        self.picture(canvas, p, img, true);
                    }
                }
                Op::Fill(fl) => fill(canvas, fl),
                Op::Caption(c) => self.caption(canvas, c)?,
                Op::Occluder(o) => {
                    // with no matte (the preview, a video matte not decoded yet) the layer stays in front
                    if let (Some(img), Some(m)) = self.inputs(&f.ops[i], images[i].as_ref(), i) {
                        crate::layers::occluder(self, canvas, o, &img, &m);
                    }
                }
                Op::Text(t) => crate::r#type::draw(canvas, &mut self.fonts, t)?,
                Op::Stroke(s) => crate::stroke::draw(canvas, s),
                Op::Path(pa) => crate::path::draw(canvas, pa),
            }
            i += 1;
        }
        canvas.restore_to_count(base);
        Ok(())
    }

    /// One op of a smear's or a zoom blur's run, as it would be drawn alone: a picture, or a cut-out through its
    /// matte. `own_blur`: a picture's layer blur too (not inside a smear, which is the blur).
    fn plain(&self, canvas: &Canvas, op: &Op, img: Option<&Image>, matte: Option<&Image>, own_blur: bool) {
        let Some(img) = img else { return };
        match op {
            Op::Picture(p) if p.decode_only => {}
            Op::Picture(p) => self.picture(canvas, p, img, own_blur),
            Op::Occluder(o) => {
                if let Some(m) = matte {
                    crate::layers::occluder(self, canvas, o, img, m);
                }
            }
            _ => {}
        }
    }

    /// Op i's picture and, for an occluder, its matte. `pictures` fills both (a still matte read once, like a still
    /// picture). The preview brings its own pictures and video mattes (set_mattes): there a still picture and a still
    /// matte (a photo card, docs/photo-cards.md) are read here.
    fn inputs(&mut self, op: &Op, img: Option<&Image>, i: usize) -> (Option<Image>, Option<Image>) {
        let Op::Occluder(o) = op else { return (img.cloned(), None) };
        let img = img.cloned().or_else(|| o.picture.still.then(|| self.still(&o.picture.src)).flatten());
        let m =
            self.mattes.get(i).cloned().flatten().or_else(|| o.matte.still.then(|| self.still(&o.matte.src)).flatten());
        (img, m)
    }

    /// One picture op: shadow and border, the picture (graded, content-blurred) clipped to the rounded rect, then
    /// the layer's blur, opacity and blend. `own_blur`: apply the op's layer blur here (false inside a blur group).
    pub(crate) fn picture(&self, canvas: &Canvas, p: &Picture, img: &Image, own_blur: bool) {
        if p.opacity <= 0.0 || p.dst.w <= 0.0 || p.dst.h <= 0.0 || p.crop.w <= 0.0 || p.crop.h <= 0.0 {
            return;
        }
        let fx = effects(p);
        let dst = rect(&p.dst);
        let saved = canvas.save();
        if let Some(deg) = p.rotation {
            canvas.rotate(deg, Some(dst.center()));
        }
        let blend = p.blend.as_deref().and_then(blend_mode);
        if let Some(lp) = layer_paint(p.opacity, if own_blur { fx.layer_blur } else { None }, blend) {
            canvas.save_layer(&SaveLayerRec::default().paint(&lp));
        }
        decorate(canvas, dst, &p.corner_radius, &p.border, &p.shadow);

        canvas.save();
        if let Some(c) = &p.clip {
            let r = Rect::from_xywh(c.x, c.y, c.w, c.h);
            canvas.clip_rrect(RRect::new_rect_xy(r, c.rx, c.ry), ClipOp::Intersect, true);
        }
        if p.corner_radius.rx > 0.0 || p.corner_radius.ry > 0.0 {
            canvas.clip_rrect(rrect(dst, &p.corner_radius, 0.0), ClipOp::Intersect, true);
        } else {
            canvas.clip_rect(dst, ClipOp::Intersect, true);
        }
        let fade = p.fade.as_ref().filter(|f| f.left > 0.0 || f.right > 0.0 || f.top > 0.0 || f.bottom > 0.0);
        if fade.is_some() {
            canvas.save_layer(&SaveLayerRec::default());
        }
        let mut paint = Paint::default();
        paint.set_anti_alias(true);
        if let Some(m) = &fx.grade {
            paint.set_color_filter(color_filters::matrix_row_major(m, None));
        }
        let (sx, sy) = (p.dst.w / p.crop.w, p.dst.h / p.crop.h);
        let (mut crop, mut to) = (rect(&p.crop), dst);
        if let Some((bx, by)) = fx.content_blur {
            // The blur reads the picture beyond the box (the element is larger than what the box shows), so the
            // box's edge stays crisp and is not darkened: draw three sigmas more of the source where it has them.
            let (iw, ih) = (img.width() as f32, img.height() as f32);
            let grow = |lo: f32, hi: f32, max: f32, m: f32| (lo - (lo - m).max(0.0), (hi + m).min(max) - hi);
            let (l, r) = grow(crop.left, crop.right, iw, 3.0 * bx / sx);
            let (t, b) = grow(crop.top, crop.bottom, ih, 3.0 * by / sy);
            crop = Rect::from_ltrb(crop.left - l, crop.top - t, crop.right + r, crop.bottom + b);
            to = Rect::from_ltrb(to.left - l * sx, to.top - t * sy, to.right + r * sx, to.bottom + b * sy);
            paint.set_image_filter(image_filters::blur((bx, by), TileMode::Clamp, None, None));
        }
        // A picture drawn at its own size lands on whole pixels, as the browser snaps a layer that is only moved:
        // a region 1917.4 px wide holding a 1920 px recording shows it pixel for pixel, not a quarter-pixel soft.
        // The same goes for a picture at exactly half size (a 4K recording in that region): the browser draws its
        // half-size mip level unscaled, on whole pixels.
        if p.rotation.is_none() && fx.content_blur.is_none() && unscaled(sx * self.k) && unscaled(sy * self.k) {
            let snap = |at: f32, from: f32, s: f32| {
                let origin = (at - from * s) * self.k;
                (origin.round() - origin) / self.k
            };
            to = to.with_offset((snap(to.left, crop.left, sx), snap(to.top, crop.top, sy)));
        }
        let sampling = if sx * self.k < MIP_BELOW {
            SamplingOptions::new(FilterMode::Linear, MipmapMode::Nearest)
        } else {
            SamplingOptions::new(FilterMode::Linear, MipmapMode::None)
        };
        // Fast: at the crop's edge the filter reads the picture's own neighbouring pixels, as a clipped larger
        // element does in the browser
        // a look or teeth whitening: the picture is drawn through their shaders (effects.rs), the grade with them
        if let Some(shader) = self.fx.shader(p, img, &crop, &to, sampling, fx.grade.as_ref()) {
            paint.set_color_filter(None);
            paint.set_shader(shader);
            canvas.draw_rect(to, &paint);
        } else {
            canvas.draw_image_rect_with_sampling_options(
                img,
                Some((&crop, SrcRectConstraint::Fast)),
                to,
                sampling,
                &paint,
            );
        }
        if let Some(f) = fade {
            fade_edges(canvas, dst, f);
        }
        canvas.restore_to_count(saved);
    }

    fn caption(&mut self, canvas: &Canvas, c: &Caption) -> Result<()> {
        // split borrows: the badge loader reads stills while the fonts are borrowed
        let mut badges: HashMap<String, Option<Image>> = HashMap::new();
        for t in &c.tokens {
            if let Some(b) = &t.badge {
                let img = self.still(b);
                badges.insert(b.clone(), img);
            }
        }
        let laid = text::layout(c, &mut self.fonts, &mut |b| badges.get(b).cloned().flatten())?;
        text::draw(canvas, c, &laid);
        Ok(())
    }
}

/// Fades what is drawn in the layer below out toward the box's edges: each faded side a ramp from clear at the edge
/// to opaque a fraction of the box in.
pub(crate) fn fade_edges(canvas: &Canvas, r: Rect, f: &EdgeFade) {
    let sides = [
        (f.left, Point::new(r.left, 0.0), Point::new(r.left + f.left * r.width(), 0.0)),
        (f.right, Point::new(r.right, 0.0), Point::new(r.right - f.right * r.width(), 0.0)),
        (f.top, Point::new(0.0, r.top), Point::new(0.0, r.top + f.top * r.height())),
        (f.bottom, Point::new(0.0, r.bottom), Point::new(0.0, r.bottom - f.bottom * r.height())),
    ];
    for (amount, edge, inner) in sides {
        if amount <= 0.0 {
            continue;
        }
        let mut m = Paint::default();
        m.set_blend_mode(BlendMode::DstIn);
        #[allow(deprecated)]
        m.set_shader(skia_safe::gradient_shader::linear(
            (edge, inner),
            &[Color::TRANSPARENT, Color::BLACK][..],
            None,
            TileMode::Clamp,
            None,
            None,
        ));
        // everywhere: past the ramp the shader is opaque, and DstIn leaves alone what it does not cover
        canvas.draw_rect(Rect::from_ltrb(-1e5, -1e5, 1e5, 1e5), &m);
    }
}

/// A scale that leaves the picture at its own size, or at exactly a half, a quarter or an eighth of it (to within
/// a hundredth of a pixel across a 4K frame): the sizes of its mip levels, which the browser also draws unscaled.
/// STUDIO_RENDER_NO_SNAP turns the snapping off, to measure what it does.
pub(crate) fn unscaled(s: f32) -> bool {
    [1.0, 0.5, 0.25, 0.125].iter().any(|level| (s / level - 1.0).abs() < 3e-6)
        && std::env::var_os("STUDIO_RENDER_NO_SNAP").is_none()
}

fn fill(canvas: &Canvas, f: &Fill) {
    if f.opacity <= 0.0 {
        return;
    }
    let dst = rect(&f.dst);
    let saved = canvas.save();
    if let Some(deg) = f.rotation {
        canvas.rotate(deg, Some(dst.center()));
    }
    if let Some(lp) = layer_paint(f.opacity, None, None) {
        canvas.save_layer(&SaveLayerRec::default().paint(&lp));
    }
    decorate(canvas, dst, &f.corner_radius, &f.border, &f.shadow);
    let mut p = Paint::new(color::parse(&f.color), None);
    p.set_anti_alias(true);
    canvas.draw_rrect(rrect(dst, &f.corner_radius, 0.0), &p);
    canvas.restore_to_count(saved);
}

#[cfg(test)]
mod tests {
    use super::*;
    use skia_safe::{surfaces, Color, ColorType, ImageInfo};

    fn solid(w: i32, h: i32, draw: impl Fn(&Canvas)) -> Image {
        let mut s = surfaces::raster_n32_premul((w, h)).unwrap();
        draw(s.canvas());
        s.image_snapshot()
    }

    /// A whip during a push with depth: the clean plate and the person cut out over it carry one smear. The
    /// person is smeared with the plate, not drawn sharp on top of it.
    #[test]
    fn a_smear_takes_in_the_cut_out_over_the_picture() {
        let (w, h) = (64, 16);
        let smear = r#"{"type":"smear","group":"video:smear","kind":"linear","samples":9,"dx":-24,"dy":0}"#;
        let picture = r#""z":0,"layer":"video","component":"video","entry":0,"srcTimeMs":0,"srcFrame":0,
            "alpha":false,"crop":{"x":0,"y":0,"w":64,"h":16},"dst":{"x":0,"y":0,"w":64,"h":16},
            "cornerRadius":{"rx":0,"ry":0},"opacity":1"#;
        let list = format!(
            r#"{{"frame":0,"tMs":0,"ops":[{{{picture},"src":"plate.png","effects":[{smear}]}},
            {{"kind":"occluder",{picture},"src":"take.mp4","effects":[{smear}],
              "matte":{{"name":"person","src":"take.person.mp4","srcTimeMs":0,"crop":{{"x":0,"y":0,"w":64,"h":16}}}}}}]}}"#
        );
        let f: Frame = serde_json::from_str(&list).unwrap();
        let header: Header =
            serde_json::from_str(r##"{"width":64,"height":16,"fps":30,"background":"#000000"}"##).unwrap();
        // the plate black, the person white, the matte the left half
        let plate = solid(w, h, |c| {
            c.clear(Color::BLACK);
        });
        let person = solid(w, h, |c| {
            c.clear(Color::WHITE);
        });
        let matte = solid(w, h, |c| {
            c.clear(Color::BLACK);
            c.draw_rect(Rect::from_wh(32.0, 16.0), &Paint::new(skia_safe::Color4f::new(1.0, 1.0, 1.0, 1.0), None));
        });
        let dir = std::env::temp_dir();
        let mut r = Renderer::new(Backend::Cpu, dir.to_str().unwrap(), dir.to_str().unwrap(), 1.0);
        r.mattes = vec![None, Some(matte)];
        let mut s = surfaces::raster_n32_premul((w, h)).unwrap();
        r.compose(s.canvas(), &header, &f, &[Some(plate), Some(person)]).unwrap();
        let info = ImageInfo::new((w, h), ColorType::RGBA8888, skia_safe::AlphaType::Premul, None);
        let mut px = vec![0u8; (4 * w * h) as usize];
        assert!(s.read_pixels(&info, &mut px, (4 * w) as usize, (0, 0)));
        let at = |x: i32| px[(4 * (8 * w + x)) as usize] as i32;
        // well inside the person: white; well past them: black
        assert!(at(4) > 240, "inside {}", at(4));
        assert!(at(60) < 15, "outside {}", at(60));
        // the person's edge is smeared across the shutter's 24 px, both sides of it
        for x in [26, 29, 35, 38] {
            assert!(at(x) > 25 && at(x) < 230, "the edge at x={x} is {}: sharp", at(x));
        }
    }
    /// A cut-out whose box edges fall between pixels (a `<Hole cutout>` from 30% across): where its matte is empty
    /// nothing of the picture shows, the box's anti-aliased edge pixels included. The matte used to be applied
    /// through an anti-aliased clip to the box, so an edge pixel the picture covered a little kept most of that
    /// little: a faint line of the room along every edge inside the frame.
    #[test]
    fn a_cut_out_with_an_empty_matte_leaves_no_edge_line() {
        let (w, h) = (64, 32);
        let list = r#"{"frame":0,"tMs":0,"ops":[{"kind":"occluder","z":0,"layer":"pip-region","component":"pip",
            "entry":0,"srcTimeMs":0,"srcFrame":0,"alpha":false,"src":"take.mp4","crop":{"x":0,"y":0,"w":64,"h":32},
            "dst":{"x":10.93,"y":4.3,"w":40.4,"h":20.4},"cornerRadius":{"rx":0,"ry":0},"opacity":1,
            "matte":{"name":"person","src":"take.person.mp4","srcTimeMs":0,"crop":{"x":0,"y":0,"w":64,"h":32}}}]}"#;
        let f: Frame = serde_json::from_str(list).unwrap();
        let header: Header =
            serde_json::from_str(r##"{"width":64,"height":32,"fps":30,"background":"#000000"}"##).unwrap();
        let room = solid(w, h, |c| {
            c.clear(Color::WHITE);
        });
        let matte = solid(w, h, |c| {
            c.clear(Color::BLACK);
        });
        let dir = std::env::temp_dir();
        let mut r = Renderer::new(Backend::Cpu, dir.to_str().unwrap(), dir.to_str().unwrap(), 1.0);
        r.mattes = vec![Some(matte)];
        let mut s = surfaces::raster_n32_premul((w, h)).unwrap();
        s.canvas().clear(Color::BLACK);
        r.compose(s.canvas(), &header, &f, &[Some(room)]).unwrap();
        let info = ImageInfo::new((w, h), ColorType::Gray8, skia_safe::AlphaType::Opaque, None);
        let mut px = vec![0u8; (w * h) as usize];
        assert!(s.read_pixels(&info, &mut px, w as usize, (0, 0)));
        let lit: Vec<(i32, i32, u8)> = (0..h)
            .flat_map(|y| (0..w).map(move |x| (x, y)))
            .map(|(x, y)| (x, y, px[(y * w + x) as usize]))
            .filter(|&(_, _, v)| v > 0)
            .collect();
        assert!(lit.is_empty(), "lit pixels (x, y, grey): {:?}", &lit[..lit.len().min(12)]);
    }
    /// A camera punch's plane: the ops of one zoom-blur group are drawn as one layer and blurred about the eyes.
    /// The room (bars) streaks far from the centre and stays sharp at it; with no zoomBlur the same list is sharp.
    #[test]
    fn a_zoom_blur_streaks_the_plane_away_from_its_centre() {
        let (w, h) = (200, 100);
        let bars = solid(w, h, |c| {
            c.clear(Color::BLACK);
            for x in (0..200).step_by(20) {
                c.draw_rect(
                    Rect::from_xywh(x as f32, 0.0, 10.0, 100.0),
                    &Paint::new(skia_safe::Color4f::new(1.0, 1.0, 1.0, 1.0), None),
                );
            }
        });
        let header: Header =
            serde_json::from_str(r##"{"width":200,"height":100,"fps":30,"background":"#000000"}"##).unwrap();
        let row = |effects: &str| {
            let list = format!(
                r#"{{"frame":0,"tMs":0,"ops":[{{"z":0,"layer":"video","component":"video","entry":0,"srcTimeMs":0,
                "srcFrame":0,"alpha":false,"src":"room.png","crop":{{"x":0,"y":0,"w":200,"h":100}},
                "dst":{{"x":0,"y":0,"w":200,"h":100}},"cornerRadius":{{"rx":0,"ry":0}},"opacity":1,"effects":[{effects}]}}]}}"#
            );
            let f: Frame = serde_json::from_str(&list).unwrap();
            let dir = std::env::temp_dir();
            let mut r = Renderer::new(Backend::Cpu, dir.to_str().unwrap(), dir.to_str().unwrap(), 1.0);
            let mut s = surfaces::raster_n32_premul((w, h)).unwrap();
            r.compose(s.canvas(), &header, &f, &[Some(bars.clone())]).unwrap();
            let info = ImageInfo::new((w, h), ColorType::Gray8, skia_safe::AlphaType::Opaque, None);
            let mut px = vec![0u8; (w * h) as usize];
            assert!(s.read_pixels(&info, &mut px, w as usize, (0, 0)));
            // the step across a bar's left edge at x on the centre row: 255 when sharp
            move |x: usize| (px[50 * w as usize + x + 1] as i32 - px[50 * w as usize + x - 2] as i32).abs()
        };
        let sharp = row("");
        assert_eq!((sharp(20), sharp(100)), (255, 255));
        let blurred = row(r#"{"type":"zoomBlur","group":"video:zoom:room","cx":100,"cy":50,"amount":0.12,"clear":20}"#);
        assert!(blurred(20) < 140, "far from the centre: {}", blurred(20));
        assert!(blurred(100) > 240, "at the centre: {}", blurred(100));
    }
}

#[cfg(test)]
mod fade_tests {
    use super::*;

    #[test]
    fn a_faded_edge_goes_clear_at_the_edge_and_stays_solid_inside() {
        let mut surface = skia_safe::surfaces::raster_n32_premul((40, 10)).unwrap();
        let canvas = surface.canvas();
        canvas.save_layer(&SaveLayerRec::default());
        canvas.draw_rect(
            Rect::from_xywh(0.0, 0.0, 40.0, 10.0),
            &Paint::new(skia_safe::Color4f::new(1.0, 0.0, 0.0, 1.0), None),
        );
        fade_edges(canvas, Rect::from_xywh(0.0, 0.0, 40.0, 10.0), &EdgeFade { right: 0.25, ..Default::default() });
        canvas.restore();
        let img = surface.image_snapshot();
        let alpha = |x: i32| {
            let mut px = [0u8; 4];
            let info = skia_safe::ImageInfo::new_n32_premul((1, 1), None);
            assert!(img.read_pixels(&info, &mut px, 4, (x, 5), skia_safe::image::CachingHint::Allow));
            px[3]
        };
        assert_eq!(alpha(5), 255);
        assert_eq!(alpha(29), 255);
        assert!(alpha(35) > 40 && alpha(35) < 215);
        assert!(alpha(39) < 30);
    }
}
