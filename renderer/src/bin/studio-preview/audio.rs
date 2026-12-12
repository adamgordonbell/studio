//! Sound and the master clock. The composition's sound is mixed once, by ffmpeg with the export's own filter graph
//! (encode::audio_graph: each track trimmed, delayed and gained, summed without normalising), into memory as 48 kHz
//! stereo. The output device either plays it from the playhead or mixes short grains (scrubbing). The clock is the
//! position of the sample leaving the speaker now: the position handed to the last callback, moved on by the time
//! since that buffer's playback time. Without an output device the clock is the wall clock.
use anyhow::{bail, Context, Result};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use studio_render::drawlist::AudioTrack;
use studio_render::encode::{audio_graph, AudioSpec};

pub const RATE: u32 = 48000;

/// The composition's sound from time 0: interleaved stereo s16 at 48 kHz.
pub struct Pcm {
    pub samples: Vec<i16>,
}

impl Pcm {
    pub fn mix(tracks: &[AudioTrack], path: &dyn Fn(&str) -> String, to_ms: f64) -> Result<Pcm> {
        let spec = AudioSpec { tracks, path, from_ms: 0.0, to_ms };
        let (inputs, graph) = audio_graph(&spec, 0);
        let mut c = Command::new("ffmpeg");
        c.args(["-v", "error", "-nostdin"]).args(&inputs);
        c.args(["-filter_complex", &graph, "-map", "[a]", "-f", "s16le", "-ac", "2", "-ar", "48000", "-"]);
        c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::inherit());
        let mut child = c.spawn().context("ffmpeg not found")?;
        let mut bytes = Vec::new();
        child.stdout.take().unwrap().read_to_end(&mut bytes)?;
        if !child.wait()?.success() {
            bail!("ffmpeg could not mix the composition's sound");
        }
        Ok(Pcm { samples: bytes.chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]])).collect() })
    }
    fn frames(&self) -> usize {
        self.samples.len() / 2
    }
    #[inline]
    fn at(&self, pos: f64, ch: usize) -> f32 {
        if pos < 0.0 {
            return 0.0;
        }
        let i = pos as usize;
        if i + 1 >= self.frames() {
            return 0.0;
        }
        let a = self.samples[i * 2 + ch] as f32;
        let b = self.samples[(i + 1) * 2 + ch] as f32;
        (a + (b - a) * (pos - i as f64) as f32) / 32768.0
    }
}

struct Grain {
    pos: f64,
    done: u32,
    len: u32,
}

struct State {
    pcm: Option<Arc<Pcm>>,
    playing: bool,
    /// the next 48 kHz frame the callback writes
    pos: f64,
    grains: Vec<Grain>,
    gain: f32,
    /// `anchor_pos` leaves the speaker at `anchor_at`
    anchor_pos: f64,
    anchor_at: Option<Instant>,
    play_from: f64,
    /// no device: the clock is the wall clock from here
    wall_from: Option<Instant>,
    latency: Duration,
}

pub struct Audio {
    st: Arc<Mutex<State>>,
    pub device: Option<String>,
    device_rate: u32,
    _stream: Option<cpal::Stream>,
}

/// Fade at each end of a grain, in device frames (5 ms at 48 kHz).
const FADE: u32 = 240;

impl Audio {
    pub fn start(gain: f32) -> Audio {
        let st = Arc::new(Mutex::new(State {
            pcm: None,
            playing: false,
            pos: 0.0,
            grains: vec![],
            gain,
            anchor_pos: 0.0,
            anchor_at: None,
            play_from: 0.0,
            wall_from: None,
            latency: Duration::ZERO,
        }));
        match Self::open(st.clone()) {
            Ok((stream, name, rate)) => Audio { st, device: Some(name), device_rate: rate, _stream: Some(stream) },
            Err(e) => {
                eprintln!("⚠ preview: no sound ({e:#}); the clock is the wall clock");
                Audio { st, device: None, device_rate: RATE, _stream: None }
            }
        }
    }

