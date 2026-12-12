//! Source frames by media time. Each source file is read by ffmpeg subprocesses ("tracks"): one per place in the
//! file being played. A track streams raw planes forward from a seek point, with each frame's own timestamp, and is
//! asked for "the frame on screen at t": the last one whose presentation time is at or before t + PICK_LEAD_MS.
//!
//! Picking by timestamp, not by frame index, is what Remotion does (@remotion/media asks the file for the sample at
//! a time), and it is right for recordings that are not quite constant frame rate (a camera file with a few
//! dropped frames averages 29.967 fps: an index computed from that drifts by frames) and for files that start
//! after 0. The draw list's `srcFrame` is not used.
//!
//! With `--decode vt` (a Mac, the Metal backend) a track's frames come from VideoToolbox instead where `vt::gate`
//! allows, as pixel buffers Skia draws from directly; ffmpeg still demuxes. The frames and their timestamps are
//! the same ones, so everything here about picking a frame holds for both.
use anyhow::{anyhow, bail, Context, Result};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{sync_channel, Receiver};
use std::sync::Arc;
use std::time::Instant;

/// Remotion shows a frame about a millisecond before its timestamp (FRAME_PICK_LEAD_MS in evaluate.ts).
pub const PICK_LEAD_MS: f64 = 1.0;
/// A track this far behind the time wanted decodes forward to it; further (or ahead of it), ffmpeg is restarted
/// at the new time. A restart decodes from the keyframe before, which on a camera file can be seconds back.
const DECODE_THROUGH_MS: f64 = 3000.0;
/// Output frames a track may sit unused before its ffmpeg is stopped.
const IDLE_FRAMES: u64 = 45;

#[derive(Debug)]
pub struct Meta {
    pub path: String,
    pub width: i32,
    pub height: i32,
    pub alpha: bool,
    pub full_range: bool,
    pub bt601: bool,
    pub ten_bit: bool,
    /// what ffmpeg is asked to write
    pub out_pix_fmt: &'static str,
    /// the stream as the file has it (ffprobe's names): what `vt::gate` goes by
    pub codec: String,
    pub pix_fmt: String,
}

impl Meta {
    pub fn probe(path: &str, alpha: bool) -> Result<Meta> {
        let out = Command::new("ffprobe")
            .args(["-v", "error", "-select_streams", "v:0", "-show_entries"])
            .arg("stream=codec_name,width,height,pix_fmt,color_range,color_space")
            .args(["-of", "json", path])
            .output()
            .context("ffprobe not found")?;
        let v: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap_or_default();
        let s = &v["streams"][0];
        if s.is_null() {
            bail!("{path}: no video stream ({})", String::from_utf8_lossy(&out.stderr).trim());
        }
        let pix = s["pix_fmt"].as_str().unwrap_or("");
        let cs = s["color_space"].as_str().unwrap_or("");
        let (width, height) = (s["width"].as_i64().unwrap_or(0) as i32, s["height"].as_i64().unwrap_or(0) as i32);
        let rgb = pix.starts_with("rgb") || pix.starts_with("bgr") || pix.starts_with("gbr") || pix.starts_with("pal");
        let ten_bit = pix == "yuv420p10le" && !alpha;
        // The planes are taken as the file has them where that is 4:2:0 (8-bit, or 10-bit narrowed here: narrow());
        // anything else goes through swscale to 8-bit 4:2:0 first.
        let out_pix_fmt = if alpha {
            "yuva420p"
        } else if ten_bit {
            "yuv420p10le"
        } else if pix == "yuvj420p" {
            "yuvj420p"
        } else {
            "yuv420p"
        };
        Ok(Meta {
            path: path.into(),
            width,
            height,
            alpha,
            full_range: !rgb && (s["color_range"].as_str() == Some("pc") || pix.starts_with("yuvj")),
            // the file's own matrix; an untagged file is BT.709 from 720 lines up and BT.601 below, as Chrome reads it
            bt601: rgb || matches!(cs, "bt470bg" | "smpte170m") || (!matches!(cs, "bt709") && height < 720),
            ten_bit,
            out_pix_fmt,
            codec: s["codec_name"].as_str().unwrap_or("").into(),
            pix_fmt: pix.into(),
        })
    }
    fn chroma(&self) -> (usize, usize) {
        ((self.width as usize + 1) / 2, (self.height as usize + 1) / 2)
    }
    /// bytes of one frame as the renderer holds it: 8-bit Y, U, V[, A] planes, tightly packed
    pub fn plane_bytes(&self) -> usize {
        let (w, h) = (self.width as usize, self.height as usize);
        let (cw, ch) = self.chroma();
        w * h * if self.alpha { 2 } else { 1 } + 2 * cw * ch
    }
}

