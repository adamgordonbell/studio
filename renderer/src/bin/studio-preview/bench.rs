//! Measurements, and a scripted session that drives the player through its own input handlers (`--script`), so
//! playback, seeks and reloads can be measured without synthesising OS events (which would need the
//! Accessibility permission).
//!
//! A script is commands separated by `;` or newlines:
//!   wait <ms> · play · pause · seek <frame> · step <±n> · drag <from> <to> <ms> · wait-shown · shot <png>
//!   · copy · comment <text> · stats <json> · quit
use crate::app::{App, Kind};
use std::collections::BTreeMap;
use std::time::Instant;

#[derive(Default)]
pub struct Stats {
    pub t0: Option<Instant>,
    pub startup_ms: f64,
    pub warm_ms: f64,
    pub warm_kinds: usize,
    pub audio_ready_ms: f64,
    pub presented: u64,
    pub dropped: u64,
    /// presented with a picture older than asked (its decode was late)
    pub stale: u64,
    /// play stopped to wait for frames (app.rs Buffering), and for how long in all
    pub buffered: u64,
    pub buffered_ms: f64,
    /// per presented frame while playing: the clock at the pick and after presenting, ms from the frame's start
    pub pick_off: Vec<f64>,
    pub after_off: Vec<f64>,
    pub draw_ms: Vec<f64>,
    pub present_ms: Vec<f64>,
    pub intervals: Vec<f64>,
    pub upload_ms: Vec<f64>,
    last: Option<Instant>,
    play_from: Option<Instant>,
    pub play_s: f64,
    pub frame_ms: f64,
    /// input to presented, ms, by kind
    pub lat: BTreeMap<String, Vec<f64>>,
    /// file change seen → new list swapped in, and → its first exact frame presented
    pub reload_swap_ms: Vec<f64>,
    pub reload_shown_ms: Vec<f64>,
    /// the wall clock (ms since 1970) of each of those first exact frames, to hold against when the script was saved
    pub reload_shown_at: Vec<f64>,
    /// a patch's frames swapped into the list, ms, and how many frames each carried
    pub patch_swap_ms: Vec<f64>,
    pub patch_frames: Vec<usize>,
    /// frames that reached the screen more than a frame and a half after they were due (or never), and how long
    /// after each frame appeared, ms (presentedTime)
    pub late_screen: u64,
    pub screen_lag_ms: Vec<f64>,
    /// refreshes between consecutive frames' presentedTime: how many times each count was seen
    pub cadence: BTreeMap<u32, u64>,
    /// the GPU while playing, a sample a second: utilization %, this player's share %
    pub gpu_util: Vec<f64>,
    pub gpu_own: Vec<f64>,
}

/// Now, ms since 1970.
pub fn epoch_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64() * 1e3).unwrap_or(0.0)
}

impl Stats {
    pub fn since_start(&self) -> f64 {
        self.t0.map(|t| t.elapsed().as_secs_f64() * 1e3).unwrap_or(0.0)
    }
    pub fn start_play(&mut self) {
        self.play_from = Some(Instant::now());
        self.last = None;
    }
    /// Seconds played so far, the stretch still playing included: `stats` taken mid-play (the bench's
    /// `play; wait 10000; stats`) would otherwise see 0 s and report presented / 1 ms as the fps.
    pub fn played_s(&self) -> f64 {
        self.play_s + self.play_from.map(|t| t.elapsed().as_secs_f64()).unwrap_or(0.0)
    }
    pub fn end_play(&mut self) {
        if let Some(t) = self.play_from.take() {
            self.play_s += t.elapsed().as_secs_f64();
        }
    }
    pub fn frame(&mut self, pick: f64, after: f64, draw: f64, present: f64, exact: bool, frame_ms: f64) {
        self.presented += 1;
        self.stale += !exact as u64;
        self.pick_off.push(pick);
        self.after_off.push(after);
        self.draw_ms.push(draw);
        self.present_ms.push(present);
        self.frame_ms = frame_ms;
        if let Some(l) = self.last {
            self.intervals.push(l.elapsed().as_secs_f64() * 1e3);
        }
        self.last = Some(Instant::now());
    }
}

fn pct(v: &[f64], p: f64) -> f64 {
    if v.is_empty() {
        return f64::NAN;
    }
    let mut s = v.to_vec();
    s.sort_by(|a, b| a.total_cmp(b));
    s[((s.len() - 1) as f64 * p).round() as usize]
}
fn r1(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}

