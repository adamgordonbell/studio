//! The output: one ffmpeg that takes the frames on a pipe and the composition's sounds as files, and writes the
//! video the way Studio's Remotion path does (src/render/remotion.ts): x264 CRF 14, full-range BT.601 4:2:0,
//! AAC 320k, faststart.
use crate::drawlist::AudioTrack;
use anyhow::{bail, Context, Result};
use std::io::Write;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::sync::Arc;

pub struct VideoSpec<'a> {
    pub out: &'a str,
    /// x264 (the render), lossless (x264 RGB qp 0, for comparing pixels), vt (VideoToolbox H.264: fast, not CRF)
    pub kind: &'a str,
    pub crf: u32,
    pub w: i32,
    pub h: i32,
    pub fps: f64,
}

/// The sounds of the window being rendered.
pub struct AudioSpec<'a> {
    pub tracks: &'a [AudioTrack],
    /// resolves a track's src to a file
    pub path: &'a dyn Fn(&str) -> String,
    /// the window on the composition clock, ms
    pub from_ms: f64,
    pub to_ms: f64,
}

fn channels(path: &str) -> u32 {
    let out = Command::new("ffprobe")
        .args(["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=channels", "-of", "csv=p=0", path])
        .output();
    out.ok().and_then(|o| String::from_utf8_lossy(&o.stdout).trim().parse().ok()).unwrap_or(2)
}

/// ffmpeg inputs and the filter graph that mixes the window's sounds into [a]: each track cut to the part of it
/// inside the window, at its gain, delayed to its place; summed without normalising; exactly the window long.
/// A mono file goes to both channels at the track's gain (the −3 dB is already in it, as AudioEntry does it).
pub fn audio_graph(a: &AudioSpec, first_input: usize) -> (Vec<String>, String) {
    let mut inputs: Vec<String> = Vec::new();
    let mut chains: Vec<String> = Vec::new();
    let mut labels = String::new();
    let dur = (a.to_ms - a.from_ms) / 1000.0;
    let mut chans: std::collections::HashMap<String, u32> = Default::default();
    for t in a.tracks {
        let (start, end) = (t.start_ms.max(a.from_ms), t.end_ms.min(a.to_ms));
        if end <= start || t.gain <= 0.0 {
            continue;
        }
        let path = (a.path)(&t.src);
        let n = *chans.entry(path.clone()).or_insert_with(|| channels(&path));
        let i = first_input + chains.len();
        let src_at = (t.src_start_ms + (start - t.start_ms)) / 1000.0;
        inputs.extend([
            "-ss".into(),
            format!("{src_at:.6}"),
            "-t".into(),
            format!("{:.6}", (end - start) / 1000.0),
            "-i".into(),
            path,
        ]);
        let to_stereo = if n == 1 { "pan=stereo|c0=c0|c1=c0" } else { "aformat=channel_layouts=stereo" };
        // in samples: an output frame is 1600 of them, a millisecond would round a third of one away
        let delay = ((start - a.from_ms) * 48.0).round() as i64;
        chains.push(format!(
            "[{i}:a:0]aresample=48000,{to_stereo},volume={:.6}{}[a{i}]",
            t.gain,
            if delay > 0 { format!(",adelay={delay}S:all=1") } else { String::new() }
        ));
        labels.push_str(&format!("[a{i}]"));
    }
    let tail = format!("apad=whole_dur={dur:.6},atrim=duration={dur:.6}[a]");
    let graph = match chains.len() {
        0 => format!("anullsrc=r=48000:cl=stereo,atrim=duration={dur:.6}[a]"),
        1 => format!("{};{labels}{tail}", chains[0]),
        n => format!("{};{labels}amix=inputs={n}:normalize=0:dropout_transition=0,{tail}", chains.join(";")),
    };
    (inputs, graph)
}

pub struct Encoder {
    tx: Option<SyncSender<Vec<u8>>>,
    back: Receiver<Vec<u8>>,
    handle: Option<std::thread::JoinHandle<()>>,
    failed: Arc<AtomicBool>,
}

