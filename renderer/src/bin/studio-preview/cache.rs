//! The render cache: the composition rendered ahead, a second at a time, by the export's own renderer.
//!
//! A worker runs `studio-render` (at background priority, `taskpolicy -b`) on one segment of the draw list at a
//! time, from the playhead on, playing or paused, and writes the segment as an H.264 file (the hardware encoder) at
//! the preview's size. A segment's file is named by a hash of everything that makes its pixels: the list's header,
//! its frames' lines, the size and modified time of every file they read, the scale and the studio-render binary.
//! An edit changes the hashes of only the seconds it touched; those render again and the rest stay.
//!
//! The player draws a cached segment's frames from its file (one picture filling the frame, decoded like any
//! source: App::cache_sync) and draws every other frame live, as before. The window's timeline marks each second
//! cached or not (ui.rs).
use crate::list::List;
use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Instant, SystemTime};
use studio_render::drawlist::Frame;
use studio_render::needs::{op_needs, Need};

/// A segment's length.
pub const SEG_S: f64 = 1.0;
/// Bumped when what a segment file holds changes for the same inputs.
const VERSION: &str = "preview-cache 1";
/// Files older than the newest this many bytes are removed at startup (the hashes the list uses are kept).
const KEEP_BYTES: u64 = 4 << 30;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Seg {
    Missing,
    Rendering,
    Ready,
    /// studio-render failed on it: drawn live (said once on stderr)
    Failed,
}

struct Job {
    seg: usize,
    hash: u64,
    child: Child,
    tmp: PathBuf,
    t0: Instant,
    doomed_checked: bool,
}

pub struct Cache {
    pub dir: PathBuf,
    exe: PathBuf,
    public: String,
    fonts: String,
    scale: f32,
    /// a segment file's size in pixels: the preview's composition surface
    pub size: (i32, i32),
    pub seg_len: usize,
    hashes: Vec<u64>,
    pub segs: Vec<Seg>,
    job: Option<Job>,
    /// studio-render failed on these hashes, this many times: tried again when nothing else is left, up to 3
    failed: HashMap<u64, u32>,
    /// seconds of wall time a segment takes to render, smoothed
    pub render_s: f64,
    pub rendered: u64,
    /// the last rehash, ms
    pub rehash_ms: f64,
    hold: Option<Instant>,
}