pub struct Frame {
    pub pts_ms: f64,
    /// planes (Meta::plane_bytes), or RGBA when the pool converts on the CPU; empty for a VideoToolbox frame
    pub data: Vec<u8>,
    /// a VideoToolbox frame: the pixel buffer the GPU draws from
    #[cfg(target_os = "macos")]
    pub surface: Option<crate::vt::Surface>,
}

impl Frame {
    fn planes(pts_ms: f64, data: Vec<u8>) -> Frame {
        Frame {
            pts_ms,
            data,
            #[cfg(target_os = "macos")]
            surface: None,
        }
    }
    /// The GPU reads the frame's own memory, so it must outlive the drawing (Pool::retired).
    fn on_gpu(&self) -> bool {
        #[cfg(target_os = "macos")]
        return self.surface.is_some();
        #[cfg(not(target_os = "macos"))]
        false
    }
}

/// Which decoder a file's tracks use (`--decode`).
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Decode {
    Ffmpeg,
    Vt,
}

/// Chrome cuts a 10-bit sample to 8 bits by dropping the low two bits; rounding (what swscale does) leaves the
/// picture about a level too bright. Little-endian samples in, bytes out.
pub fn narrow(src: &[u8]) -> Vec<u8> {
    let mut out = vec![0u8; src.len() / 2];
    for (o, c) in out.iter_mut().zip(src.chunks_exact(2)) {
        *o = (c[0] >> 2) | (c[1] << 6);
    }
    out
}

/// Planes to straight-alpha RGBA on the CPU (the raster backend), by the file's own matrix and range. Chroma is
/// taken from the nearest sample.
pub fn planes_to_rgba(m: &Meta, p: &[u8]) -> Vec<u8> {
    let (w, h) = (m.width as usize, m.height as usize);
    let (cw, ch) = m.chroma();
    let (y_pl, rest) = p.split_at(w * h);
    let (u_pl, rest) = rest.split_at(cw * ch);
    let (v_pl, a_pl) = rest.split_at(cw * ch);
    let (kr, kb) = if m.bt601 { (0.299f32, 0.114f32) } else { (0.2126, 0.0722) };
    let kg = 1.0 - kr - kb;
    let (y_off, y_scale, c_scale) = if m.full_range { (0.0, 1.0, 1.0) } else { (16.0, 255.0 / 219.0, 255.0 / 224.0) };
    let (rv, bu) = (2.0 * (1.0 - kr) * c_scale, 2.0 * (1.0 - kb) * c_scale);
    let (gu, gv) = (-bu * kb / kg, -rv * kr / kg);
    let mut out = vec![255u8; w * h * 4];
    for row in 0..h {
        let (yr, cr) = (row * w, (row / 2) * cw);
        let o = &mut out[row * w * 4..(row + 1) * w * 4];
        for x in 0..w {
            let y = (y_pl[yr + x] as f32 - y_off) * y_scale;
            let u = u_pl[cr + x / 2] as f32 - 128.0;
            let v = v_pl[cr + x / 2] as f32 - 128.0;
            // truncated, as the 8-bit path in Chrome ends
            o[x * 4] = (y + rv * v).clamp(0.0, 255.0) as u8;
            o[x * 4 + 1] = (y + gu * u + gv * v).clamp(0.0, 255.0) as u8;
            o[x * 4 + 2] = (y + bu * u).clamp(0.0, 255.0) as u8;
            if m.alpha {
                o[x * 4 + 3] = a_pl[yr + x];
            }
        }
    }
    out
}

fn spawn_ffmpeg(m: &Meta, ss: f64) -> Result<Child> {
    let mut c = Command::new("ffmpeg");
    c.args(["-hide_banner", "-nostats", "-nostdin", "-loglevel", "info"]);
    if m.alpha {
        c.args(["-c:v", "libvpx-vp9"]); // ffmpeg's own vp9 decoder drops the alpha plane
    }
    // -ss before -i: decode from the keyframe before and drop the frames before the time. -copyts keeps the
    // file's timestamps on what comes out, which showinfo then reports frame by frame.
    if ss > 0.0 {
        c.args(["-ss", &format!("{ss:.6}")]);
    }
    c.args(["-copyts", "-i", &m.path, "-map", "0:v:0", "-an", "-sn", "-fps_mode", "passthrough"]);
    c.args(["-vf", "showinfo=checksum=0", "-f", "rawvideo", "-pix_fmt", m.out_pix_fmt, "-"]);
    c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    c.spawn().context("ffmpeg not found")
}

