//! Source frames for the preview: one decoder thread per source file, libavcodec in this process
//! (csrc/previewdec.c), with a cache of decoded frames around the playhead.
//!
//! Frames are picked as the export picks them (decode.rs): by the file's own timestamps, the frame on screen at a
//! time being the last one whose timestamp is at or before it (the draw list's time plus PICK_LEAD_MS), and the
//! file's first frame before that. A cached frame knows its successor's timestamp once that has been decoded, so
//! "the frame on screen at t" is answered exactly, never guessed from a frame rate.
//!
//! The player says which times it wants, most urgent first (`want`). The thread fetches the first it does not
//! have: by decoding on when it is a short way ahead of where the decoder is, else by seeking (to the keyframe
//! before) and decoding forward from there.
use anyhow::{anyhow, Result};
use std::collections::BTreeMap;
use std::ffi::CString;
use std::os::raw::{c_char, c_int, c_long};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Instant;
use studio_render::decode::Meta;

#[repr(C)]
struct PDec {
    _p: [u8; 0],
}
extern "C" {
    fn pdec_open(path: *const c_char, decoder: *const c_char, threads: c_int) -> *mut PDec;
    fn pdec_seek(d: *mut PDec, ms: f64) -> c_int;
    fn pdec_next(d: *mut PDec, pts_ms: *mut f64, w: *mut c_int, h: *mut c_int) -> c_int;
    fn pdec_copy(d: *mut PDec, out: *mut u8, cap: usize, alpha: c_int) -> c_long;
    fn pdec_close(d: *mut PDec);
}

/// A decoder this far behind the time wanted decodes forward to it rather than seeking.
const READ_THROUGH_MS: f64 = 700.0;
/// Decoded frames kept behind the playhead (stepping backward without a seek) and ahead of it.
const KEEP_BACK_MS: f64 = 600.0;
const KEEP_AHEAD_MS: f64 = 1200.0;
/// At most this many frames are cached per source (and at least MIN_CACHED, whatever their size), the farthest from
/// the playhead first: room for the player's buffer (app.rs BUFFER_MAX_S) and the frames behind it.
const CACHE_BYTES: usize = 640 << 20;
const MIN_CACHED: usize = 72;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Next {
    Unknown,
    At(f64),
    /// the last frame of the file
    End,
}

#[derive(Clone)]
pub struct Pic {
    pub pts: f64,
    /// the file's first frame shows from -inf
    pub from: f64,
    pub next: Next,
    pub planes: Arc<Vec<u8>>,
}

impl Pic {
    fn shows(&self, t: f64) -> bool {
        self.from <= t
            && match self.next {
                Next::At(n) => t < n,
                Next::End => true,
                Next::Unknown => false,
            }
    }
}

fn key(ms: f64) -> i64 {
    (ms * 1000.0).floor() as i64
}

#[derive(Default, Debug, Clone)]
pub struct DecStats {
    pub seeks: u64,
    pub decoded: u64,
    /// per seek: ms from the seek to the first wanted frame being in the cache
    pub seek_ms: Vec<f64>,
}

struct Shared {
    /// times wanted (ms, the lead already added), most urgent first
    wanted: Vec<f64>,
    /// the playhead's time in this source
    center: f64,
    cache: BTreeMap<i64, Pic>,
    quit: bool,
    stats: DecStats,
    max_cached: usize,
}

fn find(cache: &BTreeMap<i64, Pic>, t: f64) -> Option<&Pic> {
    cache.range(..=key(t)).next_back().map(|(_, p)| p).or_else(|| cache.values().next().filter(|p| p.from <= t))
}

pub struct Decoder {
    pub meta: Arc<Meta>,
    /// (mtime, size) of the file when it was opened: a deck re-rendered in place is a new file
    pub stamp: (std::time::SystemTime, u64),
    sh: Arc<(Mutex<Shared>, Condvar)>,
}