impl Encoder {
    /// Frames come in as BGRA; ffmpeg converts to 4:2:0 (BT.601 full range, what Remotion's files are).
    pub fn start(v: &VideoSpec, audio: Option<&AudioSpec>) -> Result<Encoder> {
        let mut c = Command::new("ffmpeg");
        c.args(["-v", "error", "-nostdin", "-y", "-f", "rawvideo", "-pix_fmt", "bgra"]);
        c.args(["-s", &format!("{}x{}", v.w, v.h), "-r", &format!("{}", v.fps), "-i", "-"]);
        let lossless = v.kind == "lossless";
        let audio = if lossless { None } else { audio };
        if let Some(a) = audio {
            let (inputs, graph) = audio_graph(a, 1);
            c.args(&inputs).args(["-filter_complex", &graph, "-map", "0:v", "-map", "[a]"]);
            c.args(["-c:a", "aac", "-b:a", "320k", "-ar", "48000"]);
        }
        let to420 =
            |fmt: &str| format!("scale=out_color_matrix=bt601:out_range=pc:flags=bilinear+accurate_rnd,format={fmt}");
        let tags = ["-colorspace", "bt470bg", "-color_range", "pc"];
        match v.kind {
            "x264" => {
                c.args(["-vf", &to420("yuvj420p"), "-c:v", "libx264", "-preset", "medium", "-crf", &v.crf.to_string()]);
                c.args(["-pix_fmt", "yuvj420p"]).args(tags);
            }
            "vt" => {
                let rate = format!("{}k", (v.w as i64 * v.h as i64 * 6) / 1000);
                c.args(["-vf", &to420("nv12"), "-c:v", "h264_videotoolbox", "-b:v", &rate]).args(tags);
            }
            "lossless" => {
                c.args(["-c:v", "libx264rgb", "-qp", "0", "-preset", "ultrafast", "-pix_fmt", "bgr0"]);
            }
            other => bail!("no \"{other}\" encoder (x264, vt, lossless)"),
        }
        // Remotion's muxer settings: a 90 kHz video timescale, the index at the front
        c.args(["-video_track_timescale", "90000", "-movflags", "+faststart", "-f", "mp4", v.out]);
        c.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::inherit());
        let mut child = c.spawn().context("ffmpeg not found")?;
        let (tx, rx): (SyncSender<Vec<u8>>, Receiver<Vec<u8>>) = sync_channel(2);
        let (btx, back) = sync_channel::<Vec<u8>>(8);
        let failed = Arc::new(AtomicBool::new(false));
        let failed2 = failed.clone();
        let handle = std::thread::spawn(move || {
            let mut stdin = child.stdin.take().unwrap();
            for buf in rx {
                if stdin.write_all(&buf).is_err() {
                    failed2.store(true, Ordering::Relaxed);
                    break;
                }
                let _ = btx.try_send(buf);
            }
            drop(stdin);
            match child.wait() {
                Ok(st) if st.success() => {}
                other => {
                    eprintln!("the encoder's ffmpeg failed: {other:?}");
                    failed2.store(true, Ordering::Relaxed);
                }
            }
        });
        Ok(Encoder { tx: Some(tx), back, handle: Some(handle), failed })
    }

    /// A buffer to fill: a recycled one when there is one.
    pub fn buffer(&self, n: usize) -> Vec<u8> {
        match self.back.try_recv() {
            Ok(b) if b.len() == n => b,
            _ => vec![0u8; n],
        }
    }

    pub fn send(&self, buf: Vec<u8>) -> Result<()> {
        if self.failed.load(Ordering::Relaxed) || self.tx.as_ref().unwrap().send(buf).is_err() {
            bail!("the encoder stopped");
        }
        Ok(())
    }

    /// Close the pipe and wait for ffmpeg: an error when it failed (a VideoToolbox encode can fail without a word
    /// and leave an empty file).
    pub fn finish(&mut self) -> Result<()> {
        self.tx.take();
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
        if self.failed.load(Ordering::Relaxed) {
            bail!("the encoder failed: no usable output");
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn track(src: &str, start: f64, end: f64, src_start: f64, gain: f64) -> AudioTrack {
        AudioTrack { src: src.into(), start_ms: start, end_ms: end, src_start_ms: src_start, gain }
    }
    #[test]
    fn a_window_takes_the_part_of_each_track_inside_it() {
        let tracks = [
            track("/nope/a.wav", 0.0, 10_000.0, 500.0, 1.0),
            track("/nope/b.mp3", 4_000.0, 4_500.0, 0.0, 0.5),
            track("/nope/c.mp3", 9_000.0, 9_500.0, 0.0, 1.0),
        ];
        let path = |s: &str| s.to_string();
        let a = AudioSpec { tracks: &tracks, path: &path, from_ms: 2_000.0, to_ms: 6_000.0 };
        let (inputs, graph) = audio_graph(&a, 1);
        // a from 2.5 s of its file for 4 s; b whole, 2 s into the window; c is outside
        assert_eq!(
            inputs,
            [
                "-ss",
                "2.500000",
                "-t",
                "4.000000",
                "-i",
                "/nope/a.wav",
                "-ss",
                "0.000000",
                "-t",
                "0.500000",
                "-i",
                "/nope/b.mp3"
            ]
        );
        assert!(graph.contains("[1:a:0]aresample=48000,aformat=channel_layouts=stereo,volume=1.000000[a1]"), "{graph}");
        assert!(graph.contains("volume=0.500000,adelay=96000S:all=1[a2]"), "{graph}");
        assert!(graph.ends_with("[a1][a2]amix=inputs=2:normalize=0:dropout_transition=0,apad=whole_dur=4.000000,atrim=duration=4.000000[a]"), "{graph}");
    }
    #[test]
    fn silence_when_nothing_plays() {
        let path = |s: &str| s.to_string();
        let a = AudioSpec { tracks: &[], path: &path, from_ms: 0.0, to_ms: 1000.0 };
        assert_eq!(audio_graph(&a, 1).1, "anullsrc=r=48000:cl=stereo,atrim=duration=1.000000[a]");
    }
}
