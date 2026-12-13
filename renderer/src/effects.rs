//! A picture's colour effects as shaders (docs/effects.md): the look (exposure, white balance, contrast,
//! saturation, lift/gamma/gain, a .cube LUT) and teeth whitening inside the mouth. Both run where the picture is
//! drawn, on its source pixels, so nothing is baked into a file and a new setting shows at the next frame.
//!
//! draw.rs asks `shader()` for a picture op. With neither effect on the op the answer is None and the picture is
//! drawn as it always was (the measured grade as a colour matrix on the paint), so lists without them render the
//! same pixels. With either, the picture is drawn as one shader chain, in the source's own coordinates:
//!
//! ```text
//! image ─▶ grade (the same matrix) ─▶ look (look.sksl) ─▶ teeth (teeth.sksl) ─▶ local matrix crop → dst
//! ```
//!
//! The teeth pass comes last, as `prep lut` before `prep whiten` did: a warm look would yellow the teeth again.
use crate::drawlist::{Effect, Look, Picture, Teeth};
use skia_safe::{
    color_filters, images, runtime_effect::ChildPtr, AlphaType, ColorType, Data, FilterMode, Image, ImageInfo, Matrix,
    MipmapMode, Rect, RuntimeEffect, SamplingOptions, Shader, TileMode,
};
use std::cell::RefCell;
use std::collections::HashMap;

const LOOK_SKSL: &str = include_str!("shaders/look.sksl");
const TEETH_SKSL: &str = include_str!("shaders/teeth.sksl");
/// Points in the mouth outline: src/compositor/mouth.ts makes 32 (8 control points × 4).
const MOUTH_POINTS: usize = 32;

pub struct Effects {
    public: String,
    look: RuntimeEffect,
    teeth: RuntimeEffect,
    /// .cube files by src: the LUT image and its size, or None when it could not be read (said once)
    luts: RefCell<HashMap<String, Option<(Image, usize)>>>,
}

/// Uniform values written by name at the offsets the compiled effect gives.
struct Uniforms<'a> {
    effect: &'a RuntimeEffect,
    bytes: Vec<u8>,
}
impl<'a> Uniforms<'a> {
    fn new(effect: &'a RuntimeEffect) -> Self {
        Uniforms { effect, bytes: vec![0; effect.uniform_size()] }
    }
    fn set(&mut self, name: &str, v: &[f32]) -> &mut Self {
        let u = self.effect.uniforms().iter().find(|u| u.name() == name).unwrap_or_else(|| panic!("no uniform {name}"));
        let at = u.offset();
        assert!(v.len() * 4 <= u.size_in_bytes(), "uniform {name}: {} values is too many", v.len());
        for (i, f) in v.iter().enumerate() {
            self.bytes[at + 4 * i..at + 4 * i + 4].copy_from_slice(&f.to_ne_bytes());
        }
        self
    }
    fn data(&self) -> Data {
        Data::new_copy(&self.bytes)
    }
}

impl Effects {
    pub fn new(public: &str) -> Effects {
        let compile = |name: &str, src: &str| {
            RuntimeEffect::make_for_shader(src, None).unwrap_or_else(|e| panic!("{name}.sksl does not compile: {e}"))
        };
        Effects {
            public: public.into(),
            look: compile("look", LOOK_SKSL),
            teeth: compile("teeth", TEETH_SKSL),
            luts: RefCell::new(HashMap::new()),
        }
    }

    /// The shader that draws the op's picture with its effects, mapped so that `crop` of `img` lands on `to`; or
    /// None when the op has no look and no teeth (draw.rs then draws it the usual way). `grade`: the op's measured
    /// grade as draw.rs builds it, applied first.
    pub fn shader(
        &self,
        p: &Picture,
        img: &Image,
        crop: &Rect,
        to: &Rect,
        sampling: SamplingOptions,
        grade: Option<&[f32; 20]>,
    ) -> Option<Shader> {
        let look = p.effects.iter().find_map(|e| if let Effect::Look(l) = e { Some(l) } else { None });
        let teeth = p.effects.iter().find_map(|e| match e {
            Effect::Teeth(t) if t.strength > 0.0 && t.mouth.len() >= 6 => Some(t),
            _ => None,
        });
        if look.is_none() && teeth.is_none() {
            return None;
        }
        let mut s = img.to_shader(Some((TileMode::Clamp, TileMode::Clamp)), sampling, None)?;
        if let Some(m) = grade {
            s = s.with_color_filter(color_filters::matrix_row_major(m, None));
        }
        if let Some(l) = look {
            s = self.look_shader(l, s, crop)?;
        }
        if let Some(t) = teeth {
            s = self.teeth_shader(t, s)?;
        }
        // source pixels → layout px: crop's corner to `to`'s, scaled
        let mut m = Matrix::translate((to.left, to.top));
        m.pre_scale((to.width() / crop.width(), to.height() / crop.height()), None);
        m.pre_translate((-crop.left, -crop.top));
        Some(s.with_local_matrix(&m))
    }