/// showinfo's lines on ffmpeg's stderr: the filter's time base once, then each frame's pts in it. Anything else
/// ffmpeg says that looks like an error is passed on.
fn parse_showinfo(stderr: impl Read, tx: std::sync::mpsc::Sender<f64>, name: String) {
    let mut tb = 0.0f64;
    for line in BufReader::new(stderr).lines().map_while(|l| l.ok()) {
        if line.contains("Parsed_showinfo") {
            if let Some(i) = line.find("in time_base: ") {
                let r = line[i + 14..].split(',').next().unwrap_or("");
                let mut p = r.trim().split('/').map(|x| x.parse::<f64>().unwrap_or(0.0));
                let (a, b) = (p.next().unwrap_or(0.0), p.next().unwrap_or(1.0));
                tb = a / b * 1000.0;
            } else if let Some(i) = line.find(" pts:") {
                let v = line[i + 5..].split_whitespace().next().and_then(|x| x.parse::<i64>().ok());
                // a frame with no timestamp sorts as "now": the caller shows it when it comes
                if tx.send(v.map(|p| p as f64 * tb).unwrap_or(f64::NEG_INFINITY)).is_err() {
                    return;
                }
            }
        } else if line.trim_start().starts_with("Input #") || line.contains("non monotonically increasing dts") {
            // the banner names the file, whose name may say "error"; and an alpha WebM's second stream repeats a
            // timestamp, which the muxer notes on every frame and which changes nothing we read
        } else if line.contains("rror") || line.contains("nvalid") || line.contains("o such file") {
            eprintln!("ffmpeg ({name}): {line}");
        }
    }
}

struct Track {
    id: u64,
    src: String,
    meta: Arc<Meta>,
    rx: Receiver<Frame>,
    /// the seek the stream started from, s (0: the file's first frame is the stream's first)
    ss: f64,
    cur: Option<Frame>,
    next: Option<Frame>,
    eof: bool,
    /// bumps when `cur` changes: what an uploaded picture is cached by
    serial: u64,
    used: u64,
}

impl Track {
    fn new(id: u64, src: &str, meta: Arc<Meta>, rx: Receiver<Frame>, ss: f64) -> Track {
        Track { id, src: src.into(), meta, rx, ss, cur: None, next: None, eof: false, serial: 0, used: 0 }
    }

    /// A track decoded by VideoToolbox. Fails when it will not open the stream.
    #[cfg(target_os = "macos")]
    fn start_vt(id: u64, src: &str, meta: Arc<Meta>, info: Arc<crate::vt::Info>, ss: f64) -> Result<(Track, bool)> {
        let (tx, rx) = sync_channel::<Frame>(2);
        let hardware = crate::vt::stream::start(meta.clone(), info, ss, tx)?;
        Ok((Track::new(id, src, meta, rx, ss), hardware))
    }

    fn start(id: u64, src: &str, meta: Arc<Meta>, ss: f64, rgba: bool) -> Result<Track> {
        let mut child = spawn_ffmpeg(&meta, ss)?;
        let (ptx, prx) = std::sync::mpsc::channel::<f64>();
        let stderr = child.stderr.take().unwrap();
        let name = src.to_string();
        std::thread::spawn(move || parse_showinfo(stderr, ptx, name));
        let (tx, rx) = sync_channel::<Frame>(2);
        let m = meta.clone();
        std::thread::spawn(move || {
            let mut out = child.stdout.take().unwrap();
            let n = m.plane_bytes() * if m.ten_bit { 2 } else { 1 };
            loop {
                let mut buf = vec![0u8; n];
                if out.read_exact(&mut buf).is_err() {
                    break;
                }
                let Ok(pts_ms) = prx.recv() else { break };
                if m.ten_bit {
                    buf = narrow(&buf);
                }
                if rgba {
                    buf = planes_to_rgba(&m, &buf);
                }
                if tx.send(Frame::planes(pts_ms, buf)).is_err() {
                    break; // the track was dropped: stop ffmpeg
                }
            }
            let _ = child.kill();
            let _ = child.wait();
        });
        Ok(Track::new(id, src, meta, rx, ss))
    }

