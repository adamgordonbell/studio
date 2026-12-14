//! A whip's or zoom's sub-frame motion blur (src/compositor/types.ts SmearEffect, docs/transitions.md § Whip and
//! zoom). The run of ops that carry one smear group is drawn as one layer stack and smeared. The run is whatever
//! draws the layer: its pictures, and the cut-outs over them (an occluder: the person over a push with depth's clean
//! plate), so nothing in it stays sharp while the rest smears. A whip (linear) draws the run `samples` times, each
//! copy moved as the picture was at one instant across the shutter, and averages the copies; a zoom (radial) draws
//! it once and runs the zoom blur shader over it (zoomblur.rs, the camera punch's own), which averages the layer as
//! if scaled by 1 → 1 + amount about the face, with a slight twist:
//!
//! ```text
//! save_layer(normalise + lift)              unpremultiply: the average of the copies that cover a pixel; then the flash
//!   linear:
//!   save_layer(F16, blur along the line)    half the copies' spacing, so they join into one streak
//!     for each instant i of N:
//!       save_layer(Plus, alpha 1/N)         each copy adds a 1/N share, in half floats (no 8-bit rounding per copy)
//!         concat(the instant's transform)   a shift along (dx, dy)
//!         the group's ops                   draw.rs, as they would be drawn unsmeared
//!   radial:
//!   save_layer(F16, zoom blur + soften)     the shader about (cx, cy), then a slight Gaussian
//!     the group's ops
//! ```
//!
//! Near the frame's edge a shifted copy leaves part of the frame uncovered. The average there is taken over the
//! copies that do cover it (the colour is divided by the coverage), which repeats the edge's own pixels outward as a
//! clamp would; a pixel more than three quarters uncovered fades out. A run of cut-outs alone (an occluder over
//! type behind the person, away from the picture it cuts) is not divided: its soft edge is its own. Everything here is canvas calls, so it records
//! (the CPU backend's threads) and runs on the GPU alike.
use crate::drawlist::{Effect, Picture};
use crate::zoomblur::ZoomBlurrer;
use skia_safe::{
    canvas::{SaveLayerFlags, SaveLayerRec},
    image_filters, BlendMode, Canvas, Data, Matrix, Paint, RuntimeEffect, TileMode,
};

/// A smear as the op states it.
#[derive(Debug, Clone, PartialEq)]
pub struct Smear {
    pub group: String,
    pub radial: bool,
    pub samples: u32,
    pub dx: f32,
    pub dy: f32,
    pub cx: f32,
    pub cy: f32,
    pub amount: f32,
    pub lift: f32,
}

/// The op's smear, if it has one.
pub fn of(p: &Picture) -> Option<Smear> {
    p.effects.iter().find_map(|e| match e {
        Effect::Smear { group, kind, samples, dx, dy, cx, cy, amount, lift } => Some(Smear {
            group: group.clone(),
            radial: kind == "radial",
            samples: (*samples).max(1),
            dx: dx.unwrap_or(0.0),
            dy: dy.unwrap_or(0.0),
            cx: cx.unwrap_or(0.0),
            cy: cy.unwrap_or(0.0),
            amount: amount.unwrap_or(0.0),
            lift: lift.unwrap_or(0.0).clamp(0.0, 1.0),
        }),
        _ => None,
    })
}

/// Degrees of twist across the shutter per unit of radial smear: ±0.35° at the default zoom, so an edge through the
/// centre (which scaling leaves sharp) smears.
const RADIAL_TWIST_DEG: f32 = 3.5;

/// A linear smear's copy i of n: its shift, in layout px.
pub fn instant(s: &Smear, i: u32) -> Matrix {
    let n = s.samples.max(1);
    if n == 1 {
        return Matrix::new_identity();
    }
    let t = i as f32 / (n - 1) as f32;
    Matrix::translate(((t - 0.5) * s.dx, (t - 0.5) * s.dy))
}

/// The colour filter run on the average: divide by coverage (alpha up to 4× its value, at most 1) when `normalise`
/// is on, then lift toward white. On a layer restore this filter sees premultiplied colour and returns it
/// premultiplied (the test below holds it to that), so the division by alpha is done here.
const NORMALISE_SKSL: &str = "
uniform half lift;
uniform half normalise;
half4 main(half4 c) {
    // c is premultiplied: dividing by its coverage is the normalisation
    half3 rgb = c.a > 0.0 ? c.rgb / c.a : half3(0.0);
    rgb = rgb + lift * (1.0 - rgb);
    half a = normalise > 0.5 ? saturate(c.a * 4.0) : c.a;
    return half4(rgb * a, a);
}";