pub fn stamp(path: &str) -> (std::time::SystemTime, u64) {
    std::fs::metadata(path)
        .map(|m| (m.modified().unwrap_or(std::time::UNIX_EPOCH), m.len()))
        .unwrap_or((std::time::UNIX_EPOCH, 0))
}

struct Raw(*mut PDec);
unsafe impl Send for Raw {}
impl Drop for Raw {
    fn drop(&mut self) {
        unsafe { pdec_close(self.0) }
    }
}

impl Decoder {
    /// `wake` is called when a wanted frame lands in the cache.
    pub fn open(meta: Arc<Meta>, threads: i32, wake: Arc<dyn Fn() + Send + Sync>) -> Result<Decoder> {
        let path = CString::new(meta.path.as_str())?;
        // ffmpeg's own VP9 decoder drops the alpha plane (as decode.rs: spawn_ffmpeg)
        let dec = CString::new(if meta.alpha { "libvpx-vp9" } else { "" })?;
        let d = unsafe { pdec_open(path.as_ptr(), dec.as_ptr(), threads) };
        if d.is_null() {
            return Err(anyhow!("{}: libavcodec would not open it", meta.path));
        }
        let raw = Raw(d);
        let sh = Arc::new((
            Mutex::new(Shared {
                wanted: vec![],
                center: 0.0,
                cache: BTreeMap::new(),
                quit: false,
                stats: DecStats::default(),
                max_cached: (CACHE_BYTES / meta.plane_bytes().max(1)).max(MIN_CACHED),
            }),
            Condvar::new(),
        ));
        let (sh2, m2) = (sh.clone(), meta.clone());
        let stamp = stamp(&meta.path);
        std::thread::Builder::new().name(format!("decode {}", meta.path)).spawn(move || run(raw, m2, sh2, wake))?;
        Ok(Decoder { meta, stamp, sh })
    }

    /// How many decoded frames this source keeps at most.
    pub fn capacity(&self) -> usize {
        self.sh.0.lock().unwrap().max_cached
    }

    /// The times to have ready, most urgent first, and the playhead's time in this source.
    pub fn want(&self, wanted: Vec<f64>, center: f64) {
        let mut g = self.sh.0.lock().unwrap();
        g.wanted = wanted;
        g.center = center;
        self.sh.1.notify_all();
    }

    /// The frame on screen at `t` (ms, lead added), if it is decoded.
    pub fn get(&self, t: f64) -> Option<Pic> {
        let g = self.sh.0.lock().unwrap();
        find(&g.cache, t).filter(|p| p.shows(t)).cloned()
    }

    /// The decoded frame nearest `t`, as a stand-in while the right one decodes.
    pub fn nearest(&self, t: f64) -> Option<Pic> {
        let g = self.sh.0.lock().unwrap();
        let before = g.cache.range(..=key(t)).next_back().map(|(_, p)| p);
        let after = g.cache.range(key(t)..).next().map(|(_, p)| p);
        match (before, after) {
            (Some(b), Some(a)) => Some(if t - b.pts <= a.pts - t { b } else { a }.clone()),
            (b, a) => b.or(a).cloned(),
        }
    }

    pub fn has(&self, t: f64) -> bool {
        let g = self.sh.0.lock().unwrap();
        find(&g.cache, t).map(|p| p.shows(t)).unwrap_or(false)
    }

    /// Cached frames' intervals [from, next) for the timeline's marks.
    pub fn spans(&self) -> Vec<(f64, f64)> {
        let g = self.sh.0.lock().unwrap();
        g.cache
            .values()
            .filter_map(|p| match p.next {
                Next::At(n) => Some((p.pts, n)),
                Next::End => Some((p.pts, f64::INFINITY)),
                Next::Unknown => None,
            })
            .collect()
    }

    pub fn stats(&self) -> DecStats {
        self.sh.0.lock().unwrap().stats.clone()
    }
}

impl Drop for Decoder {
    fn drop(&mut self) {
        self.sh.0.lock().unwrap().quit = true;
        self.sh.1.notify_all();
    }
}