    fn pull(&mut self) {
        if self.next.is_none() && !self.eof {
            match self.rx.recv() {
                Ok(f) => self.next = Some(f),
                Err(_) => self.eof = true,
            }
        }
    }

    /// Move forward until `cur` is the frame on screen at `target` (ms, the lead already added). Frames the GPU
    /// may still be drawing from go to `retired` instead of being freed.
    fn advance(&mut self, target: f64, retired: &mut Vec<Frame>) {
        loop {
            if self.cur.is_none() {
                self.pull();
                self.cur = self.next.take();
                self.serial += 1;
                if self.cur.is_none() {
                    return;
                }
            }
            self.pull();
            match &self.next {
                Some(n) if n.pts_ms <= target => {
                    retired.extend(self.cur.take().filter(Frame::on_gpu));
                    self.cur = self.next.take();
                    self.serial += 1;
                }
                _ => return,
            }
        }
    }

    /// `cur` is the frame for `target`, as far as has been read (advance() reads one ahead, so after it this is exact).
    fn shows(&self, target: f64) -> bool {
        let Some(c) = &self.cur else { return false };
        let after = match &self.next {
            Some(n) => n.pts_ms > target,
            None => self.eof,
        };
        // before the file's first frame, the first frame shows
        after && (c.pts_ms <= target || self.ss <= 0.0 && self.serial == 1)
    }

    /// The stream can reach `target` by decoding forward a little.
    fn reaches(&self, target: f64) -> bool {
        matches!(&self.cur, Some(c) if c.pts_ms <= target && target - c.pts_ms <= DECODE_THROUGH_MS)
    }
}

#[derive(Default, Debug)]
pub struct Stats {
    /// tracks started, by either decoder
    pub starts: u64,
    /// of those, by VideoToolbox
    pub vt_starts: u64,
    pub wait_s: f64,
    pub peak_tracks: usize,
}

/// What a picture op is drawn from this frame.
#[derive(Clone)]
pub struct Shown {
    pub track: u64,
    pub serial: u64,
    pub meta: Arc<Meta>,
}

pub struct Pool {
    public: String,
    rgba: bool,
    metas: HashMap<String, Arc<Meta>>,
    tracks: Vec<Track>,
    next_id: u64,
    frame_no: u64,
    pub stats: Stats,
    decode: Decode,
    /// per file under `--decode vt`: what a session needs, or None once it is known to be ffmpeg's
    #[cfg(target_os = "macos")]
    vt: HashMap<String, Option<Arc<crate::vt::Info>>>,
    #[cfg(target_os = "macos")]
    vt_said: std::collections::HashSet<String>,
    /// VideoToolbox frames no longer shown, with the output frame they were let go at. The GPU may not have
    /// finished drawing from their memory, which the decoder reuses as soon as it is freed.
    retired: Vec<(u64, Frame)>,
}

/// Output frames a VideoToolbox frame is kept for after it was last shown.
const RETIRE_FRAMES: u64 = 2;

impl Pool {
    /// `rgba`: hand out RGBA frames converted on the decoder threads (the raster backend) instead of planes.
    pub fn new(public: &str, rgba: bool) -> Pool {
        Pool {
            public: public.into(),
            rgba,
            metas: HashMap::new(),
            tracks: vec![],
            next_id: 1,
            frame_no: 0,
            stats: Stats::default(),
            decode: Decode::Ffmpeg,
            #[cfg(target_os = "macos")]
            vt: HashMap::new(),
            #[cfg(target_os = "macos")]
            vt_said: Default::default(),
            retired: vec![],
        }
    }

    /// `--decode`: "ffmpeg" (the default), or "vt" for VideoToolbox where it can be used (a Mac, frames kept on
    /// the GPU, a stream `vt::gate` lets through); every other stream is still ffmpeg's.
    pub fn set_decode(&mut self, name: &str) -> Result<()> {
        self.decode = match name {
            "ffmpeg" => Decode::Ffmpeg,
            "vt" if cfg!(target_os = "macos") && !self.rgba => Decode::Vt,
            "vt" => {
                eprintln!("⚠ --decode vt needs the Metal backend; decoding with ffmpeg");
                Decode::Ffmpeg
            }
            other => bail!("no \"{other}\" decoder (ffmpeg, vt)"),
        };
        Ok(())
    }

