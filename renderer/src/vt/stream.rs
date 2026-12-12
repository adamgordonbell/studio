//! One track's frames from VideoToolbox. ffmpeg only demuxes: `-c copy` writes the stream's samples as the
//! container holds them to a pipe, and its `showinfo` bitstream filter reports each one's size and timestamps on
//! stderr (the same arrangement as the ffmpeg decoder's planes and `showinfo` lines). A decoder thread cuts the
//! pipe into samples, decodes each, and sends the frames on in presentation order.
use super::session::{register_supplemental, Config, Session};
use super::{Codec, Info, Surface, NV12_FULL, NV12_VIDEO, P010_FULL, P010_VIDEO};
use crate::decode::{Frame, Meta};
use anyhow::{bail, Context, Result};
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read};
use std::process::{Command, Stdio};
use std::sync::mpsc::SyncSender;
use std::sync::Arc;

/// One sample as showinfo reports it, in the stream's time base.
struct Packet {
    size: usize,
    pts: Option<i64>,
    dts: Option<i64>,
}

fn field(line: &str, name: &str) -> Option<i64> {
    let i = line.find(name)? + name.len();
    line[i..].split_whitespace().next()?.parse().ok()
}

/// "[showinfo @ 0x…] n: 0 size: 31372 pts:1227264 pt:79.9 dts:1227264 dt:79.9 ds:512 …"
fn parse(line: &str) -> Option<Packet> {
    if !line.starts_with("[showinfo") {
        return None;
    }
    Some(Packet { size: field(line, " size:")? as usize, pts: field(line, " pts:"), dts: field(line, " dts:") })
}

/// Frames come out of the session in decode order. A frame is next in presentation order once a sample has gone
/// in whose decode time is at or past its timestamp: every later sample is presented after its own decode time.
/// Without decode times, 16 frames are held (the deepest reordering H.264 and HEVC allow).
const HOLD_UNTIMED: usize = 16;

fn session(m: &Meta, info: &Info) -> Result<Session> {
    let (codec, atom) = match info.codec {
        Codec::H264 => (*b"avc1", "avcC"),
        Codec::Hevc => (*b"hvc1", "hvcC"),
        Codec::Vp9 => {
            if !register_supplemental(b"vp09") {
                bail!("no VP9 hardware decoder on this Mac");
            }
            (*b"vp09", "vpcC")
        }
    };
    let format = match (m.pix_fmt.as_str() == "yuv420p10le", m.full_range) {
        (false, false) => NV12_VIDEO,
        (false, true) => NV12_FULL,
        (true, false) => P010_VIDEO,
        (true, true) => P010_FULL,
    };
    let c = Config {
        codec,
        atom,
        extradata: &info.extradata,
        width: m.width,
        height: m.height,
        full_range: m.full_range,
        format,
    };
    Session::new(&c)
}

/// Start decoding `m` from the keyframe before `ss` (seconds); frames from `ss` on go to `tx`. Fails, before
/// anything is started, when VideoToolbox will not open the stream: the caller falls back to ffmpeg.
pub fn start(m: Arc<Meta>, info: Arc<Info>, ss: f64, tx: SyncSender<Frame>) -> Result<bool> {
    let session = session(&m, &info)?;
    let hardware = session.hardware;
    let mut c = Command::new("ffmpeg");
    c.args(["-hide_banner", "-nostats", "-nostdin", "-loglevel", "info"]);
    if ss > 0.0 {
        c.args(["-ss", &format!("{ss:.6}")]);
    }
    // -copypriorss: keep the samples between the keyframe and the time (a copy otherwise drops them, and the
    // frames after them could not be decoded)
    c.args(["-copyts", "-i", &m.path, "-map", "0:v:0", "-an", "-sn", "-c", "copy", "-copypriorss", "1"]);
    c.args(["-bsf:v", "showinfo", "-f", "data", "-"]);
    c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = c.spawn().context("ffmpeg not found")?;
    let stderr = child.stderr.take().unwrap();
    let (ptx, prx) = std::sync::mpsc::channel::<Packet>();
    let name = m.path.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(|l| l.ok()) {
            if let Some(p) = parse(&line) {
                if ptx.send(p).is_err() {
                    return;
                }
            } else if line.contains("rror") || line.contains("nvalid") || line.contains("o such file") {
                eprintln!("ffmpeg ({name}): {line}");
            }
        }
    });
    std::thread::spawn(move || {
        let mut out = child.stdout.take().unwrap();
        // ffmpeg's -ss drops what is before it to the microsecond; so does this
        let from_us = (ss * 1e6).round() as i64;
        let mut held: BTreeMap<i64, Surface> = BTreeMap::new();
        let mut buf = Vec::new();
        let mut failed = 0u64;
        let mut fail = |what: &str, code: i32| {
            if failed == 0 {
                eprintln!("⚠ VideoToolbox ({}): {what} failed ({code}); frames are missing", m.path);
            }
            failed += 1;
        };
        let send = |pts: i64, s: Surface| -> bool {
            let pts_ms = pts as f64 * info.tb_ms;
            if ss > 0.0 && ((pts_ms * 1000.0).round() as i64) < from_us {
                return true;
            }
            tx.send(Frame { pts_ms, data: Vec::new(), surface: Some(s) }).is_ok()
        };
        'read: while let Ok(p) = prx.recv() {
            buf.resize(p.size, 0);
            if out.read_exact(&mut buf).is_err() {
                break;
            }
            let Some(pts) = p.pts.or(p.dts) else { continue };
            let r = session.decode(&buf, pts);
            if r != 0 {
                fail("a decode call", r);
            }
            for (tag, pb, status) in session.take() {
                match pb {
                    Some(pb) => drop(held.insert(tag, Surface::new(pb))),
                    None => fail("a frame", status),
                }
            }
            loop {
                let ready = match (held.first_key_value(), p.dts) {
                    (Some((first, _)), Some(dts)) => *first <= dts,
                    (Some(_), None) => held.len() > HOLD_UNTIMED,
                    (None, _) => false,
                };
                if !ready {
                    break;
                }
                let (pts, s) = held.pop_first().unwrap();
                if !send(pts, s) {
                    break 'read; // the track was dropped
                }
            }
        }
        while let Some((pts, s)) = held.pop_first() {
            if !send(pts, s) {
                break;
            }
        }
        let _ = child.kill();
        let _ = child.wait();
    });
    Ok(hardware)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn showinfo_line() {
        let p = parse("[showinfo @ 0x7f87e9904080] n:      0 size:  31372 pts:1227264 pt:79.9 dts:1227200 dt:79.9 ds:512 d:0.0333333 adler32:0x9a6adc1c").unwrap();
        assert_eq!((p.size, p.pts, p.dts), (31372, Some(1227264), Some(1227200)));
        let p = parse("[showinfo @ 0x1] n: 3 size: 10 pts:NOPTS pt:NOPTS dts:-512 dt:-0.03 ds:512").unwrap();
        assert_eq!((p.size, p.pts, p.dts), (10, None, Some(-512)));
        assert!(parse("Stream #0:0 -> #0:0 (copy)").is_none());
    }
}
