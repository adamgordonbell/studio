//! What the window shows around the frame: the picture scaled to fit, the timeline (decoded stretch, playhead) and
//! a two-line readout (where the playhead is, in frames and time; the script there; the state of things).
use crate::app::{App, BAR, READY_LOOK};
use crate::cache::Seg;
use skia_safe::{Canvas, Color, FilterMode, Image, MipmapMode, Paint, Rect, SamplingOptions};
use studio_render::overlay;

fn fill(c: u32) -> Paint {
    let mut p = Paint::default();
    p.set_color(Color::new(c));
    p.set_anti_alias(true);
    p
}

pub fn draw(canvas: &Canvas, frame: &Image, app: &App) {
    let (w, h) = (app.win_px.0 as f32, app.win_px.1 as f32);
    let s = app.scale as f32;
    let bar = BAR as f32 * s;
    canvas.clear(Color::new(0xff0c0c0c));
    // the picture, letterboxed into what is left above the bar
    let (aw, ah) = (w, (h - bar).max(1.0));
    let k = (aw / frame.width() as f32).min(ah / frame.height() as f32);
    let (fw, fh) = (frame.width() as f32 * k, frame.height() as f32 * k);
    let dst = Rect::from_xywh((aw - fw) / 2.0, (ah - fh) / 2.0, fw, fh);
    // mipmaps would need a copy of the frame each time: linear is what a browser preview does too
    canvas.draw_image_rect_with_sampling_options(
        frame,
        None,
        dst,
        SamplingOptions::new(FilterMode::Linear, MipmapMode::None),
        &Paint::default(),
    );

    // timeline: the track, green where the frames are decoded, the playhead
    let n = app.len().max(1) as f32;
    let (ty, th) = (h - bar + 4.0 * s, 10.0 * s);
    canvas.draw_rect(Rect::from_xywh(0.0, ty, w, th), &fill(0xff2a2a2a));
    // ready ahead, as a video site shows what it has buffered: a lighter stretch from the playhead to the last frame
    // in a row that is decoded
    let from = app.buffering.as_ref().map(|b| b.at).unwrap_or(app.cur);
    let ready = app.ready_ahead(from, READY_LOOK);
    if ready > 0 {
        let (a, b) = (from as f32 / n * w, (from + ready) as f32 / n * w);
        canvas.draw_rect(Rect::from_ltrb(a, ty, b.max(a + 2.0 * s), ty + th), &fill(0xff5c5c5c));
    }
    // the render cache, as Resolve's render bar: along the track's top, blue for each second rendered (played from
    // its file), dark red for one not yet (drawn live), lighter blue for the one rendering now
    if let Some(c) = &app.cache {
        let segs = c.segs.len().max(1) as f32;
        let sw = w / segs;
        for (k, st) in c.segs.iter().enumerate() {
            let colour = match st {
                Seg::Ready => 0xff2f7de1,
                Seg::Rendering => 0xff8fc1ff,
                Seg::Missing => 0xff6a2a2a,
                Seg::Failed => 0xffe5484d,
            };
            let x0 = k as f32 * sw;
            canvas.draw_rect(Rect::from_ltrb(x0, ty, (x0 + sw).max(x0 + 1.0), ty + 3.0 * s), &fill(colour));
        }
    }
    let cols = (w as usize).max(1);
    let marks = app.ready_marks(cols);
    for (x, m) in marks.iter().enumerate() {
        if *m {
            canvas.draw_rect(Rect::from_xywh(x as f32, ty + th - 3.0 * s, 1.0, 3.0 * s), &fill(0xff35c46a));
        }
    }
    let x = (app.head() as f32 + 0.5) / n * w;
    canvas.draw_rect(Rect::from_xywh(x - s, ty - 3.0 * s, 2.0 * s, th + 6.0 * s), &fill(0xffffffff));

    let f = app.frame_no(app.cur);
    let ms = app.ms(app.cur);
    let exact = app.drawing_exact;
    let (line1_y, line2_y) = (h - bar + 30.0 * s, h - bar + 46.0 * s);
    let pad = 6.0 * s;
    // line 1: where the playhead is (what `y` copies), then the script there
    // the same line a review render burns into its frames (overlay::spot)
    // the state, first, with a dot: green playing in real time, red playing and dropping frames, amber waiting for
    // frames (nothing moves on purpose), grey paused
    // (a wait under a quarter second, as play starts with its buffer filling, reads as playing: it would flash)
    let (word, dot) = if app.buffering.as_ref().is_some_and(|b| b.since.elapsed().as_secs_f64() > 0.25) {
        ("BUFFERING", 0xfff0a830)
    } else if app.playing {
        let dropping = app.last_drop.is_some_and(|t| t.elapsed().as_secs_f64() < 1.0);
        ("PLAYING", if dropping { 0xffe5484d } else { 0xff35c46a })
    } else {
        ("PAUSED", 0xff8a8a8a)
    };
    let r = 4.0 * s;
    canvas.draw_circle((pad + r, line1_y - 4.0 * s), r, &fill(dot));
    let state_x = pad + 2.0 * r + 5.0 * s;
    canvas.draw_str(word, (state_x, line1_y), &app.font, &fill(dot));
    let head_x = state_x + app.font.measure_str("BUFFERING", None).0 + 10.0 * s;
    // how much is ready ahead, in seconds (the bar's stretch is too short to read on a long timeline)
    let ahead_s = ready as f64 / app.fps();
    let ready_text =
        if ready >= READY_LOOK { format!("{:.0}+ s ready", ahead_s) } else { format!("{ahead_s:.1} s ready") };
    let head = format!(
        "{}  {ready_text}{}",
        overlay::spot(f, app.fps()),
        if exact || app.playing { "" } else { "  (decoding)" }
    );
    canvas.draw_str(&head, (head_x, line1_y), &app.font, &fill(0xffffffff));
    let hw = head_x + app.font.measure_str(&head, None).0 + 18.0 * s;
    let cue = app.script.cue_at(ms).map(|c| format!("{c} · ")).unwrap_or_default();
    let words = format!("{cue}{}", app.script.words_around(ms, 3, 8));
    canvas.draw_str(overlay::fit(&words, &app.font, w - hw - pad), (hw, line1_y), &app.font, &fill(0xffb8c4ff));

    // line 2: a note being typed, a message, or the state of things
    let text = if let Some(note) = &app.note {
        format!("note for frame {f}: {note}_   (enter saves, esc cancels)")
    } else if let Some((msg, _)) = &app.flash {
        msg.clone()
    } else if !app.status.is_empty() {
        app.status.clone()
    } else {
        let mut t = format!("{} frames", app.len());
        if app.playing {
            t += &format!("  {:.0} fps  dropped {}", app.fps_now, app.stats.dropped);
        } else if app.last_lat > 0.0 {
            t += &format!("  seek {:.0} ms", app.last_lat);
        }
        if let Some(c) = &app.cache {
            let (ready, all) = (c.ready_count(), c.segs.len());
            t += &format!("  rendered {ready}/{all} s");
            if let Some(k) = c.rendering() {
                let at = (k * c.seg_len) as f64 / app.fps();
                t += &format!(" (rendering {}:{:02})", at as u64 / 60, at as u64 % 60);
            }
        }
        if app.comments > 0 {
            t += &format!("  notes {}", app.comments);
        }
        if !app.audio.has_pcm() {
            t += "  (mixing sound…)";
        }
        if !app.list.unsupported.is_empty() {
            let mut names: Vec<_> = app.list.unsupported.keys().cloned().collect();
            names.sort();
            t += &format!("  not drawn: {}", names.join(", "));
        }
        t += "   space · ←→ frame · shift ←→ 1 s · home/end · y copy · c comment · q quit";
        t
    };
    let colour = if app.note.is_some() { 0xffffe08a } else { 0xff9a9a9a };
    canvas.draw_str(overlay::fit(&text, &app.font, w - 2.0 * pad), (pad, line2_y), &app.font, &fill(colour));

    // never a stand-in without saying so: a picture not decoded yet (a neighbouring frame in its place) is marked
    // on the picture itself
    if !exact && app.buffering.is_none() {
        pill(
            canvas,
            app,
            "not this frame yet: a neighbouring picture while it decodes",
            (pad, pad + 20.0 * s),
            false,
            0xe0d08a00,
        );
    }
    // a wait shorter than this (play's start, the buffer filling quickly) is not marked: it would only flash
    if let Some(b) = app.buffering.as_ref().filter(|b| b.since.elapsed().as_secs_f64() > 0.25) {
        buffering(canvas, app, b, dst);
    }

    // the play run's trouble: red along the bottom edge for each second with frames dropped or late on screen (the
    // composition's seconds, under the bar's), and the latest, with its cause, over the picture's bottom left
    let red = 0xffe5484d;
    for &sec in app.trouble.keys() {
        let (a, b) = (sec as f32 * app.fps() as f32 / n * w, (sec + 1) as f32 * app.fps() as f32 / n * w);
        canvas.draw_rect(Rect::from_ltrb(a, h - 5.0 * s, b.max(a + 3.0 * s), h), &fill(red));
    }
    if let Some((note, at)) = &app.trouble_note {
        if app.playing || at.elapsed().as_secs_f64() < 5.0 {
            pill(canvas, app, note, (pad, ah - pad), false, 0xd0a8262c);
        }
    }
    // the GPU busy with other apps' work: amber, before anything drops
    let g = app.gpu.now();
    if g.others_busy() {
        let t = format!("GPU busy (other apps) {:.0}%", g.util);
        pill(canvas, app, &t, (w - pad, pad), true, 0xe0d08a00);
    }
    if app.cfg.stamp {
        stamp(canvas, app, f);
    }
}

