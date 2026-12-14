//! A zoom (radial) blur over a finished layer, as one Skia runtime-shader image filter (shaders/zoom_blur.sksl):
//! each pixel averages the layer along its line to a centre, as if drawn scaled by 1 → 1 + amount about it. Two
//! users, one shader:
//!
//! - a camera punch-in (docs/parallax.md § Moves, src/compositor/types.ts ZoomBlurEffect): each plane of a move with
//!   depth (the room with its plate, the person, the near layer) is drawn into a layer and blurred about the eyes by
//!   how much that plane's scale changed in one frame, so the room streaks and the face stays sharp;
//! - the zoom switch transition (smear.rs): the video layer blurred about the face, with a slight twist.
//!
//! The filter reads the layer once per tap (on the GPU, a texture fetch each), instead of drawing the layer's ops
//! again per copy as an accumulation does: a camera plane is a picture through a matte with morphology filters, so
//! 30 copies of it would cost 30 times that.
use crate::drawlist::{Effect, Picture};
use skia_safe::{image_filters, runtime_effect::RuntimeShaderBuilder, Canvas, ImageFilter, RuntimeEffect};

const ZOOM_BLUR_SKSL: &str = include_str!("shaders/zoom_blur.sksl");

/// Output px between two taps at the end of the longest streak (bilinear reads and the per-pixel jitter join them).
const PX_PER_TAP: f32 = 1.5;
const MIN_TAPS: u32 = 4;
/// The shader's loop bound.
pub const MAX_TAPS: u32 = 64;

/// A punch's zoom blur as the op states it: the ops of one plane share its group and are blurred as one layer.
#[derive(Debug, Clone, PartialEq)]
pub struct ZoomBlur {
    pub group: String,
    pub cx: f32,
    pub cy: f32,
    pub amount: f32,
    pub clear: f32,
}

/// The op's zoom blur, if it has one strong enough to show.
pub fn of(p: &Picture) -> Option<ZoomBlur> {
    p.effects.iter().find_map(|e| match e {
        Effect::ZoomBlur { group, cx, cy, amount, clear } if *amount > 0.0 => Some(ZoomBlur {
            group: group.clone(),
            cx: *cx,
            cy: *cy,
            amount: *amount,
            clear: clear.unwrap_or(0.0).max(0.0),
        }),
        _ => None,
    })
}

/// Taps for a streak of `streak` output px at its longest.
pub fn taps_for(streak: f32) -> u32 {
    ((streak / PX_PER_TAP).ceil() as u32).clamp(MIN_TAPS, MAX_TAPS)
}

pub struct ZoomBlurrer {
    effect: RuntimeEffect,
}

impl Default for ZoomBlurrer {
    fn default() -> Self {
        Self::new()
    }
}

impl ZoomBlurrer {
    pub fn new() -> ZoomBlurrer {
        ZoomBlurrer {
            effect: RuntimeEffect::make_for_shader(ZOOM_BLUR_SKSL, None)
                .unwrap_or_else(|e| panic!("zoom_blur.sksl does not compile: {e}")),
        }
    }

