//! Studio's draw list as the renderer reads it (src/compositor/types.ts is the contract): a header line, then one
//! JSON line per output frame. Fields the renderer does not use are ignored, so the list can grow without it.
use serde::Deserialize;

#[derive(Deserialize, Clone, Copy, Debug, Default, PartialEq)]
pub struct R {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct AudioTrack {
    pub src: String,
    pub start_ms: f64,
    pub end_ms: f64,
    pub src_start_ms: f64,
    pub gain: f64,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Header {
    pub width: i32,
    pub height: i32,
    pub fps: f64,
    #[serde(default = "one")]
    pub render_scale: f32,
    pub background: String,
    #[serde(default)]
    pub audio: Vec<AudioTrack>,
    /// the frames that follow: fromFrame..toFrame-1 (cli.ts and the render command write them)
    pub from_frame: Option<u32>,
    pub to_frame: Option<u32>,
}
fn one() -> f32 {
    1.0
}
fn montserrat() -> String {
    "Montserrat".into()
}

#[derive(Deserialize, Debug, Clone)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Effect {
    Grade {
        gain: [f32; 3],
        black: f32,
        scale: f32,
    },
    /// a colour look after the grade (effects.rs): every field optional, absent = the identity
    Look(Look),
    /// teeth whitening inside the mouth outline (effects.rs)
    Teeth(Teeth),
    #[serde(rename_all = "camelCase")]
    Blur {
        sigma_x: f32,
        sigma_y: f32,
        stage: String,
        group: Option<String>,
    },
    /// a whip's or zoom's sub-frame motion blur over the ops of its group (smear.rs)
    Smear {
        group: String,
        kind: String,
        samples: u32,
        dx: Option<f32>,
        dy: Option<f32>,
        cx: Option<f32>,
        cy: Option<f32>,
        amount: Option<f32>,
        lift: Option<f32>,
    },
    /// a camera punch's zoom blur over the ops of its group, one plane of a move with depth (zoomblur.rs)
    ZoomBlur {
        group: String,
        cx: f32,
        cy: f32,
        amount: f32,
        clear: Option<f32>,
    },
}

/// src/compositor/types.ts LookEffect
#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct Look {
    pub exposure: Option<f32>,
    pub temperature: Option<f32>,
    pub tint: Option<f32>,
    pub contrast: Option<f32>,
    pub pivot: Option<f32>,
    pub saturation: Option<f32>,
    pub lift: Option<[f32; 3]>,
    pub gamma: Option<[f32; 3]>,
    pub gain: Option<[f32; 3]>,
    /// a .cube file under --public
    pub lut: Option<String>,
    pub lut_mix: Option<f32>,
    /// 0..1: darkens toward the edges of the drawn part (look.sksl)
    pub vignette: Option<f32>,
}

/// src/compositor/types.ts TeethEffect: `mouth` is x, y pairs in the source's pixels, a closed curve
#[derive(Deserialize, Debug, Clone)]
pub struct Teeth {
    pub strength: f32,
    pub lift: f32,
    pub cavity: f32,
    pub feather: f32,
    /// 0..1, absent = 0 (prep whiten's maths): how far the whitening goes to a neutral white (teeth.sksl)
    #[serde(default)]
    pub neutral: f32,
    pub mouth: Vec<f32>,
}

#[derive(Deserialize, Debug, Clone, Copy, Default)]
pub struct Radius {
    pub rx: f32,
    pub ry: f32,
}
#[derive(Deserialize, Debug, Clone)]
pub struct Border {
    pub width: f32,
    pub color: String,
}
#[derive(Deserialize, Debug, Clone)]
pub struct Shadow {
    pub dx: f32,
    pub dy: f32,
    pub blur: f32,
    pub color: String,
}

/// A frame of a source file (or a still image) in a rounded rect.
#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Picture {
    pub src: String,
    /// The media time to show. The renderer picks the frame from this and the file's own timestamps, not from the
    /// list's `srcFrame`, which assumes a constant frame rate (decode.rs).
    #[serde(default)]
    pub src_time_ms: f64,
    #[serde(default)]
    pub alpha: bool,
    pub crop: R,
    pub dst: R,
    #[serde(default)]
    pub corner_radius: Radius,
    #[serde(default = "one")]
    pub opacity: f32,
    #[serde(default)]
    pub effects: Vec<Effect>,
    pub blend: Option<String>,
    pub border: Option<Border>,
    pub shadow: Option<Shadow>,
    pub rotation: Option<f32>,
    #[serde(default)]
    pub still: bool,
    /// decoded to its time but not drawn: a recording under something that covers the frame (a photo card), kept
    /// decoding so it is ready when it shows again
    #[serde(default)]
    pub decode_only: bool,
    /// a second clip, in the op's own unrotated space
    pub clip: Option<RoundClip>,
    #[serde(default)]
    pub layers: Vec<OpLayer>,
    /// the picture's edges faded out, each this fraction of its width or height (a zoomed screenshot whose lines
    /// run on past its edge)
    pub fade: Option<EdgeFade>,
}