    fn look_shader(&self, l: &Look, src: Shader, crop: &Rect) -> Option<Shader> {
        // exposure in stops, then white balance: temperature warms (red up, blue down), tint goes magenta (green
        // down), each about ±30% at ±1, kept at the same luminance
        let exp = 2f32.powf(l.exposure.unwrap_or(0.0));
        let (temp, tint) = (l.temperature.unwrap_or(0.0), l.tint.unwrap_or(0.0));
        let mut wb = [(0.3 * temp).exp(), (-0.3 * tint).exp(), (-0.3 * temp).exp()];
        let luma = 0.2126 * wb[0] + 0.7152 * wb[1] + 0.0722 * wb[2];
        wb.iter_mut().for_each(|g| *g *= exp / luma);
        let gamma = l.gamma.unwrap_or([1.0; 3]);
        let lut = l.lut.as_deref().and_then(|src| self.lut(src));
        let mix = if lut.is_some() { l.lut_mix.unwrap_or(1.0) } else { 0.0 };
        let mut u = Uniforms::new(&self.look);
        u.set("wb", &wb)
            .set("contrast", &[l.contrast.unwrap_or(1.0)])
            .set("pivot", &[l.pivot.unwrap_or(0.435)])
            .set("saturation", &[l.saturation.unwrap_or(1.0)])
            .set("lift", &l.lift.unwrap_or([0.0; 3]))
            .set("gammaInv", &gamma.map(|g| 1.0 / g.max(0.01)))
            .set("gain", &l.gain.unwrap_or([1.0; 3]))
            .set("lutN", &[lut.as_ref().map(|(_, n)| *n as f32).unwrap_or(1.0)])
            .set("lutMix", &[mix])
            .set("vignette", &[l.vignette.unwrap_or(0.0).clamp(0.0, 1.0)])
            .set("area", &[crop.left, crop.top, crop.width().max(1.0), crop.height().max(1.0)]);
        let lut_shader = match &lut {
            Some((img, _)) => img.to_shader(
                Some((TileMode::Clamp, TileMode::Clamp)),
                SamplingOptions::new(FilterMode::Linear, MipmapMode::None),
                None,
            )?,
            None => skia_safe::shaders::color(skia_safe::Color::BLACK),
        };
        self.look.make_shader(u.data(), &[ChildPtr::from(src), ChildPtr::from(lut_shader)], None)
    }

    fn teeth_shader(&self, t: &Teeth, src: Shader) -> Option<Shader> {
        let mut pts: Vec<f32> = t.mouth.chunks_exact(2).flatten().copied().collect();
        if pts.len() / 2 != MOUTH_POINTS {
            pts = resample(&pts, MOUTH_POINTS);
        }
        let (mut l, mut tp, mut r, mut b) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
        for q in pts.chunks_exact(2) {
            (l, tp, r, b) = (l.min(q[0]), tp.min(q[1]), r.max(q[0]), b.max(q[1]));
        }
        let f = t.feather.max(0.01);
        let mut u = Uniforms::new(&self.teeth);
        u.set("pts", &pts)
            .set("bbox", &[l - f, tp - f, r + f, b + f])
            .set("strength", &[t.strength.clamp(0.0, 1.0)])
            .set("lift", &[t.lift])
            .set("cavity", &[t.cavity])
            .set("feather", &[f])
            .set("neutral", &[t.neutral.clamp(0.0, 1.0)]);
        self.teeth.make_shader(u.data(), &[ChildPtr::from(src)], None)
    }

    fn lut(&self, src: &str) -> Option<(Image, usize)> {
        if let Some(l) = self.luts.borrow().get(src) {
            return l.clone();
        }
        let path = std::path::Path::new(&self.public).join(src);
        let made = std::fs::read_to_string(&path)
            .map_err(|e| e.to_string())
            .and_then(|text| parse_cube(&text))
            .and_then(|(n, rgb)| lut_image(n, &rgb).map(|i| (i, n)).ok_or_else(|| "no image".into()));
        let out = match made {
            Ok(l) => Some(l),
            Err(e) => {
                eprintln!("⚠ {}: not a 3D .cube LUT ({e}); the look is drawn without it", path.display());
                None
            }
        };
        self.luts.borrow_mut().insert(src.into(), out.clone());
        out
    }
}