/// `--stamp`: the composition frame number at the window's bottom right, for scripts/glass to read off the screen.
/// STAMP_CELLS cells of STAMP_CELL points, left to right: white, black (the guards), the number's 16 bits (white
/// is 1, the high bit first), and a parity cell (white when the bits hold an odd count of ones). It ends
/// STAMP_RIGHT points from the right edge and STAMP_BOTTOM from the bottom (clear of the window's rounded corner).
pub const STAMP_CELLS: usize = 19;
pub const STAMP_CELL: (f32, f32) = (6.0, 8.0);
pub const STAMP_RIGHT: f32 = 16.0;
pub const STAMP_BOTTOM: f32 = 2.0;

fn stamp(canvas: &Canvas, app: &App, frame: u32) {
    let s = app.scale as f32;
    let (w, h) = (app.win_px.0 as f32, app.win_px.1 as f32);
    let (cw, ch) = (STAMP_CELL.0 * s, STAMP_CELL.1 * s);
    let x0 = w - STAMP_RIGHT * s - STAMP_CELLS as f32 * cw;
    let y0 = h - STAMP_BOTTOM * s - ch;
    let v = frame & 0xffff;
    let mut cells = vec![true, false];
    cells.extend((0..16).rev().map(|b| v >> b & 1 == 1));
    cells.push(v.count_ones() % 2 == 1);
    // a margin of black round it, so the text under it is no part of a cell
    canvas.draw_rect(
        Rect::from_xywh(x0 - 4.0 * s, y0 - 2.0 * s, STAMP_CELLS as f32 * cw + 8.0 * s, ch + 4.0 * s),
        &fill(0xff000000),
    );
    for (i, on) in cells.iter().enumerate() {
        let r = Rect::from_xywh(x0 + i as f32 * cw, y0, cw, ch);
        canvas.draw_rect(r, &fill(if *on { 0xffffffff } else { 0xff000000 }));
    }
}

