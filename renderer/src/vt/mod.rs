//! VideoToolbox decode (`--decode vt`): the Mac's hardware decoder, with each frame handed to Skia as the Metal
//! textures of its IOSurface, so a decoded frame is never copied to or from the CPU.
//!
//! - `gate`: which streams VideoToolbox is offered. The rest stay with ffmpeg.
//! - `stream`: ffmpeg demuxes (`-c copy`) and a `VTDecompressionSession` decodes; frames go to the track in
//!   presentation order with the file's own timestamps, exactly as the ffmpeg decoder's do.
//! - `session`: the session itself.
//! - `skia`: a decoded buffer as a Skia image.
//!
//! VideoToolbox does not say when it is wrong: both faults the gates are for returned success and wrong pictures
//! (~/sandbox/studio-next/spikes/vt/REPORT.md). A new kind of source is checked against ffmpeg before it is let
//! through `gate`.
use crate::decode::Meta;
use anyhow::{anyhow, bail, Context, Result};
use objc2_core_foundation::CFRetained;
use objc2_core_video::CVPixelBuffer;
use std::any::Any;
use std::process::Command;
use std::sync::Mutex;

pub mod session;
pub mod skia;
pub mod stream;

/// CVPixelBuffer formats: two planes, 4:2:0, 8-bit (video and full range) and 10-bit in 16 (the same).
pub const NV12_VIDEO: u32 = u32::from_be_bytes(*b"420v");
pub const NV12_FULL: u32 = u32::from_be_bytes(*b"420f");
pub const P010_VIDEO: u32 = u32::from_be_bytes(*b"x420");
pub const P010_FULL: u32 = u32::from_be_bytes(*b"xf20");

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Codec {
    H264,
    Hevc,
    Vp9,
}

/// Whether VideoToolbox is offered a stream, or why not.
///
/// - H.264 above 8 bits: VideoToolbox takes it, reports hardware decode and no error, and returns wrong pictures
///   (brighter, tinted). Software only.
/// - Alpha (VP9 in WebM): the alpha picture is a second stream in each packet's side data, which the packet pipe
///   here does not carry. ffmpeg (libvpx) for now.
/// - Anything but 4:2:0: the planes are wrapped as NV12 or P010.
pub fn gate(codec: &str, pix_fmt: &str, alpha: bool) -> Result<Codec, &'static str> {
    if alpha {
        return Err("alpha is decoded by ffmpeg");
    }
    let bits = match pix_fmt {
        "yuv420p" | "yuvj420p" => 8,
        "yuv420p10le" => 10,
        _ => return Err("not 8- or 10-bit 4:2:0"),
    };
    match (codec, bits) {
        ("h264", 8) => Ok(Codec::H264),
        ("h264", _) => Err("VideoToolbox decodes H.264 above 8 bits wrongly"),
        ("hevc", _) => Ok(Codec::Hevc),
        ("vp9", 8) => Ok(Codec::Vp9),
        ("vp9", _) => Err("10-bit VP9 is not checked against ffmpeg"),
        _ => Err("not a codec VideoToolbox is used for"),
    }
}

/// What a session needs beyond `Meta`, read once per file.
pub struct Info {
    pub codec: Codec,
    /// avcC or hvcC from the container; built here for VP9
    pub extradata: Vec<u8>,
    /// ms per tick of the stream's time base
    pub tb_ms: f64,
}

