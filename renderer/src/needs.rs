//! What each op of a frame needs in hand before `draw::Renderer::compose` can draw it: a still image read from a
//! file, or a frame of a video decoded at a time. One function for both programs. The export (`draw.rs`, its
//! `pictures`) and the preview (`bin/studio-preview`, its decoders, plan, cache checks and per-frame images) both
//! ask `op_needs`, so an op kind the export draws is fed to the preview the same way. Before this was shared, each
//! side matched op kinds by hand, and the preview skipped the matte of an occluder whose picture is a still (the
//! clean plate of a push with depth, docs/parallax.md), so the plate was never drawn there.
use crate::drawlist::{Frame, Op, Picture};

/// Below this scale a picture (or matte) is read from mipmaps.
pub const MIP_BELOW: f32 = 0.5 + 1e-4;

/// One input an op draws from.
#[derive(Debug, Clone, PartialEq)]
pub enum Need<'a> {
    /// a still image, read once by its public path (draw::Renderer::still)
    Still(&'a str),
    /// a frame of a video at `time_ms` of the source; `mips` when it is drawn under half size
    Video { src: &'a str, alpha: bool, time_ms: f64, mips: bool },
}

impl<'a> Need<'a> {
    pub fn video(&self) -> Option<(&'a str, f64)> {
        match self {
            Need::Video { src, time_ms, .. } => Some((src, *time_ms)),
            Need::Still(_) => None,
        }
    }
}

/// An op's inputs: its picture and, for an occluder, its matte. `drawn` is false for a picture decoded only to keep
/// its decoder warm (decode_only): it is decoded, not uploaded or drawn.
#[derive(Debug, Clone, PartialEq)]
pub struct OpNeeds<'a> {
    pub picture: Option<Need<'a>>,
    pub matte: Option<Need<'a>>,
    pub drawn: bool,
}

/// The picture drawn well under its size at output scale `k` needs mipmaps.
pub fn wants_mips(p: &Picture, k: f32) -> bool {
    p.crop.w > 0.0 && p.dst.w * k / p.crop.w < MIP_BELOW
}

fn picture_need(p: &Picture, k: f32) -> Need<'_> {
    if p.still {
        Need::Still(&p.src)
    } else {
        Need::Video { src: &p.src, alpha: p.alpha, time_ms: p.src_time_ms, mips: wants_mips(p, k) }
    }
}

/// What op `op` needs at output scale `k`.
pub fn op_needs(op: &Op, k: f32) -> OpNeeds<'_> {
    match op {
        Op::Picture(p) => OpNeeds { picture: Some(picture_need(p, k)), matte: None, drawn: !p.decode_only },
        Op::Occluder(o) => {
            let m = &o.matte;
            let matte = if m.still {
                Need::Still(&m.src)
            } else {
                // the matte is drawn over the picture's dst: mips when that is under half its own size
                let mips = m.crop.w > 0.0 && o.picture.dst.w * k / m.crop.w < MIP_BELOW;
                // a matte is a grey video: no alpha
                Need::Video { src: &m.src, alpha: false, time_ms: m.src_time_ms, mips }
            };
            OpNeeds { picture: Some(picture_need(&o.picture, k)), matte: Some(matte), drawn: true }
        }
        _ => OpNeeds { picture: None, matte: None, drawn: false },
    }
}

/// Every video an op of the frame decodes, picture or matte, in op order (a source may repeat).
pub fn frame_videos<'a>(f: &'a Frame, k: f32) -> impl Iterator<Item = Need<'a>> + 'a {
    f.ops.iter().flat_map(move |op| {
        let n = op_needs(op, k);
        [n.picture, n.matte].into_iter().flatten().filter(|n| matches!(n, Need::Video { .. }))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(ops: &str) -> Frame {
        serde_json::from_str(&format!(r#"{{"frame":0,"tMs":0,"ops":[{ops}]}}"#)).unwrap()
    }
    const PIC: &str = r#""crop":{"x":0,"y":0,"w":1920,"h":1080},"dst":{"x":0,"y":0,"w":1920,"h":1080},"cornerRadius":{"rx":0,"ry":0},"opacity":1"#;

    /// The clean plate of a push with depth: a still picture through a video matte. Both are needed.
    #[test]
    fn a_still_picture_through_a_video_matte_needs_the_matte() {
        let f = frame(&format!(
            r#"{{"kind":"occluder",{PIC},"src":"plate.png","still":true,"srcTimeMs":0,
                "matte":{{"src":"m.mp4","srcTimeMs":1200,"crop":{{"x":0,"y":0,"w":512,"h":288}}}}}}"#
        ));
        let n = op_needs(&f.ops[0], 1.0);
        assert_eq!(n.picture, Some(Need::Still("plate.png")));
        assert_eq!(n.matte, Some(Need::Video { src: "m.mp4", alpha: false, time_ms: 1200.0, mips: false }));
        assert_eq!(frame_videos(&f, 1.0).count(), 1);
    }

    /// A near object: the plate through a still mask needs no video at all.
    #[test]
    fn a_still_matte_is_read_not_decoded() {
        let f = frame(&format!(
            r#"{{"kind":"occluder",{PIC},"src":"plate.png","still":true,"srcTimeMs":0,
                "matte":{{"src":"near.png","srcTimeMs":0,"crop":{{"x":0,"y":0,"w":1920,"h":1080}},"still":true}}}}"#
        ));
        let n = op_needs(&f.ops[0], 1.0);
        assert_eq!(n.matte, Some(Need::Still("near.png")));
        assert_eq!(frame_videos(&f, 1.0).count(), 0);
    }

    /// The person: the recording through its matte; the matte read from mipmaps when drawn under half size.
    #[test]
    fn a_video_through_a_video_matte_needs_both() {
        let f = frame(&format!(
            r#"{{"kind":"occluder",{PIC},"src":"head.mp4","srcTimeMs":500,
                "matte":{{"src":"m.mp4","srcTimeMs":500,"crop":{{"x":0,"y":0,"w":4000,"h":2250}}}}}}"#
        ));
        let v: Vec<_> = frame_videos(&f, 1.0).collect();
        assert_eq!(v.len(), 2);
        assert_eq!(v[1], Need::Video { src: "m.mp4", alpha: false, time_ms: 500.0, mips: true });
    }
}
