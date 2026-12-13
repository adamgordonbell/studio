//! Layers behind the person (docs/layers.md): the occluder op. It is a picture op (the camera, a PiP) again, with a
//! frame of the recording's matte as a soft alpha, drawn after the ops marked `behind` it. Because the picture is
//! drawn by draw.rs's own `picture()` (same crop, dst, corners, clip, rotation, grade, look), the cutout lands on the
//! picture below to the pixel and follows its PiP box, zoom and moves with no geometry of its own.
//!
//! ```text
//! save_layer(opacity, the picture's layer blur, blend)
//!   picture()                    the recording, as the op below it drew it (opacity 1, no border or shadow)
//!   DstIn: matte → alpha         the matte's luma as coverage, mapped by the same crop → dst, same clip
//! restore
//! ```
//!
//! The matte is a grey H.264 decoded like any source (decode.rs), so on Metal it is a GPU texture; luma becomes
//! alpha in the paint's colour filter, on the GPU. Soft: the value is used as it is, with no threshold.
use crate::draw::{rect, rrect, unscaled, Renderer};
use crate::drawlist::{Effect, Frame, Occluder, Op, Picture};
use skia_safe::{
    canvas::SaveLayerRec, color_filters, image_filters, BlendMode, Canvas, ClipOp, FilterMode, Image, ImageFilter,
    Matrix, MipmapMode, Paint, RRect, Rect, SamplingOptions, TileMode,
};

/// As draw.rs: below this scale the matte is read from mipmaps.
const MIP_BELOW: f32 = 0.5 + 1e-4;

/// Luma (R of the decoded grey) as alpha; the colour is not used (DstIn keeps the picture's).
const LUMA_TO_ALPHA: [f32; 20] = [0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 0., 1., 0., 0., 0., 0.];

/// Add the frame's mattes to the decode demands (src, alpha, time); returns, by op index, the demand each
/// occluder's matte is.
pub fn demands(f: &Frame, k: f32, demands: &mut Vec<(String, bool, f64)>, mips: &mut Vec<bool>) -> Vec<Option<usize>> {
    f.ops
        .iter()
        .map(|op| {
            let Op::Occluder(o) = op else { return None };
            let m = &o.matte;
            if m.still {
                return None; // a still matte is read once, by draw.rs (Renderer::still)
            }
            let at = demands.iter().position(|d| d.0 == m.src && (d.2 - m.src_time_ms).abs() < 1e-6);
            let i = at.unwrap_or_else(|| {
                demands.push((m.src.clone(), false, m.src_time_ms));
                mips.push(false);
                demands.len() - 1
            });
            mips[i] |= m.crop.w > 0.0 && o.picture.dst.w * k / m.crop.w < MIP_BELOW;
            Some(i)
        })
        .collect()
}

/// Where draw.rs's `picture()` puts the crop: dst, moved onto whole output pixels when it draws the picture unscaled.
fn landed(r: &Renderer, p: &Picture, content_blur: bool) -> Rect {
    let to = rect(&p.dst);
    let (sx, sy) = (p.dst.w / p.crop.w, p.dst.h / p.crop.h);
    if p.rotation.is_some() || content_blur || !unscaled(sx * r.k) || !unscaled(sy * r.k) {
        return to;
    }
    let snap = |at: f32, from: f32, s: f32| {
        let origin = (at - from * s) * r.k;
        (origin.round() - origin) / r.k
    };
    to.with_offset((snap(to.left, p.crop.x, sx), snap(to.top, p.crop.y, sy)))
}

/// The matte's edge: moved out (dilate) or in (erode) by `grow`, then softened by `feather` and the picture's own
/// content blur, all in layout px (the canvas's scale carries them to output px). None: the matte as it is.
fn edge_filter(grow: f32, feather: f32, content_blur: Option<(f32, f32)>) -> Option<ImageFilter> {
    let mut f: Option<ImageFilter> = None;
    if grow > 0.0 {
        f = image_filters::dilate((grow, grow), None, None);
    } else if grow < 0.0 {
        f = image_filters::erode((-grow, -grow), None, None);
    }
    let (bx, by) = content_blur.unwrap_or((0.0, 0.0));
    // two Gaussians in a row are one, with the sigmas added in quadrature
    let (sx, sy) = ((bx * bx + feather * feather).sqrt(), (by * by + feather * feather).sqrt());
    if sx > 0.0 || sy > 0.0 {
        f = image_filters::blur((sx, sy), TileMode::Clamp, f, None);
    }
    f
}