/// Waiting for frames: a turning arc and what it waits for over the middle of the picture, the picture dimmed
fn buffering(canvas: &Canvas, app: &App, b: &crate::app::Buffering, pic: Rect) {
    let s = app.scale as f32;
    canvas.draw_rect(pic, &fill(0x70000000));
    let (cx, cy) = (pic.center_x(), pic.center_y());
    let rad = 18.0 * s;
    let mut ring = Paint::default();
    ring.set_anti_alias(true);
    ring.set_style(skia_safe::paint::Style::Stroke);
    ring.set_stroke_width(4.0 * s);
    ring.set_color(Color::new(0x40ffffff));
    canvas.draw_circle((cx, cy), rad, &ring);
    ring.set_color(Color::new(0xfff0a830));
    let turn = (b.since.elapsed().as_secs_f32() * 360.0) % 360.0;
    canvas.draw_arc(Rect::from_xywh(cx - rad, cy - rad, 2.0 * rad, 2.0 * rad), turn, 100.0, false, &ring);
    let secs = b.since.elapsed().as_secs_f64();
    let text = format!(
        "buffering {:.0} s ahead: decoding {} ({} of {} frames ready, {:.1} s)",
        b.need as f64 / app.fps(),
        overlay::spot(app.frame_no(b.at), app.fps()),
        b.ready,
        b.need,
        secs
    );
    let (tw, _) = app.font.measure_str(&text, None);
    pill(canvas, app, &text, (cx - (tw + 14.0 * s) / 2.0, cy + rad + 32.0 * s), false, 0xd0202020);
}

/// A label on a coloured rounded box: `at` is its bottom-left corner, or with `right_top` its top-right one.
fn pill(canvas: &Canvas, app: &App, text: &str, at: (f32, f32), right_top: bool, bg: u32) {
    let s = app.scale as f32;
    let (tw, _) = app.font.measure_str(text, None);
    let (bw, bh) = (tw + 14.0 * s, 20.0 * s);
    let (x, y) = if right_top { (at.0 - bw, at.1) } else { (at.0, at.1 - bh) };
    let r = skia_safe::RRect::new_rect_xy(Rect::from_xywh(x, y, bw, bh), 5.0 * s, 5.0 * s);
    canvas.draw_rrect(r, &fill(bg));
    canvas.draw_str(text, (x + 7.0 * s, y + 14.0 * s), &app.font, &fill(0xffffffff));
}