pub fn report(app: &App) -> serde_json::Value {
    let s = &app.stats;
    let summary = |v: &[f64]| serde_json::json!({"n": v.len(), "p50": r1(pct(v, 0.5)), "p95": r1(pct(v, 0.95)), "max": r1(pct(v, 1.0))});
    let inside = s.after_off.iter().filter(|o| **o >= 0.0 && **o < s.frame_ms).count();
    let lat: serde_json::Map<String, serde_json::Value> = s.lat.iter().map(|(k, v)| (k.clone(), summary(v))).collect();
    let dec: serde_json::Map<String, serde_json::Value> = app
        .decoders
        .iter()
        .map(|(k, d)| {
            let st = d.stats();
            (k.clone(), serde_json::json!({"file": d.meta.path, "size": [d.meta.width, d.meta.height], "seeks": st.seeks, "decoded": st.decoded, "seekToFrameMs": summary(&st.seek_ms)}))
        })
        .collect();
    let mut load = [0f64; 3];
    unsafe { libc::getloadavg(load.as_mut_ptr(), 3) };
    serde_json::json!({
        "frames": app.len(), "fps": app.fps(),
        "size": [app.list.header.width, app.list.header.height], "window": [app.win_px.0 as f64 / app.scale, app.win_px.1 as f64 / app.scale],
        "bar": crate::app::BAR, "startupMs": r1(s.startup_ms), "warmMs": r1(s.warm_ms), "warmKinds": s.warm_kinds,
        "audioReadyMs": r1(s.audio_ready_ms), "audioDevice": app.audio.device, "outputLatencyMs": r1(app.audio.latency_ms()),
        "play": {
            "seconds": r1(s.played_s()), "presented": s.presented, "dropped": s.dropped, "stale": s.stale, "buffered": s.buffered, "bufferedMs": r1(s.buffered_ms),
            "fps": r1(s.presented as f64 / s.played_s().max(1e-3)),
            "intervalMs": summary(&s.intervals), "drawMs": summary(&s.draw_ms), "presentMs": summary(&s.present_ms),
            "uploadMs": summary(&s.upload_ms),
            // where the audio clock was, relative to the start of the frame on screen, when it was presented
            "clockIntoFrameMs": summary(&s.after_off), "clockInsideShownFrame": r1(100.0 * inside as f64 / s.after_off.len().max(1) as f64),
        },
        "cache": app.cache.as_ref().map(|c| serde_json::json!({"segments": c.segs.len(), "ready": c.ready_count(), "rendered": c.rendered, "renderS": r1(c.render_s), "rehashMs": r1(c.rehash_ms), "failed": c.segs.iter().filter(|s| **s == crate::cache::Seg::Failed).count(), "rendering": c.rendering(), "missing": c.segs.iter().enumerate().filter(|(_, s)| **s != crate::cache::Seg::Ready).map(|(k, _)| k).collect::<Vec<_>>()})),
        "screen": {"lateOnScreen": s.late_screen, "lagMs": summary(&s.screen_lag_ms), "cadence": s.cadence, "refreshMs": r1(app.refresh * 1e3)},
        "gpu": {"utilPct": summary(&s.gpu_util), "ownPct": summary(&s.gpu_own), "min": r1(s.gpu_util.iter().copied().fold(f64::NAN, f64::min))},
        "ahead": {"runs": app.ahead.stats.runs, "passes": app.ahead.stats.passes, "cpuMs": r1(app.ahead.stats.cpu_ms),
                  "evicted": app.ahead.stats.evicted, "framesDrawnAhead": app.ahead.stats.hits, "framesNotReady": app.ahead.stats.misses},
        "latencyMs": lat, "decoders": dec,
        "reload": {"swapMs": s.reload_swap_ms.iter().map(|x| r1(*x)).collect::<Vec<_>>(), "shownMs": s.reload_shown_ms.iter().map(|x| r1(*x)).collect::<Vec<_>>(),
                   "shownAt": s.reload_shown_at.iter().map(|x| x.round()).collect::<Vec<_>>(),
                   "patchSwapMs": s.patch_swap_ms.iter().map(|x| r1(*x)).collect::<Vec<_>>(), "patchFrames": s.patch_frames},
        "loadAvg": load,
    })
}

enum Cmd {
    Wait(f64),
    WaitShown,
    Play,
    Pause,
    Seek(usize),
    Step(i64),
    Drag(usize, usize, f64),
    Shot(String),
    Copy,
    Comment(String),
    Stats(String),
    Quit,
}