fn evict(g: &mut Shared) {
    let (c, wanted) = (g.center, &g.wanted);
    let keep =
        |p: &Pic| (p.pts >= c - KEEP_BACK_MS && p.pts <= c + KEEP_AHEAD_MS) || wanted.iter().any(|t| p.shows(*t));
    g.cache.retain(|_, p| keep(p));
    while g.cache.len() > g.max_cached {
        let far =
            g.cache.iter().max_by(|a, b| (a.1.pts - c).abs().total_cmp(&(b.1.pts - c).abs())).map(|(k, _)| *k).unwrap();
        g.cache.remove(&far);
    }
}

/// The decoder thread.
fn run(d: Raw, m: Arc<Meta>, sh: Arc<(Mutex<Shared>, Condvar)>, wake: Arc<dyn Fn() + Send + Sync>) {
    let bytes = m.plane_bytes();
    let alpha = m.alpha as c_int;
    // where the decoder is: the last frame decoded in this run (None: it must seek first)
    let mut prev: Option<Pic> = None;
    let mut running = false;
    // a seek in flight: when it started, and its goal
    let mut seeking: Option<(Instant, f64)> = None;
    // how far before the goal the last seek of this goal started (a keyframe can land after it)
    let mut back_off = 0.0f64;
    let mut last_goal = f64::NAN;
    loop {
        let goal = {
            let (mx, cv) = &*sh;
            let mut g = mx.lock().unwrap();
            loop {
                if g.quit {
                    return;
                }
                evict(&mut g);
                let goal = g.wanted.iter().copied().find(|t| !find(&g.cache, *t).map(|p| p.shows(*t)).unwrap_or(false));
                if let Some((t0, sgoal)) = seeking {
                    if find(&g.cache, sgoal).map(|p| p.shows(sgoal)).unwrap_or(false) {
                        g.stats.seek_ms.push(t0.elapsed().as_secs_f64() * 1e3);
                        seeking = None;
                    }
                }
                match goal {
                    Some(t) => break t,
                    None => g = cv.wait(g).unwrap(),
                }
            }
        };
        let near = running && prev.as_ref().map(|p| p.pts <= goal && goal - p.pts <= READ_THROUGH_MS).unwrap_or(false);
        if !near {
            if goal != last_goal {
                back_off = 0.0;
            }
            last_goal = goal;
            let at = if back_off.is_infinite() { 0.0 } else { (goal - back_off).max(0.0) };
            unsafe { pdec_seek(d.0, at) };
            if seeking.is_none() {
                seeking = Some((Instant::now(), goal));
            }
            sh.0.lock().unwrap().stats.seeks += 1;
            running = true;
            prev = None;
            // the first frame decoded after a seek to the start shows from -inf
            let from_start = at <= 0.0;
            let mut first = true;
            // decode forward until the goal is passed (or the file ends)
            loop {
                let (mut pts, mut w, mut h) = (0f64, 0 as c_int, 0 as c_int);
                let r = unsafe { pdec_next(d.0, &mut pts, &mut w, &mut h) };
                if r <= 0 {
                    finish(&sh, &wake, prev.take(), Next::End);
                    running = false;
                    break;
                }
                if first && pts > goal && !from_start {
                    // the keyframe found lies after the goal: start further back
                    back_off = if back_off == 0.0 {
                        2000.0
                    } else if back_off < 15000.0 {
                        15000.0
                    } else {
                        f64::INFINITY
                    };
                    running = false;
                    break;
                }
                let from = if first && from_start { f64::NEG_INFINITY } else { pts };
                first = false;
                if !step(&d, &sh, &wake, &mut prev, pts, from, w, h, bytes, alpha) {
                    running = false;
                    break;
                }
                if pts > goal {
                    break;
                }
            }
            continue;
        }
        // read on from where the decoder is
        loop {
            let (mut pts, mut w, mut h) = (0f64, 0 as c_int, 0 as c_int);
            let r = unsafe { pdec_next(d.0, &mut pts, &mut w, &mut h) };
            if r <= 0 {
                finish(&sh, &wake, prev.take(), Next::End);
                running = false;
                break;
            }
            if !step(&d, &sh, &wake, &mut prev, pts, pts, w, h, bytes, alpha) {
                running = false;
                break;
            }
            if pts > goal {
                break;
            }
        }
    }
}