#[derive(Deserialize, Debug, Clone, Default, PartialEq)]
pub struct EdgeFade {
    #[serde(default)]
    pub left: f32,
    #[serde(default)]
    pub right: f32,
    #[serde(default)]
    pub top: f32,
    #[serde(default)]
    pub bottom: f32,
}

/// An opacity layer consecutive ops are drawn into together (CSS opacity on a container), outermost first on an op.
#[derive(Deserialize, Debug, Clone, PartialEq)]
pub struct OpLayer {
    pub id: String,
    pub opacity: f32,
}

#[derive(Deserialize, Debug, Clone)]
pub struct RoundClip {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    #[serde(default)]
    pub rx: f32,
    #[serde(default)]
    pub ry: f32,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Fill {
    pub dst: R,
    #[serde(default)]
    pub corner_radius: Radius,
    pub color: String,
    #[serde(default = "one")]
    pub opacity: f32,
    pub rotation: Option<f32>,
    pub border: Option<Border>,
    pub shadow: Option<Shadow>,
    #[serde(default)]
    pub layers: Vec<OpLayer>,
}

#[derive(Deserialize, Debug, Clone)]
pub struct Underline {
    pub color: String,
    pub shown: bool,
}
#[derive(Deserialize, Debug, Clone)]
pub struct Token {
    pub text: String,
    pub color: String,
    pub scale: Option<f32>,
    pub underline: Option<Underline>,
    #[serde(default)]
    pub code: bool,
    pub badge: Option<String>,
}
/// One caption page. The face is `font_family` at `font_weight` from the header's fonts (fonts.rs); a list from
/// before those were in the header gets the bundled Montserrat from --fonts.
#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Caption {
    #[serde(rename = "box")]
    pub bx: R,
    pub max_width: f32,
    pub max_font_size: f32,
    pub longest_word: String,
    #[serde(default = "montserrat")]
    pub font_family: String,
    pub font_weight: u32,
    pub line_height: f32,
    pub stroke_ratio: Option<f32>,
    pub text_shadow: Option<Shadow>,
    pub plate: Option<Plate>,
    #[serde(default = "one")]
    pub opacity: f32,
    #[serde(default = "one")]
    pub scale: f32,
    #[serde(default)]
    pub translate_y: f32,
    pub tokens: Vec<Token>,
}
#[derive(Deserialize, Debug, Clone)]
pub struct Plate {
    pub color: String,
}

/// A recording cut out by its matte (layers.rs): the picture op it belongs to, again, with the matte as alpha.
#[derive(Deserialize, Debug, Clone)]
pub struct Occluder {
    #[serde(flatten)]
    pub picture: Picture,
    pub matte: MatteRef,
}
/// A frame of a grey matte video: luma is coverage, 0..255 = 0..1 (full range). `crop` is in the matte's pixels.
#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MatteRef {
    pub src: String,
    pub src_time_ms: f64,
    pub crop: R,
    /// layout px the matte's edge moves out (dilate, > 0) or in (erode, < 0) before use (docs/parallax.md)
    #[serde(default)]
    pub grow: f32,
    /// a Gaussian blur on the matte after `grow`, sigma in layout px
    #[serde(default)]
    pub feather: f32,
    /// the matte is a still image (a near object's static mask, or a photo card's grey PNG), read like a still
    /// picture, not decoded
    #[serde(default)]
    pub still: bool,
}
#[derive(Deserialize, Debug, Clone)]
pub struct TextStroke {
    pub color: String,
    pub width: f32,
}
#[derive(Deserialize, Debug, Clone)]
pub struct TextShadow {
    pub color: String,
    pub sigma: f32,
    pub dy: f32,
    #[serde(default)]
    pub dx: f32,
    /// grown by this much all round before the blur (layout px): a heavier shadow that stays soft, not an outline
    #[serde(default)]
    pub spread: f32,
}
/// A run of shaped glyphs with its entrance state (editorial type, type.rs; TextOp in src/compositor/types.ts).
#[derive(Deserialize, Debug, Clone)]
pub struct TextRun {
    pub font: String,
    pub size: f32,
    pub color: String,
    #[serde(default)]
    pub stroke: Option<TextStroke>,
    #[serde(default)]
    pub shadow: Option<TextShadow>,
    pub glyphs: Vec<u16>,
    pub xs: Vec<f32>,
    pub y: f32,
    pub opacity: f32,
    #[serde(default)]
    pub blur: Option<[f32; 2]>,
    #[serde(default)]
    pub stretch: Option<[f32; 2]>,
    #[serde(default)]
    pub wipe: Option<[f32; 2]>,
    /// the fill as a linear ramp from `color` at `from` to `gradient.color` at `to` (layout px)
    #[serde(default)]
    pub gradient: Option<TextGradient>,
    #[serde(default)]
    pub layers: Vec<OpLayer>,
}
#[derive(Deserialize, Debug, Clone)]
pub struct TextGradient {
    pub color: String,
    pub from: [f32; 2],
    pub to: [f32; 2],
}

