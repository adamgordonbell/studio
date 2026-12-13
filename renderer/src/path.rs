//! A chart's lines and areas (docs/charts.md; PathOp in src/compositor/types.ts): a polyline the planner has
//! already smoothed and trimmed, stroked with round caps and joins, or closed and filled with a flat colour or a
//! vertical ramp. A `blur` softens the whole path, for the glow under a line.
use crate::color;
use crate::drawlist::PathRun;
use skia_safe::{
    paint::Cap, paint::Join, BlurStyle, Canvas, Color, MaskFilter, Paint, PaintStyle, Path, PathBuilder, Point,
    TileMode,
};

fn path_of(p: &PathRun) -> Option<Path> {
    let pts: Vec<Point> = p.points.chunks_exact(2).map(|c| Point::new(c[0], c[1])).collect();
    if pts.len() < 2 {
        return None;
    }
    let mut b = PathBuilder::new();
    b.move_to(pts[0]);
    for q in &pts[1..] {
        b.line_to(*q);
    }
    if p.closed {
        b.close();
    }
    Some(b.detach())
}

/// Draw one path op.
pub fn draw(canvas: &Canvas, p: &PathRun) {
    if p.opacity <= 0.0 {
        return;
    }
    let Some(path) = path_of(p) else { return };
    let alpha = p.opacity.clamp(0.0, 1.0);
    let blur = p.blur.filter(|b| *b > 0.0).map(|b| MaskFilter::blur(BlurStyle::Normal, b, false));
    if let Some(f) = &p.fill {
        let mut paint = Paint::new(color::parse(&f.color), None);
        paint.set_anti_alias(true);
        paint.set_style(PaintStyle::Fill);
        if let Some(g) = &f.gradient {
            let (a, b): (Color, Color) = (color::parse(&f.color).to_color(), color::parse(&g.color2).to_color());
            // the two-stop ramp of the older gradient API, as type.rs uses for its wipe
            #[allow(deprecated)]
            paint.set_shader(skia_safe::gradient_shader::linear(
                (Point::new(0.0, g.y0), Point::new(0.0, g.y1.max(g.y0 + 0.01))),
                &[a, b][..],
                None,
                TileMode::Clamp,
                None,
                None,
            ));
        }
        paint.set_alpha_f(paint.alpha_f() * alpha);
        if let Some(m) = &blur {
            paint.set_mask_filter(m.clone());
        }
        canvas.draw_path(&path, &paint);
    }
    if let Some(s) = &p.stroke {
        let mut paint = Paint::new(color::parse(&s.color), None);
        paint.set_anti_alias(true);
        paint.set_style(PaintStyle::Stroke);
        paint.set_stroke_width(s.width);
        paint.set_stroke_cap(Cap::Round);
        paint.set_stroke_join(Join::Round);
        paint.set_alpha_f(paint.alpha_f() * alpha);
        if let Some(m) = &blur {
            paint.set_mask_filter(m.clone());
        }
        canvas.draw_path(&path, &paint);
    }
}