pub struct Bench {
    cmds: Vec<Cmd>,
    at: usize,
    until: Option<Instant>,
    drag: Option<(Instant, usize, usize, f64)>,
    stats_out: Vec<String>,
}

impl Bench {
    pub fn parse(text: &str) -> anyhow::Result<Bench> {
        let mut cmds = Vec::new();
        for part in text.split([';', '\n']).map(str::trim).filter(|p| !p.is_empty() && !p.starts_with('#')) {
            let mut w = part.splitn(2, ' ');
            let (verb, rest) = (w.next().unwrap(), w.next().unwrap_or("").trim());
            let n = |s: &str| s.parse::<f64>().map_err(|_| anyhow::anyhow!("--script: \"{part}\": not a number"));
            let nums: Vec<&str> = rest.split_whitespace().collect();
            cmds.push(match verb {
                "wait" => Cmd::Wait(n(rest)?),
                "wait-shown" => Cmd::WaitShown,
                "play" => Cmd::Play,
                "pause" => Cmd::Pause,
                "seek" => Cmd::Seek(n(rest)? as usize),
                "step" => Cmd::Step(n(rest)? as i64),
                "drag" if nums.len() == 3 => Cmd::Drag(n(nums[0])? as usize, n(nums[1])? as usize, n(nums[2])?),
                "shot" => Cmd::Shot(rest.into()),
                "copy" => Cmd::Copy,
                "comment" => Cmd::Comment(rest.into()),
                "stats" => Cmd::Stats(rest.into()),
                "quit" => Cmd::Quit,
                _ => anyhow::bail!("--script: \"{part}\": unknown command"),
            });
        }
        Ok(Bench { cmds, at: 0, until: None, drag: None, stats_out: vec![] })
    }

    /// Run commands until one has to wait.
    pub fn step(&mut self, app: &mut App) {
        if let Some((t0, a, b, ms)) = self.drag {
            // a hand moving along the bar: a position every 8 ms
            let k = (t0.elapsed().as_secs_f64() * 1e3 / ms).min(1.0);
            let f = (a as f64 + (b as f64 - a as f64) * k).round() as usize;
            app.dragging = true;
            app.seek(f, Kind::Drag);
            if k < 1.0 {
                return;
            }
            app.dragging = false;
            self.drag = None;
        }
        if let Some(u) = self.until {
            if Instant::now() < u {
                return;
            }
            self.until = None;
        }
        while self.at < self.cmds.len() {
            let i = self.at;
            self.at += 1;
            match &self.cmds[i] {
                Cmd::Wait(ms) => {
                    self.until = Some(Instant::now() + std::time::Duration::from_secs_f64(ms / 1e3));
                    return;
                }
                Cmd::WaitShown => {
                    if app.shown != Some((app.cur, true)) || app.drag_to.is_some() {
                        self.at = i; // again next tick
                        return;
                    }
                }
                Cmd::Play => {
                    if !app.playing {
                        app.toggle_play()
                    }
                }
                Cmd::Pause => {
                    if app.playing {
                        app.toggle_play()
                    }
                }
                Cmd::Seek(f) => {
                    let i = app.list.index_of(*f as u32);
                    app.seek(i, Kind::Random)
                }
                Cmd::Step(n) => app.step(*n),
                Cmd::Drag(a, b, ms) => {
                    self.drag = Some((Instant::now(), app.list.index_of(*a as u32), app.list.index_of(*b as u32), *ms));
                    return;
                }
                Cmd::Shot(p) => {
                    app.shot = Some(p.clone());
                    app.dirty = true;
                    return;
                }
                Cmd::Copy => app.copy(),
                Cmd::Comment(t) => {
                    app.note = Some(t.clone());
                    if let Err(e) = app.save_comment() {
                        eprintln!("comment: {e:#}");
                    }
                }
                Cmd::Stats(p) => {
                    let r = report(app);
                    if let Err(e) = std::fs::write(p, serde_json::to_string_pretty(&r).unwrap() + "\n") {
                        eprintln!("stats: {e}");
                    }
                    self.stats_out.push(p.clone());
                }
                Cmd::Quit => {
                    app.quit = true;
                    return;
                }
            }
        }
    }

    pub fn finish(self, app: &App) {
        let r = report(app);
        eprintln!("{}", serde_json::to_string(&r).unwrap());
    }
}