#[derive(Deserialize, Debug, Clone)]
pub struct StrokeShadow {
    pub color: String,
    pub sigma: f32,
    pub dy: f32,
}
#[derive(Deserialize, Debug, Clone)]
pub struct StrokePath {
    pub points: Vec<f32>,
    #[serde(default)]
    pub widths: Option<Vec<f32>>,
    pub width: f32,
}
/// Hand-drawn strokes, already trimmed to how far they are drawn (stroke.rs; StrokeOp in src/compositor/types.ts).
#[derive(Deserialize, Debug, Clone)]
pub struct Stroke {
    pub paths: Vec<StrokePath>,
    pub color: String,
    pub opacity: f32,
    #[serde(default)]
    pub blend: Option<String>,
    #[serde(default = "round")]
    pub cap: String,
    #[serde(default)]
    pub shadow: Option<StrokeShadow>,
    #[serde(default)]
    pub layers: Vec<OpLayer>,
}
fn round() -> String {
    "round".into()
}

#[derive(Deserialize, Debug, Clone)]
pub struct PathStroke {
    pub color: String,
    pub width: f32,
}
#[derive(Deserialize, Debug, Clone)]
pub struct PathGradient {
    pub y0: f32,
    pub y1: f32,
    pub color2: String,
}
#[derive(Deserialize, Debug, Clone)]
pub struct PathFill {
    pub color: String,
    #[serde(default)]
    pub gradient: Option<PathGradient>,
}
/// A polyline or polygon, already smoothed and trimmed (a chart's line and its area; path.rs, PathOp in
/// src/compositor/types.ts).
#[derive(Deserialize, Debug, Clone)]
pub struct PathRun {
    pub points: Vec<f32>,
    #[serde(default)]
    pub closed: bool,
    #[serde(default)]
    pub stroke: Option<PathStroke>,
    #[serde(default)]
    pub fill: Option<PathFill>,
    #[serde(default)]
    pub blur: Option<f32>,
    #[serde(default = "one")]
    pub opacity: f32,
    #[serde(default)]
    pub layers: Vec<OpLayer>,
}

#[derive(Debug, Clone)]
pub enum Op {
    Picture(Picture),
    Fill(Fill),
    Caption(Caption),
    Occluder(Occluder),
    Text(TextRun),
    Stroke(Stroke),
    Path(PathRun),
}

impl Op {
    pub fn layers(&self) -> &[OpLayer] {
        match self {
            Op::Picture(p) => &p.layers,
            Op::Occluder(o) => &o.picture.layers,
            Op::Fill(f) => &f.layers,
            Op::Caption(_) => &[],
            Op::Text(t) => &t.layers,
            Op::Stroke(s) => &s.layers,
            Op::Path(p) => &p.layers,
        }
    }
    /// The frame of a source this op shows: a picture's, or an occluder's own picture.
    pub fn picture(&self) -> Option<&Picture> {
        match self {
            Op::Picture(p) => Some(p),
            Op::Occluder(o) => Some(&o.picture),
            _ => None,
        }
    }
}