/// Draw one occluder: the picture through its matte. `img` is the picture's frame, `matte` the matte's.
pub fn occluder(r: &Renderer, canvas: &Canvas, o: &Occluder, img: &Image, matte: &Image) {
    let p = &o.picture;
    let m = &o.matte;
    if p.opacity <= 0.0 || p.dst.w <= 0.0 || p.dst.h <= 0.0 || p.crop.w <= 0.0 || m.crop.w <= 0.0 || m.crop.h <= 0.0 {
        return;
    }
    let mut layer_blur = None;
    let mut content_blur = None;
    for e in &p.effects {
        if let Effect::Blur { sigma_x, sigma_y, stage, .. } = e {
            if *sigma_x > 0.0 || *sigma_y > 0.0 {
                if stage == "content" {
                    content_blur = Some((*sigma_x, *sigma_y));
                } else {
                    layer_blur = Some((*sigma_x, *sigma_y));
                }
            }
        }
    }

    // the finished cutout fades, blurs and blends as the picture does
    let saved = canvas.save();
    let mut lp = Paint::default();
    lp.set_alpha_f(p.opacity.clamp(0.0, 1.0));
    if let Some((sx, sy)) = layer_blur {
        lp.set_image_filter(image_filters::blur((sx, sy), TileMode::Decal, None, None));
    }
    if let Some(b) = p.blend.as_deref().and_then(crate::draw::blend_mode) {
        lp.set_blend_mode(b);
    }
    canvas.save_layer(&SaveLayerRec::default().paint(&lp));

    let inner = Picture {
        opacity: 1.0,
        blend: None,
        border: None,
        shadow: None,
        layers: Vec::new(),
        effects: p
            .effects
            .iter()
            .filter(|e| !matches!(e, Effect::Blur { stage, .. } if stage != "content"))
            .cloned()
            .collect(),
        ..p.clone()
    };
    r.picture(canvas, &inner, img, false);

    // the matte, through the same rotation and clips, over the same rect: what it doesn't cover is cleared
    let dst = rect(&p.dst);
    if let Some(deg) = p.rotation {
        canvas.rotate(deg, Some(dst.center()));
    }
    if let Some(c) = &p.clip {
        canvas.clip_rrect(RRect::new_rect_xy(Rect::from_xywh(c.x, c.y, c.w, c.h), c.rx, c.ry), ClipOp::Intersect, true);
    }
    if p.corner_radius.rx > 0.0 || p.corner_radius.ry > 0.0 {
        canvas.clip_rrect(rrect(dst, &p.corner_radius, 0.0), ClipOp::Intersect, true);
    } else {
        canvas.clip_rect(dst, ClipOp::Intersect, true);
    }
    let to = landed(r, p, content_blur.is_some());
    let crop = rect(&m.crop);
    let local = Matrix::rect_2_rect(crop, to, None).unwrap_or_default();
    let small = p.dst.w * r.k / m.crop.w < MIP_BELOW;
    let sampling = SamplingOptions::new(FilterMode::Linear, if small { MipmapMode::Nearest } else { MipmapMode::None });
    let mut paint = Paint::default();
    paint.set_anti_alias(true);
    paint.set_blend_mode(BlendMode::DstIn);
    paint.set_color_filter(color_filters::matrix_row_major(&LUMA_TO_ALPHA, None));
    // Clamp inside the crop's own frame edge, as the picture reads its neighbours; the rect drawn is the clip
    paint.set_shader(matte.to_shader(Some((TileMode::Clamp, TileMode::Clamp)), sampling, Some(&local)));
    if let Some(f) = edge_filter(m.grow, m.feather, content_blur) {
        paint.set_image_filter(f);
    }
    canvas.draw_rect(dst.with_outset((2.0, 2.0)), &paint);
    canvas.restore_to_count(saved);
}

#[cfg(test)]
mod tests {
    use super::edge_filter;

    #[test]
    fn a_matte_with_no_edge_work_has_no_filter() {
        assert!(edge_filter(0.0, 0.0, None).is_none());
    }

    #[test]
    fn grow_feather_and_content_blur_each_make_a_filter() {
        assert!(edge_filter(12.0, 0.0, None).is_some());
        assert!(edge_filter(-1.5, 0.0, None).is_some());
        assert!(edge_filter(0.0, 1.0, None).is_some());
        assert!(edge_filter(0.0, 0.0, Some((4.0, 4.0))).is_some());
    }
}