impl Info {
    pub fn probe(m: &Meta) -> Result<Info> {
        let codec = gate(&m.codec, &m.pix_fmt, m.alpha).map_err(|e| anyhow!("{e}"))?;
        let out = Command::new("ffprobe")
            .args(["-v", "error", "-select_streams", "v:0", "-show_entries"])
            .args(["stream=time_base,profile,extradata", "-show_data", "-of", "json", &m.path])
            .output()
            .context("ffprobe not found")?;
        let v: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap_or_default();
        let s = &v["streams"][0];
        let mut tb = s["time_base"].as_str().unwrap_or("").split('/').map(|x| x.parse::<f64>().unwrap_or(0.0));
        let (num, den) = (tb.next().unwrap_or(0.0), tb.next().unwrap_or(0.0));
        if num <= 0.0 || den <= 0.0 {
            bail!("no time base");
        }
        let extradata = match codec {
            Codec::Vp9 => vpcc(m, s["profile"].as_str().unwrap_or("")),
            _ => unhex(s["extradata"].as_str().unwrap_or("")),
        };
        // an Annex B stream (a .ts, a raw .h264) has start codes here, not a configuration box
        if extradata.len() < 7 || (codec != Codec::Vp9 && extradata[0] != 1) {
            bail!("no avcC/hvcC configuration in the container");
        }
        Ok(Info { codec, extradata, tb_ms: num / den * 1000.0 })
    }
}

/// ffprobe -show_data prints bytes as a hex dump: "00000000: 0164 0028 ffe1 001f ...  .d.(....".
fn unhex(dump: &str) -> Vec<u8> {
    let mut out = Vec::new();
    for line in dump.lines() {
        let Some((_, rest)) = line.split_once(": ") else { continue };
        // eight groups of four digits; the text column follows two spaces
        let hex = rest.split("  ").next().unwrap_or("");
        for g in hex.split_whitespace() {
            for i in (0..g.len()).step_by(2) {
                if let Some(b) = g.get(i..i + 2).and_then(|h| u8::from_str_radix(h, 16).ok()) {
                    out.push(b);
                }
            }
        }
    }
    out
}

/// A WebM has no vpcC box, so one is written: version 1, profile, level, 8-bit 4:2:0, range, and BT.709 or
/// BT.601 for primaries, transfer and matrix.
fn vpcc(m: &Meta, profile: &str) -> Vec<u8> {
    let profile = profile.trim_start_matches("Profile ").parse::<u8>().unwrap_or(0);
    let level = if m.height > 1088 || m.width > 2048 { 50 } else { 40 };
    let c = if m.bt601 { 6 } else { 1 };
    vec![1, 0, 0, 0, profile, level, (8 << 4) | (1 << 1) | m.full_range as u8, c, c, c, 0, 0]
}

/// A decoded frame: the pixel buffer, and whatever the render thread has made from it (plane textures, the
/// surfaces of a conversion pass), which must not outlive it or be let go before the GPU has drawn from them.
pub struct Surface {
    pub pb: CFRetained<CVPixelBuffer>,
    held: Mutex<Vec<Box<dyn Any>>>,
}
// The buffer is made on a decoder thread and moved to the render thread once. `held` is filled and emptied on
// the render thread only: a frame that never left the decoder thread has nothing in it.
unsafe impl Send for Surface {}

impl Surface {
    pub fn new(pb: CFRetained<CVPixelBuffer>) -> Surface {
        Surface { pb, held: Mutex::new(Vec::new()) }
    }
    pub fn hold(&self, what: impl Any) {
        self.held.lock().unwrap().push(Box::new(what));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn gates() {
        assert_eq!(gate("h264", "yuvj420p", false), Ok(Codec::H264));
        assert_eq!(gate("hevc", "yuv420p10le", false), Ok(Codec::Hevc));
        assert_eq!(gate("vp9", "yuv420p", false), Ok(Codec::Vp9));
        // the three that must not reach VideoToolbox
        assert!(gate("h264", "yuv420p10le", false).is_err());
        assert!(gate("vp9", "yuv420p", true).is_err());
        assert!(gate("h264", "yuv422p", false).is_err());
        assert!(gate("prores", "yuv422p10le", false).is_err());
    }
    #[test]
    fn hex_dump() {
        let d = "\n00000000: 0164 0028 ffe1 001f 6764 0028 acb4 03c0  .d.(....gd.(....\n00000010: f8f8 00                                  ...\n";
        assert_eq!(
            unhex(d),
            vec![1, 0x64, 0, 0x28, 0xff, 0xe1, 0, 0x1f, 0x67, 0x64, 0, 0x28, 0xac, 0xb4, 3, 0xc0, 0xf8, 0xf8, 0]
        );
    }
}