impl<'de> Deserialize<'de> for Op {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        use serde::de::Error;
        let v = serde_json::Value::deserialize(d)?;
        let kind = v.get("kind").and_then(|k| k.as_str()).unwrap_or("picture").to_string();
        let r = match kind.as_str() {
            "picture" => serde_json::from_value(v).map(Op::Picture),
            "fill" => serde_json::from_value(v).map(Op::Fill),
            "caption" => serde_json::from_value(v).map(Op::Caption),
            "occluder" => serde_json::from_value(v).map(Op::Occluder),
            "text" => serde_json::from_value(v).map(Op::Text),
            "stroke" => serde_json::from_value(v).map(Op::Stroke),
            "path" => serde_json::from_value(v).map(Op::Path),
            other => return Err(D::Error::custom(format!("unknown op kind \"{other}\""))),
        };
        r.map_err(D::Error::custom)
    }
}

#[derive(Deserialize, Debug)]
pub struct Frame {
    pub frame: u32,
    pub ops: Vec<Op>,
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn an_op_with_no_kind_is_a_picture() {
        let f: Frame = serde_json::from_str(
            r##"{"frame":3,"tMs":100,"ops":[
              {"z":0,"layer":"video","component":"video","entry":0,"src":"a.mp4","srcTimeMs":100,"srcFrame":3,"alpha":false,
               "crop":{"x":0,"y":0,"w":1920,"h":1080},"dst":{"x":0,"y":0,"w":1920,"h":1080},"cornerRadius":{"rx":0,"ry":0},
               "opacity":1,"effects":[{"type":"grade","gain":[1,1,1],"black":0,"scale":1},
                 {"type":"blur","sigmaX":2,"sigmaY":0,"stage":"layer","group":"video:push"}]},
              {"kind":"fill","z":1,"layer":"l","component":"stack","entry":0,"dst":{"x":0,"y":0,"w":10,"h":10},
               "cornerRadius":{"rx":0,"ry":0},"color":"rgba(0,0,0,0.5)","opacity":1,
               "layers":[{"id":"stack:0","opacity":0.5},{"id":"stack:0:card:1","opacity":0.9}]},
              {"kind":"caption","z":7,"layer":"captions","component":"caption","entry":0,"page":0,
               "box":{"x":0,"y":505,"w":1920,"h":300},"maxWidth":1344,"maxFontSize":56,"longestWord":"hello",
               "fontFamily":"Montserrat","fontWeight":700,"lineHeight":1.25,"strokeRatio":0.12,"opacity":1,"scale":1,
               "translateY":0,"tokens":[{"text":"hello","color":"white","underline":{"color":"#A78BFA","shown":true}}]}]}"##,
        )
        .unwrap();
        assert_eq!(f.frame, 3);
        assert!(matches!(&f.ops[0], Op::Picture(p) if p.effects.len() == 2));
        assert!(matches!(&f.ops[1], Op::Fill(_)));
        assert!(f.ops[0].layers().is_empty());
        assert_eq!(f.ops[1].layers().iter().map(|l| l.id.as_str()).collect::<Vec<_>>(), ["stack:0", "stack:0:card:1"]);
        assert!(matches!(&f.ops[2], Op::Caption(c) if c.tokens.len() == 1 && c.bx.h == 300.0));
    }

    #[test]
    fn a_path_is_points_with_a_stroke_or_a_fill() {
        let f: Frame = serde_json::from_str(
            r##"{"frame":0,"tMs":0,"ops":[
              {"kind":"path","z":9,"layer":"l","component":"chart","entry":0,"points":[0,0,10,5,20,0],
               "stroke":{"color":"#A78BFA","width":6},"opacity":1,"layers":[{"id":"chart:l:0","opacity":0.5}]},
              {"kind":"path","z":9,"layer":"l","component":"chart","entry":0,"points":[0,0,10,5,10,20,0,20],"closed":true,
               "fill":{"color":"rgba(167,139,250,0.26)","gradient":{"y0":0,"y1":20,"color2":"rgba(167,139,250,0)"}},
               "blur":4,"opacity":1}]}"##,
        )
        .unwrap();
        let Op::Path(a) = &f.ops[0] else { panic!("not a path") };
        assert_eq!(a.points.len(), 6);
        assert!(a.stroke.is_some() && a.fill.is_none() && !a.closed);
        assert_eq!(f.ops[0].layers()[0].id, "chart:l:0");
        let Op::Path(b) = &f.ops[1] else { panic!("not a path") };
        assert!(b.closed && b.fill.as_ref().unwrap().gradient.is_some());
        assert_eq!(b.blur, Some(4.0));
    }

    #[test]
    fn an_occluder_is_its_picture_and_a_matte() {
        let f: Frame = serde_json::from_str(
            r##"{"frame":0,"tMs":0,"ops":[{"kind":"occluder","z":4,"layer":"pip","component":"pip","entry":2,
              "src":"head.mp4","srcTimeMs":1000,"srcFrame":30,"alpha":false,"crop":{"x":0,"y":0,"w":3840,"h":2160},
              "dst":{"x":1400,"y":800,"w":400,"h":225},"cornerRadius":{"rx":12,"ry":12},"opacity":0.5,"effects":[],
              "matte":{"name":"person","src":"a/h.person.0.mp4","srcTimeMs":16.667,"crop":{"x":0,"y":0,"w":1920,"h":1080}}}]}"##,
        )
        .unwrap();
        let Op::Occluder(o) = &f.ops[0] else { panic!("not an occluder") };
        assert_eq!(o.picture.src, "head.mp4");
        assert_eq!(o.picture.opacity, 0.5);
        assert_eq!(o.matte.src, "a/h.person.0.mp4");
        assert_eq!(o.matte.crop.w, 1920.0);
        assert!(!o.matte.still);
        assert!(f.ops[0].picture().is_some());
    }

    #[test]
    fn a_whips_ops_carry_a_smear() {
        let f: Frame = serde_json::from_str(
            r##"{"frame":0,"tMs":0,"ops":[{"z":0,"layer":"video","component":"video","entry":1,"src":"b.mp4",
              "srcTimeMs":0,"srcFrame":0,"alpha":false,"crop":{"x":0,"y":0,"w":1920,"h":1080},
              "dst":{"x":0,"y":0,"w":1920,"h":1080},"cornerRadius":{"rx":0,"ry":0},"opacity":1,
              "effects":[{"type":"smear","group":"video:smear","kind":"linear","samples":20,"dx":-400,"dy":0,"lift":0.2}]}]}"##,
        )
        .unwrap();
        let s = crate::smear::of(f.ops[0].picture().unwrap()).unwrap();
        assert_eq!((s.radial, s.samples, s.dx, s.lift), (false, 20, -400.0, 0.2));
    }

    #[test]
    fn a_photo_cards_occluder_has_a_still_matte() {
        let f: Frame = serde_json::from_str(
            r##"{"frame":0,"tMs":0,"ops":[{"kind":"occluder","z":8,"layer":"cards","component":"photo-card","entry":0,
              "src":"media/p.jpg","srcTimeMs":0,"srcFrame":0,"alpha":false,"still":true,"crop":{"x":0,"y":0,"w":1376,"h":768},
              "dst":{"x":-96,"y":-54,"w":2112,"h":1188},"cornerRadius":{"rx":0,"ry":0},"opacity":1,"effects":[],
              "layers":[{"id":"card-s1","opacity":0.5}],
              "matte":{"name":"person","src":"out/analysis/a.person.still.png","srcTimeMs":0,"crop":{"x":0,"y":0,"w":1376,"h":768},"still":true}}]}"##,
        )
        .unwrap();
        let Op::Occluder(o) = &f.ops[0] else { panic!("not an occluder") };
        assert!(o.matte.still && o.picture.still);
        assert_eq!(f.ops[0].layers()[0].opacity, 0.5);
        // a still matte is no decode demand: draw.rs reads it once, as a still picture (needs.rs)
        assert_eq!(crate::needs::frame_videos(&f, 1.0).count(), 0);
    }

    #[test]
    fn a_photo_cards_line_has_a_gradient() {
        let f: Frame = serde_json::from_str(
            r##"{"frame":0,"tMs":0,"ops":[{"kind":"text","z":8,"layer":"cards","component":"photo-card","entry":0,
              "font":"Montserrat-Black.ttf","size":200,"color":"#FFFFFF","glyphs":[40],"xs":[100],"y":500,"opacity":1,
              "gradient":{"color":"#B4B4B4","from":[0,360],"to":[0,500]}}]}"##,
        )
        .unwrap();
        let Op::Text(t) = &f.ops[0] else { panic!("not text") };
        let g = t.gradient.as_ref().unwrap();
        assert_eq!((g.color.as_str(), g.from, g.to), ("#B4B4B4", [0.0, 360.0], [0.0, 500.0]));
    }
}