    pub fn decode(&self) -> Decode {
        self.decode
    }

    /// What VideoToolbox needs for `src`, or None when the file is ffmpeg's (said once, with the reason).
    #[cfg(target_os = "macos")]
    fn vt_info(&mut self, src: &str, meta: &Meta) -> Option<Arc<crate::vt::Info>> {
        if self.decode != Decode::Vt {
            return None;
        }
        if let Some(i) = self.vt.get(src) {
            return i.clone();
        }
        let info = match crate::vt::Info::probe(meta) {
            Ok(i) => Some(Arc::new(i)),
            Err(e) => {
                eprintln!("decode: {src}: ffmpeg ({e:#})");
                None
            }
        };
        self.vt.insert(src.into(), info.clone());
        info
    }

    /// One track at `ss`, from VideoToolbox when the file is its, else from ffmpeg.
    fn track(&mut self, id: u64, src: &str, meta: Arc<Meta>, ss: f64) -> Result<Track> {
        #[cfg(target_os = "macos")]
        if let Some(info) = self.vt_info(src, &meta) {
            match Track::start_vt(id, src, meta.clone(), info, ss) {
                Ok((t, hardware)) => {
                    if self.vt_said.insert(src.into()) {
                        eprintln!(
                            "decode: {src}: VideoToolbox ({})",
                            if hardware { "hardware" } else { "Apple's software decoder" }
                        );
                    }
                    self.stats.vt_starts += 1;
                    return Ok(t);
                }
                Err(e) => {
                    eprintln!("⚠ decode: {src}: VideoToolbox would not open it ({e:#}); ffmpeg");
                    self.vt.insert(src.into(), None);
                }
            }
        }
        Track::start(id, src, meta, ss, self.rgba)
    }

    pub fn path(&self, src: &str) -> String {
        if src.starts_with('/') {
            src.to_string()
        } else {
            format!("{}/{}", self.public, src)
        }
    }

    pub fn meta(&mut self, src: &str, alpha: bool) -> Result<Arc<Meta>> {
        if let Some(m) = self.metas.get(src) {
            return Ok(m.clone());
        }
        let m = Arc::new(Meta::probe(&self.path(src), alpha)?);
        self.metas.insert(src.into(), m.clone());
        Ok(m)
    }

    fn start(&mut self, src: &str, alpha: bool, target: f64) -> Result<Track> {
        let meta = self.meta(src, alpha)?;
        // Start a little before the time, so the frame on screen at it (which began earlier) is in the stream; when
        // the stream still opens after the time (a file with long frames), start further back.
        for back in [0.1, 2.0, 15.0, f64::INFINITY] {
            let ss = (target / 1000.0 - back).max(0.0);
            self.stats.starts += 1;
            let id = self.next_id;
            self.next_id += 1;
            let mut t = self.track(id, src, meta.clone(), ss)?;
            t.advance(target, &mut vec![]);
            match &t.cur {
                None if ss <= 0.0 => bail!("{src}: no frames decoded"),
                // past the file's end: the last frame holds, and it is further back
                None => continue,
                Some(c) if c.pts_ms > target && ss > 0.0 => continue,
                Some(_) => return Ok(t),
            }
        }
        Err(anyhow!("{src}: no frame at {target} ms"))
    }