    /// The filter for a layer drawn on `canvas` now: centre (cx, cy) and `clear` in the canvas's local (layout) px,
    /// `amount` the scale's growth across the shutter, `twist` radians across it. The taps follow the longest
    /// streak in output px: the amount times the distance from the centre to the clip's furthest corner.
    pub fn filter(
        &self,
        canvas: &Canvas,
        cx: f32,
        cy: f32,
        amount: f32,
        twist: f32,
        clear: f32,
    ) -> Option<ImageFilter> {
        let b = canvas.local_clip_bounds()?;
        let reach = (cx - b.left).abs().max((b.right - cx).abs()).hypot((cy - b.top).abs().max((b.bottom - cy).abs()));
        let k = canvas.local_to_device_as_3x3().scale_x().abs().max(1e-3);
        let streak = amount * reach;
        let taps = taps_for(streak * k);
        let mut sb = RuntimeShaderBuilder::new(self.effect.clone());
        sb.set_uniform_float("centre", &[cx, cy]).ok()?;
        sb.set_uniform_float("amount", &[amount]).ok()?;
        sb.set_uniform_float("twist", &[twist]).ok()?;
        sb.set_uniform_float("clear", &[clear]).ok()?;
        sb.set_uniform_float("taps", &[taps as f32]).ok()?;
        // a tap reads at most the streak's length (and the twist's arc) away from the pixel
        let radius = streak + twist.abs() * reach;
        image_filters::runtime_shader_with_options(&sb, radius, "layer", None, false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use skia_safe::{canvas::SaveLayerRec, surfaces, Color, Color4f, Paint, Rect};

    /// White bars on black, blurred about the middle: by the middle a bar is still sharp, at the edge it is
    /// smeared along the line to the centre (across the bar's own direction it stays put).
    fn render(k: f32, amount: f32, clear: f32) -> Vec<u8> {
        let (w, h) = (200, 100);
        let mut s = surfaces::raster_n32_premul(((w as f32 * k) as i32, (h as f32 * k) as i32)).unwrap();
        let c = s.canvas();
        c.clear(Color::BLACK);
        c.scale((k, k));
        let zb = ZoomBlurrer::new();
        let mut p = Paint::default();
        p.set_image_filter(zb.filter(c, 100.0, 50.0, amount, 0.0, clear));
        c.save_layer(&SaveLayerRec::default().paint(&p));
        c.clear(Color::BLACK);
        let white = Paint::new(Color4f::new(1.0, 1.0, 1.0, 1.0), None);
        // vertical bars across the frame: their left and right edges run across the radial direction
        for x in (0..200).step_by(20) {
            c.draw_rect(Rect::from_xywh(x as f32, 0.0, 10.0, 100.0), &white);
        }
        c.restore();
        let info = skia_safe::ImageInfo::new(
            s.image_info().dimensions(),
            skia_safe::ColorType::Gray8,
            skia_safe::AlphaType::Opaque,
            None,
        );
        let mut px = vec![0u8; (info.width() * info.height()) as usize];
        assert!(s.read_pixels(&info, &mut px, info.width() as usize, (0, 0)));
        px
    }

    /// The edge of a bar at x (layout px), along the row y: how many levels the step across it falls short of
    /// 255. Sharp: 0.
    fn softness(px: &[u8], k: f32, x: f32, y: f32) -> i32 {
        let w = (200.0 * k) as usize;
        let at = |x: f32| px[(y * k) as usize * w + (x * k) as usize] as i32;
        255 - (at(x + 1.5) - at(x - 1.5)).abs()
    }

    #[test]
    fn the_centre_stays_sharp_and_the_edges_streak() {
        for k in [1.0, 0.5] {
            let px = render(k, 0.12, 0.0);
            // bars' left edges at x = 100 (the centre column) and x = 20 (far from it), on the centre row
            assert!(softness(&px, k, 100.0, 50.0) < 40, "k {k}: the centre is soft: {}", softness(&px, k, 100.0, 50.0));
            assert!(softness(&px, k, 20.0, 50.0) > 120, "k {k}: the edge is sharp: {}", softness(&px, k, 20.0, 50.0));
        }
    }

    #[test]
    fn nothing_moves_with_no_amount_and_clear_keeps_the_middle() {
        let none = render(1.0, 0.0, 0.0);
        assert_eq!(softness(&none, 1.0, 20.0, 50.0), 0);
        // a clear radius wider than the bar's distance from the centre: that edge is sharp again
        let near = render(1.0, 0.12, 0.0);
        let cleared = render(1.0, 0.12, 60.0);
        assert!(softness(&cleared, 1.0, 80.0, 50.0) < softness(&near, 1.0, 80.0, 50.0) / 2);
        assert!(softness(&cleared, 1.0, 20.0, 50.0) > 100);
    }

    #[test]
    fn taps_follow_the_streak() {
        assert_eq!(taps_for(0.0), MIN_TAPS);
        assert_eq!(taps_for(30.0), 20);
        assert_eq!(taps_for(1e4), MAX_TAPS);
    }
}