/// `prev` is complete now that the frame after it is known: cache it if it is wanted or near the playhead.
fn finish(sh: &Arc<(Mutex<Shared>, Condvar)>, wake: &Arc<dyn Fn() + Send + Sync>, prev: Option<Pic>, next: Next) {
    let Some(mut p) = prev else { return };
    // a frame decoded while nothing wanted it kept no picture: never cache it, or a later want finds it "decoded"
    // and draws the last picture in its place (a cut's first second froze this way, counted as exact)
    if p.planes.is_empty() {
        return;
    }
    p.next = next;
    let mut g = sh.0.lock().unwrap();
    let c = g.center;
    let wanted = g.wanted.iter().any(|t| p.shows(*t));
    if wanted || (p.pts >= c - KEEP_BACK_MS && p.pts <= c + KEEP_AHEAD_MS) {
        g.cache.insert(key(p.pts), p);
        drop(g);
        if wanted {
            wake();
        }
    }
}

/// One decoded frame: close the one before it, and keep this one's planes if any wanted time could fall in it.
#[allow(clippy::too_many_arguments)]
fn step(
    d: &Raw,
    sh: &Arc<(Mutex<Shared>, Condvar)>,
    wake: &Arc<dyn Fn() + Send + Sync>,
    prev: &mut Option<Pic>,
    pts: f64,
    from: f64,
    w: c_int,
    h: c_int,
    bytes: usize,
    alpha: c_int,
) -> bool {
    finish(sh, wake, prev.take(), Next::At(pts));
    crate::testhooks::slow_decode();
    let (useful, quit) = {
        let mut g = sh.0.lock().unwrap();
        g.stats.decoded += 1;
        let c = g.center;
        // a frame can show a wanted time only if it starts at or before it
        let useful = g.wanted.iter().any(|t| *t >= from) || (pts >= c - KEEP_BACK_MS && pts <= c + KEEP_AHEAD_MS);
        (useful, g.quit)
    };
    if quit {
        return false;
    }
    let mut planes = Vec::new();
    if useful {
        planes = vec![0u8; bytes];
        let n = unsafe { pdec_copy(d.0, planes.as_mut_ptr(), planes.len(), alpha) };
        if n < 0 {
            eprintln!("⚠ preview: a {w}x{h} frame of a file probed as {bytes} bytes a frame; not shown");
            planes.clear();
        }
    }
    *prev = Some(Pic { pts, from, next: Next::Unknown, planes: Arc::new(planes) });
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    fn pic(pts: f64, from: f64, next: Next) -> Pic {
        Pic { pts, from, next, planes: Arc::new(vec![]) }
    }
    #[test]
    fn the_frame_on_screen_is_the_last_one_at_or_before() {
        let mut c = BTreeMap::new();
        c.insert(key(33.0), pic(33.0, f64::NEG_INFINITY, Next::At(66.0)));
        c.insert(key(66.0), pic(66.0, 66.0, Next::At(100.0)));
        c.insert(key(100.0), pic(100.0, 100.0, Next::Unknown));
        // before the file's first frame, the first frame
        assert_eq!(find(&c, 0.0).map(|p| p.pts), Some(33.0));
        assert!(find(&c, 0.0).unwrap().shows(0.0));
        assert!(find(&c, 99.9).unwrap().shows(99.9));
        assert_eq!(find(&c, 66.0).map(|p| p.pts), Some(66.0));
        // the last decoded frame's end is not known yet
        assert!(!find(&c, 120.0).unwrap().shows(120.0));
    }
}