    fn open(st: Arc<Mutex<State>>) -> Result<(cpal::Stream, String, u32)> {
        let device = cpal::default_host().default_output_device().context("no audio output")?;
        // the device's own format: asking for another rate would change the hardware's setting
        let cfg = device.default_output_config()?;
        if cfg.sample_format() != cpal::SampleFormat::F32 {
            bail!("the output is not f32");
        }
        let config: cpal::StreamConfig = cfg.config();
        let (out_ch, device_rate) = (config.channels as usize, config.sample_rate);
        let step = RATE as f64 / device_rate as f64;
        let stream = device.build_output_stream(
            config,
            move |data: &mut [f32], info: &cpal::OutputCallbackInfo| {
                let ts = info.timestamp();
                let delay = ts.playback.checked_duration_since(ts.callback).unwrap_or_default();
                let mut s = st.lock().unwrap();
                s.latency = delay;
                if s.playing {
                    s.anchor_pos = s.pos;
                    s.anchor_at = Some(Instant::now() + delay);
                }
                let gain = s.gain;
                let pcm = s.pcm.clone();
                let end = pcm.as_ref().map(|p| p.frames() as f64).unwrap_or(f64::INFINITY);
                for frame in data.chunks_mut(out_ch) {
                    let mut v = [0f32; 2];
                    if s.playing {
                        if let Some(p) = &pcm {
                            v = [p.at(s.pos, 0), p.at(s.pos, 1)];
                        }
                        s.pos += step;
                        if s.pos >= end {
                            s.playing = false;
                        }
                    }
                    if let Some(p) = &pcm {
                        for g in s.grains.iter_mut() {
                            let env = (g.done.min(g.len - g.done) as f32 / FADE as f32).min(1.0);
                            let at = g.pos + g.done as f64 * step;
                            v[0] += p.at(at, 0) * env;
                            v[1] += p.at(at, 1) * env;
                            g.done += 1;
                        }
                    }
                    s.grains.retain(|g| g.done < g.len);
                    for (c, o) in frame.iter_mut().enumerate() {
                        *o = v[c.min(1)] * gain;
                    }
                }
            },
            |e| eprintln!("audio: {e}"),
            None,
        )?;
        stream.play()?;
        let name = device.description().map(|d| d.name().to_string()).unwrap_or_default();
        Ok((stream, name, device_rate))
    }

    pub fn set_pcm(&self, pcm: Arc<Pcm>) {
        self.st.lock().unwrap().pcm = Some(pcm);
    }
    pub fn has_pcm(&self) -> bool {
        self.st.lock().unwrap().pcm.is_some()
    }

    pub fn play(&self, from_ms: f64) {
        let mut s = self.st.lock().unwrap();
        s.pos = from_ms * RATE as f64 / 1e3;
        s.play_from = s.pos;
        s.anchor_at = None;
        s.grains.clear();
        s.playing = true;
        s.wall_from = self._stream.is_none().then(Instant::now);
    }
    pub fn pause(&self) {
        let mut s = self.st.lock().unwrap();
        s.playing = false;
        s.wall_from = None;
    }
    /// Still playing: false once the sound has run out.
    pub fn playing(&self) -> bool {
        self.st.lock().unwrap().playing
    }
    /// What is being heard now, ms on the composition's clock. Meaningful while playing.
    pub fn clock_ms(&self) -> f64 {
        let s = self.st.lock().unwrap();
        if let Some(w) = s.wall_from {
            return s.play_from * 1e3 / RATE as f64 + w.elapsed().as_secs_f64() * 1e3;
        }
        let p = match s.anchor_at {
            None => s.play_from,
            Some(at) => {
                let now = Instant::now();
                let dt = if now >= at { (now - at).as_secs_f64() } else { -(at - now).as_secs_f64() };
                // never ahead of what has been written, never before where play began
                (s.anchor_pos + dt * RATE as f64).min(s.pos).max(s.play_from)
            }
        };
        p * 1e3 / RATE as f64
    }
    /// A short piece of sound at `at_ms` (scrubbing); the grains already sounding fade out.
    pub fn grain(&self, at_ms: f64, len_ms: f64) {
        let mut s = self.st.lock().unwrap();
        for g in s.grains.iter_mut() {
            g.len = g.len.min(g.done + FADE.min(g.len - g.done).min(g.done.max(1)));
        }
        let len = (len_ms * self.device_rate as f64 / 1e3) as u32;
        s.grains.push(Grain { pos: at_ms * RATE as f64 / 1e3, done: 0, len: len.max(2 * FADE) });
    }
    pub fn latency_ms(&self) -> f64 {
        self.st.lock().unwrap().latency.as_secs_f64() * 1e3
    }
}