fn fnv(mut h: u64, bytes: &[u8]) -> u64 {
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

fn file_stamp(path: &str) -> String {
    match std::fs::metadata(path) {
        Ok(m) => {
            let t = m.modified().unwrap_or(SystemTime::UNIX_EPOCH);
            let ns = t.duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
            format!("{path}:{}:{ns}", m.len())
        }
        Err(_) => format!("{path}:missing"),
    }
}

impl Cache {
    /// None when studio-render is not beside this binary (it is built with it: cargo build --release).
    pub fn new(dir: PathBuf, public: &str, fonts: &str, scale: f32, size: (i32, i32)) -> Option<Cache> {
        let exe = std::env::current_exe().ok()?.with_file_name("studio-render");
        if !exe.is_file() {
            eprintln!("⚠ preview: no render cache ({} is not built)", exe.display());
            return None;
        }
        if let Err(e) = std::fs::create_dir_all(&dir) {
            eprintln!("⚠ preview: no render cache ({}: {e})", dir.display());
            return None;
        }
        Some(Cache {
            dir,
            exe,
            public: public.into(),
            fonts: fonts.into(),
            scale,
            size,
            seg_len: 30,
            hashes: vec![],
            segs: vec![],
            job: None,
            failed: HashMap::new(),
            render_s: 0.0,
            rendered: 0,
            rehash_ms: 0.0,
            hold: None,
        })
    }

    pub fn path_of(&self, hash: u64) -> PathBuf {
        self.dir.join(format!("{hash:016x}.mp4"))
    }
    /// The file of segment `k`, which may not be rendered yet.
    pub fn path(&self, k: usize) -> PathBuf {
        self.path_of(self.hashes[k])
    }
    pub fn seg_of(&self, i: usize) -> usize {
        i / self.seg_len
    }
    pub fn range(&self, k: usize, n: usize) -> std::ops::Range<usize> {
        (k * self.seg_len).min(n)..((k + 1) * self.seg_len).min(n)
    }
    /// The segment being rendered now.
    pub fn rendering(&self) -> Option<usize> {
        self.job.as_ref().map(|j| j.seg)
    }
    pub fn ready_count(&self) -> usize {
        self.segs.iter().filter(|s| **s == Seg::Ready).count()
    }

    /// Hash every segment of the list again (after a load, a reload or a patch) and see which are on disk. A job
    /// for a hash the list no longer has is stopped. `path_of` resolves a src to the file the export reads.
    pub fn rehash(&mut self, list: &List, path_of: impl Fn(&str) -> String) {
        let t_rehash = Instant::now();
        self.seg_len = (list.header.fps * SEG_S).round().max(1.0) as usize;
        let n = list.lines.len();
        let count = n.div_ceil(self.seg_len);
        let exe = file_stamp(&self.exe.to_string_lossy());
        let mut base = fnv(0xcbf29ce484222325, VERSION.as_bytes());
        base = fnv(base, format!("{exe}|{}|{}x{}|", self.scale, self.size.0, self.size.1).as_bytes());
        base = fnv(base, list.header_line.as_bytes());
        let mut stamps: HashMap<String, String> = HashMap::new();
        self.hashes.clear();
        for k in 0..count {
            let r = self.range(k, n);
            let mut h = base;
            let mut files: Vec<&str> = vec![];
            for i in r.clone() {
                h = fnv(h, list.lines[i].as_bytes());
                h = fnv(h, b"\n");
                for op in &list.original(i).ops {
                    let needs = op_needs(op, 1.0);
                    for n in [needs.picture, needs.matte].into_iter().flatten() {
                        let src = match n {
                            Need::Still(s) => s,
                            Need::Video { src, .. } => src,
                        };
                        if !files.contains(&src) {
                            files.push(src);
                        }
                    }
                }
            }
            files.sort();
            for src in files {
                let s = stamps.entry(src.to_string()).or_insert_with(|| file_stamp(&path_of(src)));
                h = fnv(h, s.as_bytes());
            }
            self.hashes.push(h);
        }
        let live: HashSet<u64> = self.hashes.iter().copied().collect();
        if let Some(j) = &mut self.job {
            if !live.contains(&j.hash) {
                let _ = j.child.kill();
                let _ = j.child.wait();
                let _ = std::fs::remove_file(&j.tmp);
                self.job = None;
            }
        }
        self.segs = (0..count)
            .map(|k| {
                let h = self.hashes[k];
                if self.path_of(h).is_file() {
                    Seg::Ready
                } else if self.job.as_ref().is_some_and(|j| j.hash == h) {
                    Seg::Rendering
                } else if self.failed.contains_key(&h) {
                    Seg::Failed
                } else {
                    Seg::Missing
                }
            })
            .collect();
        if let Some(j) = &mut self.job {
            j.seg = self.hashes.iter().position(|h| *h == j.hash).unwrap_or(j.seg);
        }
        self.rehash_ms = t_rehash.elapsed().as_secs_f64() * 1e3;
    }

    /// Remove the oldest segment files past KEEP_BYTES, but none the list uses now.
    pub fn trim(&self) {
        let keep: HashSet<PathBuf> = self.hashes.iter().map(|h| self.path_of(*h)).collect();
        let Ok(rd) = std::fs::read_dir(&self.dir) else { return };
        let mut files: Vec<(SystemTime, u64, PathBuf)> = rd
            .flatten()
            .filter_map(|e| {
                let m = e.metadata().ok()?;
                Some((m.modified().ok()?, m.len(), e.path()))
            })
            .collect();
        files.sort_by(|a, b| b.0.cmp(&a.0));
        let mut total = 0u64;
        for (t, len, p) in files {
            total += len;
            let stale_tmp =
                p.extension().is_some_and(|e| e == "tmp") && t.elapsed().map(|d| d.as_secs() > 600).unwrap_or(false);
            if (total > KEEP_BYTES && !keep.contains(&p)) || stale_tmp {
                let _ = std::fs::remove_file(&p);
            }
        }
    }

    /// Finish the job that ended (Some(its segment) when it rendered) and start the next: the first segment not on
    /// disk from `from` to the end, then from the start.
    pub fn poll(&mut self, list: &List, from: usize) -> Option<usize> {
        let mut done = None;
        if let Some(j) = &mut self.job {
            if chaos() > 0 && !j.doomed_checked && j.t0.elapsed().as_secs_f64() > 0.2 {
                j.doomed_checked = true;
                if chance(100) < chaos() {
                    let _ = j.child.kill();
                }
            }
            match j.child.try_wait() {
                Ok(None) => return None,
                Ok(Some(st)) => {
                    let j = self.job.take().unwrap();
                    let secs = j.t0.elapsed().as_secs_f64();
                    let ok = st.success() && std::fs::rename(&j.tmp, self.path_of(j.hash)).is_ok();
                    let at = self.hashes.get(j.seg).copied() == Some(j.hash);
                    if ok {
                        self.render_s = if self.rendered == 0 { secs } else { self.render_s * 0.8 + secs * 0.2 };
                        self.rendered += 1;
                        if at {
                            self.segs[j.seg] = Seg::Ready;
                            done = Some(j.seg);
                        }
                    } else {
                        let _ = std::fs::remove_file(&j.tmp);
                        let mut err = String::new();
                        if let Some(mut e) = j.child.stderr {
                            let _ = std::io::Read::read_to_string(&mut e, &mut err);
                        }
                        let err = err.trim().lines().last().unwrap_or("").to_string();
                        eprintln!("⚠ preview cache: second {} did not render ({st}): {err}", j.seg);
                        *self.failed.entry(j.hash).or_insert(0) += 1;
                        if at {
                            self.segs[j.seg] = Seg::Failed;
                        }
                    }
                }
                Err(_) => {
                    self.job = None;
                }
            }
        }
        let count = self.segs.len();
        if count == 0 {
            return done;
        }
        let from = from.min(count - 1);
        if chaos() > 0 {
            if self.hold.is_none() {
                self.hold = Some(Instant::now() + std::time::Duration::from_millis(chance(2000)));
            }
            if self.hold.is_some_and(|t| Instant::now() < t) {
                return done;
            }
            self.hold = None;
        }
        let order = || (from..count).chain(0..from);
        let next = order().find(|k| self.segs[*k] == Seg::Missing).or_else(|| {
            // a failure may have been passing (a crash, the GPU taken away): once all else is rendered, again
            order().find(|k| self.segs[*k] == Seg::Failed && self.failed.get(&self.hashes[*k]).is_some_and(|n| *n < 3))
        });
        if let Some(k) = next {
            match self.spawn(list, k) {
                Ok(j) => {
                    self.segs[k] = Seg::Rendering;
                    self.job = Some(j);
                }
                Err(e) => {
                    eprintln!("⚠ preview cache: could not start studio-render ({e:#})");
                    *self.failed.entry(self.hashes[k]).or_insert(0) += 1;
                    self.segs[k] = Seg::Failed;
                }
            }
        }
        done
    }

    fn spawn(&self, list: &List, k: usize) -> anyhow::Result<Job> {
        let hash = self.hashes[k];
        // written as .tmp (encode.rs names the container: -f mp4) and renamed when whole: a half-written mp4 has no
        // index yet
        let tmp = self.dir.join(format!("{hash:016x}.{}.tmp", std::process::id()));
        let mut child = Command::new("taskpolicy")
            .arg("-b")
            .arg(&self.exe)
            .args(["--drawlist", "-", "--public", &self.public, "--fonts", &self.fonts])
            .args(["--scale", &self.scale.to_string(), "--encoder", "vt", "--no-audio"])
            .arg("--out")
            .arg(&tmp)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()?;
        // studio-render reads a line, draws it: the lines go in from a thread so a full pipe never blocks the player
        let mut body = String::with_capacity(list.header_line.len() + self.seg_len * 2048);
        body += &list.header_line;
        body.push('\n');
        for i in self.range(k, list.lines.len()) {
            body += &list.lines[i];
            body.push('\n');
        }
        let mut stdin = child.stdin.take().expect("piped");
        std::thread::spawn(move || {
            let _ = stdin.write_all(body.as_bytes());
        });
        Ok(Job { seg: k, hash, child, tmp, t0: Instant::now(), doomed_checked: false })
    }

    /// The frame drawn for index `i` of segment `k`: the segment's picture at its place, filling the frame.
    pub fn frame(&self, list: &List, k: usize, i: usize) -> Frame {
        let j = i - k * self.seg_len;
        let t = j as f64 * 1e3 / list.header.fps;
        let (w, h) = self.size;
        let json = format!(
            r#"{{"frame":{},"ops":[{{"z":0,"layer":"cache","component":"cache","entry":0,"src":{},"srcTimeMs":{t},"alpha":false,"crop":{{"x":0,"y":0,"w":{w},"h":{h}}},"dst":{{"x":0,"y":0,"w":{},"h":{}}}}}]}}"#,
            list.original(i).frame,
            serde_json::to_string(&self.path(k).to_string_lossy()).unwrap(),
            list.header.width,
            list.header.height,
        );
        serde_json::from_str(&json).expect("a cached frame's op")
    }

    /// Stop the job (the window is closing).
    pub fn stop(&mut self) {
        if let Some(mut j) = self.job.take() {
            let _ = j.child.kill();
            let _ = j.child.wait();
            let _ = std::fs::remove_file(&j.tmp);
        }
    }
}

impl Drop for Cache {
    fn drop(&mut self) {
        self.stop();
    }
}

/// A pseudo-random number below `n` (test hooks only).
pub fn chance(n: u64) -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static S: AtomicU64 = AtomicU64::new(0x9e3779b97f4a7c15);
    let mut x = S.load(Ordering::Relaxed) ^ Instant::now().elapsed().as_nanos() as u64;
    x ^= x << 13;
    x ^= x >> 7;
    x ^= x << 17;
    S.store(x, Ordering::Relaxed);
    if n == 0 {
        0
    } else {
        x % n
    }
}

/// STUDIO_PREVIEW_CACHE_CHAOS=<percent>: that share of segment renders is killed part way (as a crash would end it),
/// and every render starts 0–2 s late, to see the cache's failures on purpose.
fn chaos() -> u64 {
    static C: std::sync::OnceLock<u64> = std::sync::OnceLock::new();
    *C.get_or_init(|| std::env::var("STUDIO_PREVIEW_CACHE_CHAOS").ok().and_then(|v| v.parse().ok()).unwrap_or(0))
}