/// A .cube file (Adobe/Resolve 3D LUT): its size N and N³ RGB triples, red fastest. DOMAIN_MIN/MAX other than
/// 0..1 are scaled to it; a 1D LUT is refused.
pub fn parse_cube(text: &str) -> Result<(usize, Vec<f32>), String> {
    let mut n = 0usize;
    let (mut lo, mut hi) = ([0f32; 3], [1f32; 3]);
    let mut rgb = Vec::new();
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut words = line.split_whitespace();
        let first = words.next().unwrap_or("");
        let nums = |w: std::str::SplitWhitespace| -> Result<[f32; 3], String> {
            let v: Vec<f32> = w.map(|x| x.parse::<f32>().map_err(|e| e.to_string())).collect::<Result<_, _>>()?;
            v.try_into().map_err(|_| format!("\"{line}\": want three numbers"))
        };
        match first {
            "LUT_3D_SIZE" => n = words.next().and_then(|x| x.parse().ok()).ok_or("bad LUT_3D_SIZE")?,
            "LUT_1D_SIZE" => return Err("a 1D LUT".into()),
            "DOMAIN_MIN" => lo = nums(words)?,
            "DOMAIN_MAX" => hi = nums(words)?,
            "TITLE" | "LUT_3D_INPUT_RANGE" | "LUT_1D_INPUT_RANGE" => {}
            _ if first.parse::<f32>().is_ok() => {
                let v = nums(line.split_whitespace())?;
                rgb.extend((0..3).map(|c| (v[c] - lo[c]) / (hi[c] - lo[c]).max(1e-6)));
            }
            _ => {} // other keywords some writers add
        }
    }
    if !(2..=256).contains(&n) {
        return Err(format!("LUT_3D_SIZE {n}"));
    }
    if rgb.len() != n * n * n * 3 {
        return Err(format!("{} entries for a size of {n} (want {})", rgb.len() / 3, n * n * n));
    }
    Ok((n, rgb))
}

/// The LUT as an N*N × N float image: entry (r, g, b) at x = b × N + r, y = g.
fn lut_image(n: usize, rgb: &[f32]) -> Option<Image> {
    let (w, h) = (n * n, n);
    let mut px = vec![0f32; w * h * 4];
    for b in 0..n {
        for g in 0..n {
            for r in 0..n {
                let src = 3 * (r + g * n + b * n * n);
                let dst = 4 * ((b * n + r) + g * w);
                px[dst..dst + 3].copy_from_slice(&rgb[src..src + 3]);
                px[dst + 3] = 1.0;
            }
        }
    }
    let bytes: Vec<u8> = px.iter().flat_map(|f| f.to_ne_bytes()).collect();
    let info = ImageInfo::new((w as i32, h as i32), ColorType::RGBAF32, AlphaType::Premul, None);
    images::raster_from_data(&info, Data::new_copy(&bytes), w * 16)
}

/// A closed outline (x, y pairs) resampled to `k` points evenly along its length.
fn resample(pts: &[f32], k: usize) -> Vec<f32> {
    let p: Vec<(f32, f32)> = pts.chunks_exact(2).map(|c| (c[0], c[1])).collect();
    let n = p.len();
    let seg: Vec<f32> = (0..n)
        .map(|i| {
            let (a, b) = (p[i], p[(i + 1) % n]);
            ((b.0 - a.0).powi(2) + (b.1 - a.1).powi(2)).sqrt()
        })
        .collect();
    let total: f32 = seg.iter().sum();
    let mut out = Vec::with_capacity(2 * k);
    let (mut i, mut acc) = (0, 0.0);
    for j in 0..k {
        let want = total * j as f32 / k as f32;
        while i < n - 1 && acc + seg[i] < want {
            acc += seg[i];
            i += 1;
        }
        let t = if seg[i] > 0.0 { (want - acc) / seg[i] } else { 0.0 };
        let (a, b) = (p[i], p[(i + 1) % n]);
        out.extend([a.0 + (b.0 - a.0) * t, a.1 + (b.1 - a.1) * t]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cube_identity_parses_red_fastest() {
        let mut text = String::from("TITLE \"id\"\n# c\nLUT_3D_SIZE 2\n");
        for b in 0..2 {
            for g in 0..2 {
                for r in 0..2 {
                    text += &format!("{r} {g} {b}\n");
                }
            }
        }
        let (n, rgb) = parse_cube(&text).unwrap();
        assert_eq!(n, 2);
        assert_eq!(&rgb[3..6], &[1.0, 0.0, 0.0]);
        assert_eq!(&rgb[21..24], &[1.0, 1.0, 1.0]);
        assert!(parse_cube("LUT_1D_SIZE 4\n").is_err());
        assert!(parse_cube("LUT_3D_SIZE 2\n0 0 0\n").is_err());
    }

    #[test]
    fn resample_keeps_a_square_closed() {
        let sq = [0.0, 0.0, 4.0, 0.0, 4.0, 4.0, 0.0, 4.0];
        let r = resample(&sq, 8);
        assert_eq!(r.len(), 16);
        assert_eq!(&r[0..4], &[0.0, 0.0, 2.0, 0.0]);
        assert_eq!(&r[12..16], &[0.0, 4.0, 0.0, 2.0]);
    }

    #[test]
    fn shaders_compile() {
        let fx = Effects::new(".");
        assert!(fx.look.uniform_size() > 0 && fx.teeth.uniform_size() > 0);
    }
}