    /// The frames one output frame shows: for each (src, alpha, media time ms), the track holding the frame. Demands
    /// are matched to the tracks already at (or just behind) their times first; what is left restarts an idle
    /// track of the same file or starts a new one.
    pub fn resolve(&mut self, demands: &[(String, bool, f64)]) -> Result<Vec<Shown>> {
        self.frame_no += 1;
        let now = self.frame_no;
        let t0 = Instant::now();
        let mut out: Vec<Option<usize>> = vec![None; demands.len()];
        for (i, (src, _, t)) in demands.iter().enumerate() {
            let target = t + PICK_LEAD_MS;
            // a track another op has already brought to this frame
            if let Some(k) = self.tracks.iter().position(|tr| &tr.src == src && tr.used == now && tr.shows(target)) {
                out[i] = Some(k);
                continue;
            }
            let best = self
                .tracks
                .iter()
                .enumerate()
                .filter(|(_, tr)| &tr.src == src && tr.used != now && (tr.shows(target) || tr.reaches(target)))
                .min_by(|a, b| {
                    let d = |tr: &Track| target - tr.cur.as_ref().map(|c| c.pts_ms).unwrap_or(0.0);
                    d(a.1).total_cmp(&d(b.1))
                })
                .map(|(k, _)| k);
            if let Some(k) = best {
                let tr = &mut self.tracks[k];
                let mut gone = vec![];
                tr.advance(target, &mut gone);
                tr.used = now;
                self.retired.extend(gone.into_iter().map(|f| (now, f)));
                out[i] = Some(k);
            }
        }
        for (i, (src, alpha, t)) in demands.iter().enumerate() {
            if out[i].is_some() {
                continue;
            }
            let target = t + PICK_LEAD_MS;
            // an earlier restart in this pass may already hold it
            if let Some(k) = self.tracks.iter().position(|tr| &tr.src == src && tr.used == now && tr.shows(target)) {
                out[i] = Some(k);
                continue;
            }
            let mut fresh = self.start(src, *alpha, target)?;
            fresh.used = now;
            // take the place of the same file's least recently used idle track (a seam: the old position is done with)
            let idle = self
                .tracks
                .iter()
                .enumerate()
                .filter(|(_, tr)| &tr.src == src && tr.used != now)
                .min_by_key(|(_, tr)| tr.used)
                .map(|(k, _)| k);
            match idle {
                Some(k) => {
                    let old = std::mem::replace(&mut self.tracks[k], fresh);
                    self.retired.extend(old.cur.filter(Frame::on_gpu).map(|f| (now, f)));
                    out[i] = Some(k);
                }
                None => {
                    self.tracks.push(fresh);
                    out[i] = Some(self.tracks.len() - 1);
                }
            }
        }
        let shown: Vec<Shown> = out
            .iter()
            .map(|k| {
                let tr = &self.tracks[k.unwrap()];
                Shown { track: tr.id, serial: tr.serial, meta: tr.meta.clone() }
            })
            .collect();
        self.stats.peak_tracks = self.stats.peak_tracks.max(self.tracks.len());
        for tr in self.tracks.iter_mut().filter(|tr| now - tr.used > IDLE_FRAMES) {
            self.retired.extend(tr.cur.take().filter(Frame::on_gpu).map(|f| (now, f)));
        }
        self.tracks.retain(|tr| now - tr.used <= IDLE_FRAMES);
        self.retired.retain(|(at, _)| now - at <= RETIRE_FRAMES);
        self.stats.wait_s += t0.elapsed().as_secs_f64();
        Ok(shown)
    }

    /// A track's current frame as an image: planes uploaded (or RGBA, on the CPU), or a VideoToolbox frame's own
    /// textures. `mips`: it will be drawn well under its size.
    pub fn picture(&self, backend: &mut crate::gpu::Backend, s: &Shown, mips: bool) -> Option<skia_safe::Image> {
        let f = self.tracks.iter().find(|t| t.id == s.track)?.cur.as_ref()?;
        #[cfg(target_os = "macos")]
        if let Some(surface) = &f.surface {
            return backend.picture_vt(&s.meta, surface, mips);
        }
        backend.picture(&s.meta, &f.data, mips)
    }

    pub fn live_tracks(&self) -> Vec<u64> {
        self.tracks.iter().map(|t| t.id).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn narrow_truncates() {
        // 10-bit 1023 → 255, 514 (0x202) → 128, 3 → 0 (rounding would give 1)
        let src: Vec<u8> = [1023u16, 514, 3].iter().flat_map(|v| v.to_le_bytes()).collect();
        assert_eq!(narrow(&src), vec![255, 128, 0]);
    }
    #[test]
    fn full_range_bt601_grey_and_red() {
        let m = Meta {
            path: String::new(),
            width: 2,
            height: 2,
            alpha: false,
            full_range: true,
            bt601: true,
            ten_bit: false,
            out_pix_fmt: "yuvj420p",
            codec: "h264".into(),
            pix_fmt: "yuvj420p".into(),
        };
        // Y=76 U=85 V=255 is pure red in JPEG's matrix
        let rgba = planes_to_rgba(&m, &[76, 76, 128, 128, 85, 255]);
        assert!(rgba[0] >= 253 && rgba[1] <= 1 && rgba[2] <= 1, "{:?}", &rgba[..4]);
        let grey = planes_to_rgba(&m, &[128, 128, 128, 128, 128, 128]);
        assert_eq!(&grey[..4], &[128, 128, 128, 255]);
    }
}
