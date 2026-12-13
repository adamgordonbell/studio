//! Hand-drawn strokes (a mark: arrows, circles, underlines, boxes, highlighter; docs/callouts.md). The draw list
//! carries each polyline already trimmed to how far it is drawn this frame (src/compositor/callout-mark.ts); this
//! only strokes them:
//!
//! ```text
//! save_layer(opacity, blend)               the mark fades and blends as one (a highlighter multiplies)
//!   [save_layer(drop shadow)]              one soft shadow under all of it
//!     a path of constant width             round joins, the op's cap
//!     or, with widths, a line per segment  round caps, each the mean of its ends' widths: the pen tapers
//!   [restore]
//! restore
//! ```
//!
//! The strokes are opaque inside the layer, so where segments and paths overlap nothing darkens.
use crate::color;
use crate::draw::blend_mode;
use crate::drawlist::Stroke;
use skia_safe::{canvas::SaveLayerRec, image_filters, paint, Canvas, Paint, PaintStyle, PathBuilder, Point};

pub fn draw(canvas: &Canvas, s: &Stroke) {
    if s.opacity <= 0.0 || s.paths.is_empty() {
        return;
    }
    let saved = canvas.save();
    let mut lp = Paint::default();
    lp.set_alpha_f(s.opacity.clamp(0.0, 1.0));
    if let Some(b) = s.blend.as_deref().and_then(blend_mode) {
        lp.set_blend_mode(b);
    }
    canvas.save_layer(&SaveLayerRec::default().paint(&lp));
    if let Some(sh) = &s.shadow {
        let mut sp = Paint::default();
        sp.set_image_filter(image_filters::drop_shadow(
            (0.0, sh.dy),
            (sh.sigma, sh.sigma),
            color::parse(&sh.color),
            None,
            None,
            None,
        ));
        canvas.save_layer(&SaveLayerRec::default().paint(&sp));
    }
    let mut p = Paint::new(color::parse(&s.color), None);
    p.set_alpha_f(1.0);
    p.set_anti_alias(true);
    p.set_style(PaintStyle::Stroke);
    p.set_stroke_join(paint::Join::Round);
    p.set_stroke_cap(if s.cap == "butt" { paint::Cap::Butt } else { paint::Cap::Round });
    for path in &s.paths {
        let pts: Vec<Point> = path.points.chunks_exact(2).map(|c| Point::new(c[0], c[1])).collect();
        if pts.len() < 2 {
            continue;
        }
        match &path.widths {
            Some(ws) if ws.len() == pts.len() => {
                for i in 0..pts.len() - 1 {
                    p.set_stroke_width(((ws[i] + ws[i + 1]) / 2.0).max(0.1));
                    canvas.draw_line(pts[i], pts[i + 1], &p);
                }
            }
            _ => {
                let mut pb = PathBuilder::new();
                pb.move_to(pts[0]);
                pb.polyline_to(&pts[1..]);
                p.set_stroke_width(path.width.max(0.1));
                canvas.draw_path(&pb.detach(), &p);
            }
        }
    }
    canvas.restore_to_count(saved);
}

#[cfg(test)]
mod tests {
    use crate::drawlist::{Frame, Op};

    #[test]
    fn a_stroke_op_reads() {
        let f: Frame = serde_json::from_str(
            r##"{"frame":0,"tMs":0,"ops":[{"kind":"stroke","z":6,"layer":"l","component":"mark","entry":1,
              "paths":[{"points":[0,0,10,10,20,5],"widths":[2,4,3],"width":2},{"points":[1,1,2,2],"width":5}],
              "color":"#FF3B30","opacity":0.9,"cap":"round","blend":"multiply",
              "shadow":{"color":"rgba(0,0,0,0.35)","sigma":2.5,"dy":1.5}}]}"##,
        )
        .unwrap();
        let Op::Stroke(s) = &f.ops[0] else { panic!("not a stroke") };
        assert_eq!(s.paths.len(), 2);
        assert_eq!(s.paths[0].widths.as_ref().unwrap().len(), 3);
        assert!(s.paths[1].widths.is_none());
        assert_eq!(s.blend.as_deref(), Some("multiply"));
        assert!(f.ops[0].layers().is_empty());
    }

    #[test]
    fn a_stroke_draws_on_a_raster() {
        let f: Frame = serde_json::from_str(
            r##"{"frame":0,"tMs":0,"ops":[{"kind":"stroke","z":6,"layer":"l","component":"mark","entry":1,
              "paths":[{"points":[4,16,28,16],"widths":[6,6],"width":6}],"color":"#FF0000","opacity":1,"cap":"round"}]}"##,
        )
        .unwrap();
        let Op::Stroke(s) = &f.ops[0] else { panic!("not a stroke") };
        let mut surface = skia_safe::surfaces::raster_n32_premul((32, 32)).unwrap();
        super::draw(surface.canvas(), s);
        let img = surface.image_snapshot();
        let mut px = [0u8; 4];
        let info = skia_safe::ImageInfo::new_n32_premul((1, 1), None);
        assert!(img.read_pixels(&info, &mut px, 4, (16, 16), skia_safe::image::CachingHint::Allow));
        // n32 is BGRA on this platform or RGBA: either way one channel is red at full and alpha is full
        assert_eq!(px[3], 255);
        assert!(px[0] == 255 || px[2] == 255);
        assert!(img.read_pixels(&info, &mut px, 4, (16, 2), skia_safe::image::CachingHint::Allow));
        assert_eq!(px[3], 0);
    }
}