/// The filter's uniforms, as SkSL lays them out: two floats.
fn uniforms(lift: f32, normalise: bool) -> Data {
    let mut b = Vec::with_capacity(8);
    b.extend_from_slice(&lift.to_ne_bytes());
    b.extend_from_slice(&(if normalise { 1.0f32 } else { 0.0 }).to_ne_bytes());
    Data::new_copy(&b)
}

pub struct Smearer {
    normalise: RuntimeEffect,
    /// the zoom blur, a zoom's and a camera punch's (zoomblur.rs)
    pub zoom: ZoomBlurrer,
}

impl Default for Smearer {
    fn default() -> Self {
        Self::new()
    }
}

impl Smearer {
    pub fn new() -> Smearer {
        Smearer {
            normalise: RuntimeEffect::make_for_color_filter(NORMALISE_SKSL, None)
                .unwrap_or_else(|e| panic!("the smear's colour filter does not compile: {e}")),
            zoom: ZoomBlurrer::new(),
        }
    }

    /// Draw the group smeared by `s`: `ops` draws its ops, unsmeared, once per copy. `normalise`: divide the average
    /// by its coverage (the group has a picture under it all, whose edge a shifted copy pulls off the frame).
    pub fn draw(&self, canvas: &Canvas, s: &Smear, normalise: bool, ops: impl Fn(&Canvas)) {
        let saved = canvas.save();
        let mut outer = Paint::default();
        if let Some(cf) = self.normalise.make_color_filter(uniforms(s.lift, normalise), None) {
            outer.set_color_filter(cf);
        }
        canvas.save_layer(&SaveLayerRec::default().paint(&outer));

        let n = s.samples.max(1);
        let mut inner = Paint::default();
        if !s.radial && n > 1 {
            // join the copies: a Gaussian along the line of half their spacing
            let len = (s.dx * s.dx + s.dy * s.dy).sqrt();
            let sigma = 0.5 * len / (n - 1) as f32;
            if sigma > 0.3 {
                let (ux, uy) = (s.dx.abs() / len, s.dy.abs() / len);
                inner.set_image_filter(image_filters::blur((sigma * ux, sigma * uy), TileMode::Decal, None, None));
            }
        }
        if s.radial {
            // the zoom blur, once over the group's layer; then a slight blur scaled with the zoom, as when this was
            // drawn as copies: a radial smear has no length at its centre, where an edge through it stays sharp
            let zoom = if n > 1 {
                let twist = (s.amount * RADIAL_TWIST_DEG).to_radians();
                self.zoom.filter(canvas, s.cx, s.cy, s.amount, twist, 0.0)
            } else {
                None
            };
            if zoom.is_some() {
                let sigma = (10.0 * s.amount.abs()).clamp(0.5, 3.0);
                inner.set_image_filter(image_filters::blur((sigma, sigma), TileMode::Decal, zoom, None));
            }
            canvas.save_layer(&SaveLayerRec::default().paint(&inner).flags(SaveLayerFlags::F16_COLOR_TYPE));
            ops(canvas);
            canvas.restore_to_count(saved);
            return;
        }
        canvas.save_layer(&SaveLayerRec::default().paint(&inner).flags(SaveLayerFlags::F16_COLOR_TYPE));
        accumulate(canvas, n, |canvas, i| {
            canvas.concat(&instant(s, i));
            ops(canvas);
        });
        canvas.restore_to_count(saved);
    }
}

/// Add `n` copies, each a 1/n share, into the canvas's current (half-float) layer: in about √n groups of about √n
/// copies, each copy a share of its group and each group a share of the whole, so no share is smaller than about
/// 1/√n. Drawing the video pictures as 1/48 shares, the CPU backend lost dark values (a pixel of 11/255 came out
/// 0, or grey before the copies' layers were half-float) where Metal kept them; in shares of 1/7 both agree to a
/// level or two. A plain paint does not show the loss, so the test below only holds the average to its value.
fn accumulate(canvas: &Canvas, n: u32, mut copy: impl FnMut(&Canvas, u32)) {
    let per = ((n as f32).sqrt().ceil() as u32).max(1);
    let layer = |canvas: &Canvas, share: f32| {
        let mut p = Paint::default();
        p.set_blend_mode(BlendMode::Plus);
        p.set_alpha_f(share);
        canvas.save_layer(&SaveLayerRec::default().paint(&p).flags(SaveLayerFlags::F16_COLOR_TYPE));
    };
    let mut start = 0;
    while start < n {
        let m = per.min(n - start);
        layer(canvas, m as f32 / n as f32);
        for i in start..start + m {
            layer(canvas, 1.0 / m as f32);
            copy(canvas, i);
            canvas.restore();
        }
        canvas.restore();
        start += m;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn smear(radial: bool, n: u32) -> Smear {
        Smear {
            group: "v:smear".into(),
            radial,
            samples: n,
            dx: -100.0,
            dy: 0.0,
            cx: 960.0,
            cy: 400.0,
            amount: 0.2,
            lift: 0.0,
        }
    }

    #[test]
    fn a_linear_smear_spreads_its_copies_evenly_about_the_picture() {
        let s = smear(false, 5);
        let xs: Vec<f32> = (0..5).map(|i| instant(&s, i).map_xy(0.0, 0.0).x).collect();
        assert_eq!(xs, vec![50.0, 25.0, 0.0, -25.0, -50.0]);
    }

    /// The average divided by its coverage: a pixel a quarter covered by red comes out opaque red, and the lift
    /// moves it toward white.
    #[test]
    fn the_average_is_normalised_by_coverage_then_lifted() {
        use skia_safe::{surfaces, Color, Color4f};
        let px = |lift: f32, normalise: bool| {
            let mut s = surfaces::raster_n32_premul((4, 4)).unwrap();
            let sm = Smearer::new();
            let mut outer = Paint::default();
            outer.set_color_filter(sm.normalise.make_color_filter(uniforms(lift, normalise), None).unwrap());
            let c = s.canvas();
            c.clear(Color::TRANSPARENT);
            c.save_layer(&SaveLayerRec::default().paint(&outer));
            let mut p = Paint::new(Color4f::new(1.0, 0.0, 0.0, 0.25), None);
            p.set_blend_mode(BlendMode::Src);
            c.draw_paint(&p);
            c.restore();
            let mut out = [0u8; 4 * 16];
            let info =
                skia_safe::ImageInfo::new((4, 4), skia_safe::ColorType::RGBA8888, skia_safe::AlphaType::Premul, None);
            assert!(s.read_pixels(&info, &mut out, 16, (0, 0)));
            [out[0], out[1], out[2], out[3]]
        };
        assert_eq!(px(0.0, true), [255, 0, 0, 255]);
        let lifted = px(0.5, true);
        assert_eq!((lifted[0], lifted[3]), (255, 255));
        assert!((lifted[1] as i32 - 128).abs() <= 1, "{lifted:?}");
        // not normalised (a cut-out's own soft edge): the quarter coverage stays a quarter
        let soft = px(0.0, false);
        assert!((soft[0] as i32 - 64).abs() <= 1 && (soft[3] as i32 - 64).abs() <= 1, "{soft:?}");
    }

    #[test]
    fn one_sample_is_no_move() {
        let s = smear(false, 1);
        assert!(instant(&s, 0).is_identity());
    }
    /// 48 grouped shares of a dark colour average back to it on a raster canvas (the CPU backend), recorded or not.
    #[test]
    fn many_shares_average_back_to_the_colour_on_the_cpu() {
        use skia_safe::{surfaces, Color, Color4f, PictureRecorder, Rect};
        let n = 48;
        let draw = |c: &Canvas| {
            c.clear(Color::BLACK);
            c.save_layer(&SaveLayerRec::default().flags(SaveLayerFlags::F16_COLOR_TYPE));
            accumulate(c, n, |c, _| {
                c.draw_paint(&Paint::new(Color4f::new(11.0 / 255.0, 13.0 / 255.0, 15.0 / 255.0, 1.0), None));
            });
            c.restore();
        };
        let read = |s: &mut skia_safe::Surface| {
            let mut out = [0u8; 4 * 16];
            let info =
                skia_safe::ImageInfo::new((4, 4), skia_safe::ColorType::RGBA8888, skia_safe::AlphaType::Premul, None);
            assert!(s.read_pixels(&info, &mut out, 16, (0, 0)));
            [out[0], out[1], out[2]]
        };
        let info =
            skia_safe::ImageInfo::new((4, 4), skia_safe::ColorType::BGRA8888, skia_safe::AlphaType::Premul, None);
        let mut direct = surfaces::raster(&info, None, None).unwrap();
        draw(direct.canvas());
        let mut rec = PictureRecorder::new();
        draw(rec.begin_recording(Rect::from_wh(4.0, 4.0), false));
        let pic = rec.finish_recording_as_picture(None).unwrap();
        let mut played = surfaces::raster(&info, None, None).unwrap();
        played.canvas().draw_picture(&pic, None, None);
        let (a, b) = (read(&mut direct), read(&mut played));
        for px in [a, b] {
            assert!((px[0] as i32 - 11).abs() <= 1 && (px[2] as i32 - 15).abs() <= 1, "direct {a:?} played {b:?}");
        }
    }
}
