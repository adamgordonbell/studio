//! The player: the playhead and the clock, what the decoders are asked for, drawing a frame with the export's
//! draw code (draw::Renderer::compose), the window, input, frame comments, and reloading after a recompile.
use crate::ahead::Ahead;
use crate::audio::{Audio, Pcm};
use crate::bench::{Bench, Stats};
use crate::cache::{Cache, Seg};
use crate::gpuload::GpuLoad;
use crate::list::{List, Patch};
use crate::media::{self, Decoder};
use crate::ring::{self, Ring};
use crate::ui;
use anyhow::{anyhow, Context, Result};
use foreign_types_shared::{ForeignType, ForeignTypeRef};
use skia_safe::gpu::{self as sk_gpu, mtl};
use skia_safe::{ColorType, Image, Surface};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Write;
use std::sync::mpsc::{channel, Receiver};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};
use studio_render::decode::{Meta, PICK_LEAD_MS};
use studio_render::draw::Renderer;
use studio_render::drawlist::{Frame, Op};
use studio_render::gpu::Backend;
use studio_render::needs::{frame_videos, op_needs, Need};
use studio_render::overlay::{clock, timecode, Script};
use winit::dpi::{LogicalPosition, LogicalSize};
use winit::event_loop::{ActiveEventLoop, EventLoopProxy};
use winit::raw_window_handle::{HasWindowHandle, RawWindowHandle};
use winit::window::Window;

/// Height of the strip under the picture (timeline and readout), in points.
pub const BAR: f64 = 54.0;
/// Frames decoded ahead of the playhead while playing.
const AHEAD_PLAY: usize = 24;
/// A backward step that misses the cache decodes this many frames before it too, so the next steps hit.
const BACK_FILL: usize = 12;
/// Buffering (the frame due is not decoded): play on once this many frames from it are ready (or the rest of the
/// list is), so a stall is one wait, not a stutter of them.
const RESUME_AHEAD: usize = 12;
/// How far ahead of the playhead the ready-ahead bar looks.
pub const READY_LOOK: usize = 240;

/// Playing, but waiting on purpose: the frame due (`at`) is not decoded, so the sound is paused and the last frame
/// stays, under the buffering mark, until RESUME_AHEAD frames from `at` are ready. Never a stand-in picture.
pub struct Buffering {
    pub at: usize,
    pub since: Instant,
    pub ready: usize,
    pub need: usize,
    pub drawn: Instant,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Kind {
    Random,
    StepFwd,
    StepBack,
    Drag,
}

pub struct Pending {
    pub t0: Instant,
    pub kind: Kind,
    pub cached: bool,
}

/// What `motion preview` hands over (main.rs reads the flags).
pub struct Config {
    pub drawlist: String,
    pub public: String,
    pub fonts: String,
    pub out_dir: String,
    pub timeline: Option<String>,
    pub status: Option<String>,
    /// draw-list src → the file to decode instead (a preview proxy)
    pub proxies: HashMap<String, String>,
    pub scale: f32,
    pub width: f64,
    pub focus: bool,
    pub on_top: bool,
    pub volume: f32,
    pub threads: i32,
    pub title: String,
    /// draw the composition frame number as a code at the window's bottom right (ui::stamp), for scripts/glass
    pub stamp: bool,
    /// render the composition ahead into <out_dir>/preview-cache and play those seconds from there (cache.rs)
    pub cache: bool,
}

fn stamp(path: &str) -> Option<(SystemTime, u64)> {
    std::fs::metadata(path).ok().map(|m| (m.modified().unwrap_or(SystemTime::UNIX_EPOCH), m.len()))
}

pub struct App {
    pub cfg: Config,
    proxy: EventLoopProxy<()>,
    pub list: List,
    list_stamp: Option<(SystemTime, u64)>,
    pub script: Script,
    timeline_stamp: Option<(SystemTime, u64)>,
    /// the compile's own line (compiling, failed: …), from the status file
    pub status: String,
    status_stamp: Option<(SystemTime, u64)>,
    last_poll: Instant,
    reloading: Option<(Instant, Receiver<Result<List>>)>,
    patch_stamp: Option<(SystemTime, u64)>,
    /// a patch being read: when its file change was seen
    patching: Option<(Instant, Receiver<Result<Patch>>)>,
    /// a reload swapped in, waiting for its first exact frame: when the file change was seen
    reload_shown: Option<Instant>,
    mixing: Option<Receiver<Result<Pcm>>>,

    pub r: Renderer,
    /// the composition-size frame, drawn exactly as the export draws it
    surface: Surface,
    pub decoders: HashMap<String, Decoder>,
    metas: HashMap<(String, bool), Arc<Meta>>,
    /// the op stacks already drawn once (warm): a reload warms only new ones
    warmed: HashSet<Vec<String>>,
    /// uploaded pictures: (src, frame key, mips)
    uploads: HashMap<(String, i64, bool), Image>,
    /// the last picture of each source, shown while its next frame decodes
    last_img: HashMap<String, Image>,
    /// heavy layers (a photo card's entrance) drawn before their frames are due (ahead.rs)
    pub ahead: Ahead,
    pub audio: Audio,
    /// the GPU's utilization and this player's share of it, sampled once a second (gpuload.rs)
    pub gpu: GpuLoad,
    /// frames presented while playing, as their drawables reach the screen: (composition frame, when it was due
    /// and when it appeared, CACurrentMediaTime s; 0: never shown)
    on_screen: Arc<Mutex<Vec<(u32, f64, f64)>>>,
    /// this play run's trouble by composition second: (dropped, late on screen, GPU % then, own GPU % then)
    pub trouble: BTreeMap<u32, (u64, u64, f64, f64)>,
    /// the latest trouble, said in the window for a while
    pub trouble_note: Option<(String, Instant)>,
    /// the GPU is busy with other apps' work (the amber badge)
    pub gpu_badge: bool,
    /// the window is hidden: the window server shows none of its frames
    pub occluded: bool,
    /// when the last tick ended (STUDIO_PREVIEW_TRACE: a long wait for the next one is said)
    tick_end: Option<Instant>,

    window: Option<Arc<Window>>,
    layer: Option<metal::MetalLayer>,
    pub win_px: (i32, i32),
    pub scale: f64,
    pub font: skia_safe::Font,

    pub playing: bool,
    pub cur: usize,
    /// the frame on screen and whether every picture in it was the frame asked for
    pub shown: Option<(usize, bool)>,
    /// the frame being put on screen now: every picture in it the frame asked for (the window marks it when not)
    pub drawing_exact: bool,
    /// paused: the frame the decoders were last aimed ahead of
    idle_planned: Option<usize>,
    pub dirty: bool,
    pub woke: bool,
    pub quit: bool,
    cursor: (f64, f64),
    pub shift: bool,
    pub cmd: bool,
    pub dragging: bool,
    pub drag_to: Option<usize>,
    /// playing and waiting for frames (see Buffering)
    pub buffering: Option<Buffering>,
    /// the last frame dropped while playing (the state dot is red for a second after)
    pub last_drop: Option<Instant>,
    /// finished frames drawn ahead while playing, and the thread that shows them at their refresh (ring.rs)
    ring: Option<Ring>,
    /// the last frame drawn into the ring this play run
    composed: Option<usize>,
    /// buffering began: draw the frame on screen once more under the mark (the surface may hold one drawn ahead)
    redraw_shown: bool,
    /// the display's refresh period, s
    pub refresh: f64,
    /// playing with the ring: the sound's clock as an offset from CACurrentMediaTime (s), smoothed: the estimate
    /// steps with each audio buffer (~10 ms), more than the presenter's cadence can follow
    clock_offset: Option<f64>,
    /// the last frames' lag on screen (s), and the last frame shown (frame, presentedTime)
    recent_lag: std::collections::VecDeque<f64>,
    last_shown_at: Option<(u32, f64)>,
    /// this play run, for the line logged when it stops (see `log_play_run`)
    run: PlayRun,
    last_grain: Instant,
    pub note: Option<String>,
    pub comments: u32,
    pub flash: Option<(String, Instant)>,

    pub pending: Option<Pending>,
    pub last_lat: f64,
    pub fps_now: f64,
    last_present: Option<Instant>,
    pub shot: Option<String>,
    pub stats: Stats,
    pub bench: Option<Bench>,
    /// the render cache (cache.rs): None when off
    pub cache: Option<Cache>,
    /// the cached segments drawn from their files now (near the playhead), with the file each is decoded from
    cached_segs: HashMap<usize, String>,
}

/// Cached segments drawn from their files: the playhead's, the one before and this many after (each a decoder).
const CACHE_WINDOW: usize = 6;

impl App {
    pub fn new(cfg: Config, bench: Option<Bench>, proxy: EventLoopProxy<()>) -> Result<App> {
        let t0 = Instant::now();
        let list = List::load(&cfg.drawlist)?;
        let list_stamp = stamp(&cfg.drawlist);
        let script = cfg.timeline.as_deref().map(Script::load).unwrap_or_default();
        let timeline_stamp = cfg.timeline.as_deref().and_then(stamp);
        let backend = Backend::new("metal")?;
        let k = list.header.render_scale * cfg.scale;
        let mut r = Renderer::new(backend, &cfg.public, &cfg.fonts, k);
        // the draw list's own font files and fallback chain, as studio-render draws with (docs/fonts.md)
        r.fonts.use_header(&list.header_line, &cfg.public)?;
        let (w, h) = ((list.header.width as f32 * k).round() as i32, (list.header.height as f32 * k).round() as i32);
        let surface = r.backend.surface(w, h)?;
        let ahead = Ahead::new(&list.frames, r.k);
        let audio = Audio::start(cfg.volume);
        let tf = studio_render::overlay::mono();
        let mut app = App {
            proxy,
            list,
            list_stamp,
            script,
            timeline_stamp,
            status: String::new(),
            status_stamp: None,
            last_poll: Instant::now(),
            reloading: None,
            // a patch left from before this window opened is not for its list
            patch_stamp: stamp(&format!(
                "{}.patch.jsonl",
                cfg.drawlist.strip_suffix(".jsonl").unwrap_or(&cfg.drawlist)
            )),
            patching: None,
            reload_shown: None,
            mixing: None,
            r,
            surface,
            decoders: HashMap::new(),
            metas: HashMap::new(),
            warmed: HashSet::new(),
            uploads: HashMap::new(),
            last_img: HashMap::new(),
            ahead,
            audio,
            gpu: GpuLoad::start(),
            on_screen: Arc::new(Mutex::new(Vec::new())),
            trouble: BTreeMap::new(),
            trouble_note: None,
            gpu_badge: false,
            occluded: false,
            tick_end: None,
            window: None,
            layer: None,
            win_px: (0, 0),
            scale: 1.0,
            font: skia_safe::Font::from_typeface(tf, 11.0),
            playing: false,
            cur: 0,
            shown: None,
            drawing_exact: true,
            idle_planned: None,
            dirty: true,
            woke: false,
            quit: false,
            cursor: (0.0, 0.0),
            shift: false,
            cmd: false,
            dragging: false,
            drag_to: None,
            buffering: None,
            last_drop: None,
            ring: None,
            composed: None,
            redraw_shown: false,
            refresh: 1.0 / 60.0,
            clock_offset: None,
            recent_lag: Default::default(),
            last_shown_at: None,
            run: PlayRun::default(),
            last_grain: Instant::now(),
            note: None,
            comments: 0,
            flash: None,
            pending: None,
            last_lat: 0.0,
            fps_now: 0.0,
            last_present: None,
            shot: None,
            stats: Stats::default(),
            bench,
            cache: None,
            cached_segs: HashMap::new(),
            cfg,
        };
        if app.cfg.cache {
            let dir = std::path::Path::new(&app.cfg.out_dir).join("preview-cache");
            app.cache = Cache::new(dir, &app.cfg.public, &app.cfg.fonts, app.cfg.scale, (w, h));
            app.rehash_cache();
            if let Some(c) = &app.cache {
                c.trim();
            }
        }
        app.open_decoders()?;
        app.cache_sync();
        app.mix_audio();
        app.plan(0..8);
        app.stats.startup_ms = t0.elapsed().as_secs_f64() * 1e3;
        Ok(app)
    }

    // ---- the render cache (cache.rs) ----

    fn rehash_cache(&mut self) {
        if let Some(c) = &mut self.cache {
            let r = &self.r;
            c.rehash(&self.list, |s| r.pool.path(s));
        }
    }

    /// Draw the cached segments near the playhead from their files, and every other frame live: a segment comes
    /// in when it is rendered and near, and goes (its frames the list's own again, its decoder closed) when the
    /// playhead leaves it behind or an edit changed it.
    fn cache_sync(&mut self) {
        let Some(c) = &self.cache else { return };
        if c.segs.is_empty() {
            return;
        }
        let n = self.len();
        let cs = c.seg_of(self.cur);
        let (lo, hi) = (cs.saturating_sub(1), (cs + CACHE_WINDOW + 1).min(c.segs.len()));
        let want: HashMap<usize, String> = (lo..hi)
            .filter(|k| c.segs[*k] == Seg::Ready)
            .map(|k| (k, c.path(k).to_string_lossy().into_owned()))
            .collect();
        let leave: Vec<(usize, String)> =
            self.cached_segs.iter().filter(|(k, p)| want.get(k) != Some(p)).map(|(k, p)| (*k, p.clone())).collect();
        let come: Vec<(usize, String)> =
            want.iter().filter(|(k, p)| self.cached_segs.get(k) != Some(p)).map(|(k, p)| (*k, p.clone())).collect();
        if leave.is_empty() && come.is_empty() {
            return;
        }
        let mut changed: Vec<usize> = vec![];
        for (k, path) in leave {
            self.cached_segs.remove(&k);
            self.decoders.remove(&path);
            self.uploads.retain(|u, _| u.0 != path);
            self.last_img.remove(&path);
            for i in c.range(k, n) {
                if self.list.restore(i) {
                    changed.push(i);
                }
            }
        }
        let (w, h) = c.size;
        for (k, path) in come {
            let meta = Arc::new(Meta {
                path: path.clone(),
                width: w,
                height: h,
                alpha: false,
                full_range: false,
                bt601: false,
                ten_bit: false,
                out_pix_fmt: "yuv420p",
                codec: "h264".into(),
                pix_fmt: "yuv420p".into(),
            });
            let p = self.proxy.clone();
            let d = match Decoder::open(
                meta,
                self.cfg.threads,
                Arc::new(move || {
                    let _ = p.send_event(());
                }),
            ) {
                Ok(d) => d,
                Err(e) => {
                    eprintln!("⚠ preview cache: {e:#}");
                    continue;
                }
            };
            self.decoders.insert(path.clone(), d);
            for i in c.range(k, n) {
                let f = c.frame(&self.list, k, i);
                self.list.substitute(i, f);
                changed.push(i);
            }
            self.cached_segs.insert(k, path);
        }
        if changed.is_empty() {
            return;
        }
        self.ahead.reset_frames(&self.list.frames, self.r.k, &changed);
        let span = if self.playing { AHEAD_PLAY } else { 8 };
        self.plan(self.cur..self.cur + span);
        if !self.playing && changed.contains(&self.cur) {
            self.shown = None;
            self.dirty = true;
        }
    }

    // ---- sources ----

    fn file_of(&self, src: &str) -> String {
        self.cfg.proxies.get(src).cloned().unwrap_or_else(|| self.r.pool.path(src))
    }

    /// A decoder for every video the list shows; one whose file changed since it was opened is opened again.
    fn open_decoders(&mut self) -> Result<()> {
        let want = self.list.videos();
        let names: HashSet<&String> = want.iter().map(|(s, _)| s).collect();
        self.decoders.retain(|k, _| names.contains(k));
        for (src, alpha) in &want {
            let file = self.file_of(src);
            let now = media::stamp(&file);
            if let Some(d) = self.decoders.get(src) {
                if d.stamp == now && d.meta.alpha == *alpha && d.meta.path == file {
                    continue;
                }
            }
            let key = (file.clone(), *alpha);
            let meta = match self.metas.get(&key) {
                Some(m) if self.decoders.get(src).map(|d| d.stamp == now).unwrap_or(true) => m.clone(),
                _ => {
                    let m = Arc::new(Meta::probe(&file, *alpha)?);
                    self.metas.insert(key, m.clone());
                    m
                }
            };
            let p = self.proxy.clone();
            let d = Decoder::open(
                meta,
                self.cfg.threads,
                Arc::new(move || {
                    let _ = p.send_event(());
                }),
            )
            .with_context(|| format!("opening {src}"))?;
            self.decoders.insert(src.clone(), d);
            self.uploads.retain(|k, _| &k.0 != src);
            self.last_img.remove(src);
        }
        Ok(())
    }

    fn mix_audio(&mut self) {
        let tracks = self.list.header.audio.clone();
        let public = self.cfg.public.clone();
        let to_ms = self.list.duration_ms;
        let (tx, rx) = channel();
        let p = self.proxy.clone();
        std::thread::spawn(move || {
            let path = |s: &str| if s.starts_with('/') { s.to_string() } else { format!("{public}/{s}") };
            let _ = tx.send(Pcm::mix(&tracks, &path, to_ms));
            let _ = p.send_event(());
        });
        self.mixing = Some(rx);
    }

    // ---- window ----

    pub fn open_window(&mut self, el: &ActiveEventLoop) -> Result<()> {
        if self.window.is_some() {
            return Ok(());
        }
        let w = self.cfg.width;
        let h = (w * self.list.header.height as f64 / self.list.header.width as f64).round() + BAR;
        let attrs = Window::default_attributes()
            .with_title(&self.cfg.title)
            .with_inner_size(LogicalSize::new(w, h))
            .with_min_inner_size(LogicalSize::new(320.0, 180.0 + BAR))
            .with_position(LogicalPosition::new(40.0, 60.0))
            .with_resizable(true)
            .with_active(self.cfg.focus);
        let window = Arc::new(el.create_window(attrs)?);
        let Backend::Metal(g) = &self.r.backend else { return Err(anyhow!("the preview needs Metal")) };
        let layer = metal::MetalLayer::new();
        layer.set_device(g.metal_device());
        layer.set_pixel_format(metal::MTLPixelFormat::BGRA8Unorm);
        layer.set_presents_with_transaction(false);
        layer.set_framebuffer_only(false); // so a screenshot can be read back
        layer.set_opaque(true);
        unsafe {
            use objc2::runtime::AnyObject;
            // the frame's numbers are sRGB-encoded, as the export writes them: say so, or a P3 panel oversaturates
            let cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
            let lp = layer.as_ptr() as *mut AnyObject;
            let _: () = objc2::msg_send![lp, setColorspace: cs];
            CGColorSpaceRelease(cs);
            match window.window_handle()?.as_raw() {
                RawWindowHandle::AppKit(h) => {
                    let view = h.ns_view.as_ptr() as *mut AnyObject;
                    let _: () = objc2::msg_send![view, setWantsLayer: true];
                    let _: () = objc2::msg_send![view, setLayer: lp];
                    if self.cfg.on_top {
                        let win: *mut AnyObject = objc2::msg_send![view, window];
                        if !win.is_null() {
                            let _: () = objc2::msg_send![win, setLevel: 3isize]; // NSFloatingWindowLevel
                            let _: () = objc2::msg_send![win, orderFrontRegardless];
                        }
                    }
                }
                _ => return Err(anyhow!("not an AppKit window")),
            }
        }
        unsafe {
            use objc2::runtime::AnyObject;
            if let RawWindowHandle::AppKit(h) = window.window_handle()?.as_raw() {
                let view = h.ns_view.as_ptr() as *mut AnyObject;
                let win: *mut AnyObject = objc2::msg_send![view, window];
                let screen: *mut AnyObject =
                    if win.is_null() { std::ptr::null_mut() } else { objc2::msg_send![win, screen] };
                if !screen.is_null() {
                    let fps: isize = objc2::msg_send![screen, maximumFramesPerSecond];
                    if fps > 0 {
                        self.refresh = 1.0 / fps as f64;
                    }
                }
            }
        }
        self.window = Some(window);
        self.layer = Some(layer);
        self.resized();
        self.warm();
        Ok(())
    }

    pub fn resized(&mut self) {
        let (Some(w), Some(l)) = (&self.window, &self.layer) else { return };
        let s = w.inner_size();
        self.scale = w.scale_factor();
        self.win_px = (s.width.max(1) as i32, s.height.max(1) as i32);
        l.set_drawable_size(core_graphics_types::geometry::CGSize::new(s.width as f64, s.height as f64));
        // the ring's pictures are the window's size: new ones (play goes on, drawn again from the clock)
        let l = l.clone();
        self.ring = None;
        self.composed = None;
        if std::env::var("STUDIO_PREVIEW_RING").as_deref() != Ok("0") {
            if let Backend::Metal(g) = &self.r.backend {
                let p = self.proxy.clone();
                let wake: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
                    let _ = p.send_event(());
                });
                self.ring = Some(Ring::new(
                    g.metal_device(),
                    g.queue().clone(),
                    l,
                    self.win_px,
                    self.refresh,
                    self.on_screen.clone(),
                    wake,
                ));
            }
        }
        self.font.set_size(11.0 * self.scale as f32);
        self.dirty = true;
    }

    /// Draw each kind of op stack in the list once, with grey stand-ins for the pictures, so Skia builds its Metal
    /// pipelines now rather than in the middle of playback (a first graded, blurred, rounded picture stalls for as
    /// long as its shaders take to compile).
    fn warm(&mut self) {
        self.warm_frames(0..self.list.frames.len());
    }

    /// warm, for these frames only (a patch's)
    fn warm_frames(&mut self, idxs: impl IntoIterator<Item = usize>) {
        let t = Instant::now();
        let mut greys: HashMap<(String, bool), Image> = HashMap::new();
        let mut seen = std::mem::take(&mut self.warmed);
        let mut kinds = 0;
        for fi in idxs {
            let f = &self.list.frames[fi];
            let sig: Vec<String> = f.ops.iter().map(|o| self.signature(o)).collect();
            if !seen.insert(sig) {
                continue;
            }
            let mut images = Vec::with_capacity(f.ops.len());
            // this frame's own mattes, never the last rendered frame's, which set_mattes left by op index: grey
            // stand-ins for every video, the real image for a still (as render() does)
            let mut mattes = Vec::with_capacity(f.ops.len());
            for op in &f.ops {
                let n = op_needs(op, self.r.k);
                let mut input = |need: Option<Need>| match need {
                    Some(Need::Still(src)) => self.r.still(src),
                    Some(Need::Video { src, mips, .. }) => grey(&mut self.r, &self.decoders, &mut greys, src, mips),
                    None => None,
                };
                images.push(input(n.picture));
                mattes.push(input(n.matte));
            }
            self.r.set_mattes(mattes);
            let f = &self.list.frames[fi];
            if let Err(e) = self.r.compose(self.surface.canvas(), &self.list.header, f, &images) {
                eprintln!("⚠ preview: warm-up of frame {}: {e:#}", f.frame);
            }
            self.r.backend.flush();
            kinds += 1;
        }
        if let Backend::Metal(g) = &mut self.r.backend {
            let _ = g.ctx.flush_submit_and_sync_cpu();
        }
        // the next render sets its own; until then no stand-in is left by op index
        self.r.set_mattes(Vec::new());
        self.warmed = seen;
        self.stats.warm_ms += t.elapsed().as_secs_f64() * 1e3;
        self.stats.warm_kinds += kinds;
    }

    fn signature(&self, o: &Op) -> String {
        match o {
            Op::Picture(p) => {
                let fx: String = p
                    .effects
                    .iter()
                    .map(|e| match e {
                        studio_render::drawlist::Effect::Grade { .. } => "g".to_string(),
                        // the look and teeth are runtime shaders (effects.rs): one kind each, and a LUT is a
                        // child shader of its own
                        studio_render::drawlist::Effect::Look(l) => format!("l{}", l.lut.is_some()),
                        studio_render::drawlist::Effect::Teeth(_) => "t".to_string(),
                        studio_render::drawlist::Effect::Blur { stage, group, .. } => {
                            format!("b{stage}{}", group.is_some())
                        }
                        studio_render::drawlist::Effect::Smear { kind, samples, .. } => format!("s{kind}{samples}"),
                        studio_render::drawlist::Effect::ZoomBlur { group, .. } => format!("z{group}"),
                    })
                    .collect();
                format!(
                    "p{}{}{}|{fx}|{}{}{}{}{}{}{}|{}|{}",
                    p.src,
                    p.still,
                    p.alpha,
                    p.corner_radius.rx > 0.0,
                    p.opacity < 1.0,
                    p.blend.as_deref().unwrap_or(""),
                    p.border.is_some(),
                    p.shadow.is_some(),
                    p.rotation.is_some(),
                    p.clip.is_some(),
                    p.layers.len(),
                    self.r.wants_mips(p)
                )
            }
            Op::Fill(f) => {
                format!("f{}{}{}{}", f.corner_radius.rx > 0.0, f.border.is_some(), f.shadow.is_some(), f.layers.len())
            }
            Op::Caption(c) => format!("c{}{}{}", c.plate.is_some(), c.stroke_ratio.is_some(), c.text_shadow.is_some()),
            // an occluder: the picture and its matte (layers.rs); a text run through type.rs
            Op::Occluder(_) => "o".to_string(),
            Op::Text(t) => format!("t{}{}", t.stroke.is_some(), t.shadow.is_some()),
            // a mark's strokes (stroke.rs): what changes the pipeline is the blend, the shadow and the cap
            Op::Stroke(s) => format!("s{}{}{}", s.blend.as_deref().unwrap_or(""), s.shadow.is_some(), s.cap),
            // a chart's line or area (path.rs)
            Op::Path(p) => format!("p{}{}{}", p.stroke.is_some(), p.fill.is_some(), p.blur.is_some()),
        }
    }

    // ---- time ----

    pub fn fps(&self) -> f64 {
        self.list.header.fps
    }
    pub fn len(&self) -> usize {
        self.list.frames.len()
    }
    /// The composition frame number at index `i`.
    pub fn frame_no(&self, i: usize) -> u32 {
        self.list.frames[i].frame
    }
    /// Composition time of index `i`, ms.
    pub fn ms(&self, i: usize) -> f64 {
        self.frame_no(i) as f64 * 1e3 / self.fps()
    }

    /// Tell each decoder which of its frames to have, in the order of the timeline frames given.
    fn plan(&mut self, idxs: std::ops::Range<usize>) {
        let idxs = idxs.start.min(self.len())..idxs.end.min(self.len());
        let mut wanted: HashMap<&str, Vec<f64>> = HashMap::new();
        for i in idxs {
            // every video frame the export decodes for this frame: pictures and mattes (studio_render::needs)
            for (src, t) in frame_videos(&self.list.frames[i], self.r.k).filter_map(|n| n.video()) {
                let t = t + PICK_LEAD_MS;
                let v = wanted.entry(src).or_default();
                if !v.iter().any(|x| (x - t).abs() < 1e-6) {
                    v.push(t);
                }
            }
        }
        let cur = &self.list.frames[self.cur];
        for (src, d) in &self.decoders {
            let w = wanted.remove(src.as_str()).unwrap_or_default();
            let center = frame_videos(cur, self.r.k)
                .filter_map(|n| n.video())
                .find_map(|(s, t)| (s == src).then_some(t + PICK_LEAD_MS))
                .or(w.first().copied());
            match center {
                Some(c) => d.want(w, c),
                None => d.want(w, f64::NAN),
            }
        }
    }

    pub fn all_cached(&self, i: usize) -> bool {
        frame_videos(&self.list.frames[i], self.r.k)
            .filter_map(|n| n.video())
            .all(|(src, t)| self.decoders.get(src).map(|d| d.has(t + PICK_LEAD_MS)).unwrap_or(true))
    }

    // ---- transport ----

    /// One stderr line per play run, so a stutter can be told from the video itself: how long it played, frames shown,
    /// dropped (and where, as composition frames), shown late (a neighbouring picture), catch-ups, and the load average.
    fn log_play_run(&mut self) {
        let r = &self.run;
        let Some(t0) = r.t0 else { return };
        let secs = t0.elapsed().as_secs_f64();
        let shown = self.stats.presented - r.presented0;
        let dropped = self.stats.dropped - r.dropped0;
        let stale = self.stats.stale - r.stale0;
        let buffered = self.stats.buffered - r.buffered0;
        let buffered_s = (self.stats.buffered_ms - r.buffered_ms0) / 1e3;
        let fps = if secs > 0.0 { shown as f64 / secs } else { 0.0 };
        let first = self.list.frames.get(r.from).map(|f| f.frame).unwrap_or(0);
        let last = self.list.frames.get(self.cur).map(|f| f.frame).unwrap_or(0);
        let at = if r.drops.is_empty() {
            String::new()
        } else {
            let mut v: Vec<String> = r.drops.iter().take(12).map(|(f, n)| format!("{f}+{n}")).collect();
            if r.drops.len() > 12 {
                v.push(format!("… {} more", r.drops.len() - 12));
            }
            format!("  at {}", v.join(" "))
        };
        let mut load = [0f64; 3];
        let load = if unsafe { libc::getloadavg(load.as_mut_ptr(), 3) } == 3 {
            format!("  load {:.1} {:.1} {:.1}", load[0], load[1], load[2])
        } else {
            String::new()
        };
        let range = |v: Vec<f64>| {
            let lo = v.iter().copied().fold(f64::INFINITY, f64::min);
            let hi = v.iter().copied().fold(f64::NEG_INFINITY, f64::max);
            if v.is_empty() {
                "?".to_string()
            } else if (hi - lo).abs() < 0.5 {
                format!("{lo:.0}%")
            } else {
                format!("{lo:.0}–{hi:.0}%")
            }
        };
        let gpu = format!(
            "  gpu {} (own {})",
            range(r.gpu.iter().map(|g| g.0).collect()),
            range(r.gpu.iter().map(|g| g.1).collect())
        );
        let late_screen = r.late_screen;
        eprintln!(
            "▶ play f{first}–f{last} {secs:.1}s: {shown} shown ({fps:.1} fps), dropped {dropped}, late {stale}, late on screen {late_screen}, buffered {buffered}× ({buffered_s:.1} s){gpu}{load}{at}"
        );
        self.run = PlayRun::default();
    }

    pub fn toggle_play(&mut self) {
        if self.playing {
            self.playing = false;
            self.end_buffering(false);
            self.audio.pause();
            self.stop_ring();
            self.stats.end_play();
            self.log_play_run();
        } else {
            if self.cur + 1 >= self.len() {
                self.cur = 0;
            }
            self.pending = None;
            self.playing = true;
            self.composed = None;
            self.stats.start_play();
            self.run = PlayRun::start(self.cur, &self.stats);
            self.trouble.clear();
            self.plan(self.cur..self.cur + AHEAD_PLAY);
            // as a video site does: frames ready before the sound starts, or wait for them, visibly
            let need = (self.len() - self.cur).min(RESUME_AHEAD);
            if self.ready_ahead(self.cur, need) < need {
                self.start_buffering(self.cur);
            } else {
                self.audio.play(self.ms(self.cur));
            }
        }
        self.dirty = true;
    }

    /// Stop the presenter and empty the ring: the playhead goes back to the frame on screen, drawn again there.
    fn stop_ring(&mut self) {
        let Some(r) = &self.ring else { return };
        let (shown, unshown) = r.stop();
        // drawn ahead but never shown: not counted as presented
        self.stats.presented = self.stats.presented.saturating_sub(unshown);
        if let Some(shown) = shown {
            self.cur = shown;
            self.redraw_shown = true;
        }
        self.composed = None;
        self.clock_offset = None;
        self.dirty = true;
    }

    /// Playing with a ring: draw the frames after the last one drawn into free slots, from the clock's frame `now`
    /// on, while they are decoded (two a tick at most, so the loop stays quick). A frame the clock has passed before
    /// it was drawn is dropped; the clock's own frame not decoded and nothing left in the ring: buffer.
    fn compose_ahead(&mut self, now: usize, pick_ms: f64) {
        let mut next = self.composed.map(|c| c + 1).unwrap_or(now);
        if next < now {
            let n = (now - next) as u64;
            self.stats.dropped += n;
            self.run.drop_at(self.list.frames[next].frame as u64, n);
            let at = self.list.frames[next].frame;
            self.note_trouble(at, n, 0);
            self.last_drop = Some(Instant::now());
            next = now;
        }
        let mut drawn = 0;
        while next < self.len() && next <= now + ring::RING && drawn < 2 {
            let Some(slot) = self.ring.as_ref().and_then(|r| r.free()) else { break };
            if !self.all_cached(next) {
                if next <= now {
                    self.start_buffering(next);
                    return;
                }
                break;
            }
            self.compose_into(slot, next, pick_ms);
            self.composed = Some(next);
            next += 1;
            drawn += 1;
        }
        self.plan(next.min(self.len() - 1)..next + AHEAD_PLAY);
    }

    /// Draw frame `i` and the window round it into ring slot `slot`, and hand it to the presenter.
    fn compose_into(&mut self, slot: usize, i: usize, pick_ms: f64) {
        let t = Instant::now();
        self.cur = i;
        let exact = self.render();
        self.drawing_exact = exact;
        let Some(r) = &self.ring else { return };
        let tex = r.tex[slot].clone();
        let (w, h) = r.size;
        let info = unsafe { mtl::TextureInfo::new(tex.as_ptr() as mtl::Handle) };
        let target = sk_gpu::backend_render_targets::make_mtl((w, h), &info);
        let Backend::Metal(g) = &mut self.r.backend else { return };
        let Some(mut surf) = sk_gpu::surfaces::wrap_backend_render_target(
            &mut g.ctx,
            &target,
            sk_gpu::SurfaceOrigin::TopLeft,
            ColorType::BGRA8888,
            None,
            None,
        ) else {
            return;
        };
        let frame = self.surface.image_snapshot();
        ui::draw(surf.canvas(), &frame, self);
        drop(frame);
        drop(surf);
        let Backend::Metal(g) = &mut self.r.backend else { return };
        let _ = g.ctx.flush_and_submit();
        let draw_ms = t.elapsed().as_secs_f64() * 1e3;
        if let Some(r) = &self.ring {
            r.ready(slot, i, self.frame_no(i), self.ms(i));
        }
        let start = self.ms(i);
        self.stats.frame(pick_ms - start, self.audio.clock_ms() - start, draw_ms, 0.0, exact, 1e3 / self.fps());
        if trace() && draw_ms > 1e3 / self.fps() {
            eprintln!("· f{} drawn into the ring in {draw_ms:.1} ms", self.frame_no(i));
        }
        self.shown = Some((i, exact));
    }

    /// Frames from `from` on that are decoded, in a row, up to `limit`.
    pub fn ready_ahead(&self, from: usize, limit: usize) -> usize {
        (from..(from + limit).min(self.len())).take_while(|&i| self.all_cached(i)).count()
    }

    /// The frame due, `at`, is not decoded: pause the sound and wait for it (and some after it) visibly.
    fn start_buffering(&mut self, at: usize) {
        self.audio.pause();
        self.stop_ring();
        self.stats.buffered += 1;
        self.plan(at..at + AHEAD_PLAY);
        let need = (self.len() - at).min(RESUME_AHEAD);
        self.buffering = Some(Buffering { at, since: Instant::now(), ready: 0, need, drawn: Instant::now() });
        self.dirty = true;
        if trace() {
            eprintln!("· buffering at f{}", self.frame_no(at));
        }
    }

    /// The wait is over (or play stopped): count it; `resume` plays on from the frame it waited for.
    fn end_buffering(&mut self, resume: bool) {
        let Some(b) = self.buffering.take() else { return };
        self.stats.buffered_ms += b.since.elapsed().as_secs_f64() * 1e3;
        if resume {
            self.cur = b.at;
            self.composed = None;
            self.audio.play(self.ms(b.at));
            self.last_present = None;
        }
        self.dirty = true;
    }

    /// Move the paused playhead: plan the decode, play a grain, start the latency timer.
    pub fn seek(&mut self, i: usize, kind: Kind) {
        if self.playing {
            self.toggle_play();
        }
        let i = i.min(self.len() - 1);
        if i == self.cur && self.shown == Some((i, true)) {
            self.drag_to = None;
            return;
        }
        if kind != Kind::Drag || self.last_grain.elapsed() > Duration::from_millis(40) {
            self.audio.grain(self.ms(i), 60.0);
            self.last_grain = Instant::now();
        }
        self.dirty = true;
        self.drag_to = None;
        if kind == Kind::Drag && self.pending.as_ref().map(|p| p.kind == Kind::Drag).unwrap_or(false) {
            // a drag's seek is in flight: let it land and be shown, then go where the hand is by then. Chasing
            // every mouse position restarts the decoders each time and nothing is ever shown.
            self.drag_to = Some(i);
            return;
        }
        self.cur = i;
        let cached = self.all_cached(i);
        self.pending = Some(Pending { t0: Instant::now(), kind, cached });
        match kind {
            Kind::StepFwd => self.plan(i..i + 8),
            Kind::StepBack if cached => self.plan(i..i + 1),
            Kind::StepBack => {
                // the frame itself first, then the ones before it that the same decode passes through
                self.plan(i..i + 2);
                let from = i.saturating_sub(BACK_FILL);
                let mut order: Vec<usize> = vec![i];
                order.extend((from..i).rev());
                self.plan_order(&order);
            }
            Kind::Random | Kind::Drag => self.plan(i..i + 4),
        }
    }

    fn plan_order(&mut self, order: &[usize]) {
        let mut wanted: HashMap<String, Vec<f64>> = HashMap::new();
        for &i in order {
            for op in &self.list.frames[i].ops {
                if let Op::Picture(p) = op {
                    if !p.still {
                        wanted.entry(p.src.clone()).or_default().push(p.src_time_ms + PICK_LEAD_MS);
                    }
                }
            }
        }
        for (src, w) in wanted {
            if let Some(d) = self.decoders.get(&src) {
                let c = w[0];
                d.want(w, c);
            }
        }
    }

    pub fn head(&self) -> usize {
        self.drag_to.unwrap_or(self.cur)
    }

    pub fn step(&mut self, n: i64) {
        let to = (self.cur as i64 + n).clamp(0, self.len() as i64 - 1) as usize;
        let kind = if n == 1 {
            Kind::StepFwd
        } else if n == -1 {
            Kind::StepBack
        } else {
            Kind::Random
        };
        self.seek(to, kind);
    }

    // ---- input ----

    fn bar_frame(&self, x: f64) -> usize {
        let w = self.win_px.0 as f64;
        ((x / w).clamp(0.0, 1.0) * (self.len() - 1) as f64).round() as usize
    }
    pub fn on_mouse_move(&mut self, x: f64, y: f64) {
        self.cursor = (x, y);
        if self.dragging {
            self.seek(self.bar_frame(x), Kind::Drag);
        }
    }
    pub fn on_mouse(&mut self, down: bool) {
        if down && self.cursor.1 >= self.win_px.1 as f64 - BAR * self.scale {
            self.dragging = true;
            self.seek(self.bar_frame(self.cursor.0), Kind::Drag);
        } else if down {
            self.toggle_play();
        } else {
            self.dragging = false;
        }
    }

    pub fn on_key(&mut self, k: crate::K) {
        use crate::K;
        if let Some(note) = self.note.as_mut() {
            match k {
                K::Enter => {
                    if let Err(e) = self.save_comment() {
                        eprintln!("✗ comment: {e:#}");
                        self.flash = Some((format!("comment not saved: {e}"), Instant::now()));
                    }
                }
                K::Esc => self.note = None,
                K::Backspace => drop(note.pop()),
                K::Space => note.push(' '),
                K::Text(t) => note.push_str(&t),
                _ => {}
            }
            self.dirty = true;
            return;
        }
        let second = self.fps().round() as i64;
        match k {
            K::Space => self.toggle_play(),
            K::Right => self.step(if self.shift { second } else { 1 }),
            K::Left => self.step(if self.shift { -second } else { -1 }),
            K::Home => self.seek(0, Kind::Random),
            K::End => self.seek(self.len() - 1, Kind::Random),
            K::Esc => self.quit = true,
            K::Text(t) if t == "q" && !self.cmd => self.quit = true,
            K::Text(t) if t == "w" && self.cmd => self.quit = true,
            K::Text(t) if t == "y" || (t == "c" && self.cmd) => self.copy(),
            K::Text(t) if t == "c" => {
                if self.playing {
                    self.toggle_play();
                }
                self.note = Some(String::new());
                self.dirty = true;
            }
            _ => {}
        }
    }

    // ---- referring to a spot ----

    /// "frame 4512 · 2:30.400 · 00:02:30:12"
    pub fn spot(&self, i: usize) -> String {
        let n = self.frame_no(i);
        format!("frame {n} · {} · {}", clock(self.ms(i)), timecode(n, self.fps()))
    }

    pub fn copy(&mut self) {
        let text = self.spot(self.cur);
        let ok = std::process::Command::new("pbcopy")
            .stdin(std::process::Stdio::piped())
            .spawn()
            .and_then(|mut c| {
                c.stdin.take().unwrap().write_all(text.as_bytes())?;
                c.wait()
            })
            .map(|s| s.success())
            .unwrap_or(false);
        self.flash = Some((if ok { format!("copied: {text}") } else { "pbcopy failed".into() }, Instant::now()));
        self.dirty = true;
    }

    /// A frame comment: one line of out/preview-comments.jsonl and the frame as a PNG beside it
    /// (renderer/README.md § Preview describes the format).
    pub fn save_comment(&mut self) -> Result<()> {
        let note = self.note.take().unwrap_or_default();
        let exact = self.render();
        let (i, n) = (self.cur, self.frame_no(self.cur));
        let at = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH)?;
        let dir = format!("{}/preview-comments", self.cfg.out_dir);
        std::fs::create_dir_all(&dir)?;
        let png = format!("preview-comments/f{n:06}-{}.png", at.as_millis());
        save_png(&mut self.surface, &format!("{}/{png}", self.cfg.out_dir))?;
        let t_ms = self.ms(i);
        let line = serde_json::json!({
            "frame": n,
            "time": clock(t_ms),
            "timecode": timecode(n, self.fps()),
            "tMs": (t_ms * 1e3).round() / 1e3,
            "note": note,
            "png": png,
            "words": self.script.words_around(t_ms, 6, 6),
            "cue": self.script.cue_at(t_ms),
            "exact": exact,
            "drawlist": self.cfg.drawlist,
            "at": iso8601(at.as_secs()),
        });
        let path = format!("{}/preview-comments.jsonl", self.cfg.out_dir);
        let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&path)?;
        writeln!(f, "{line}")?;
        self.comments += 1;
        self.flash = Some((format!("comment saved: frame {n} → {path}"), Instant::now()));
        eprintln!("comment: frame {n} → {path}");
        Ok(())
    }

    // ---- reload ----

    /// Every 100 ms (a stat of four files): has the compile rewritten the draw list, the timeline or the status
    /// line, or written a patch?
    fn poll_files(&mut self) {
        if self.last_poll.elapsed() < Duration::from_millis(100) {
            return;
        }
        self.last_poll = Instant::now();
        if let Some(p) = &self.cfg.status {
            let s = stamp(p);
            if s != self.status_stamp {
                self.status_stamp = s;
                self.status = std::fs::read_to_string(p).unwrap_or_default().trim().to_string();
                self.dirty = true;
            }
        }
        if let Some(p) = self.cfg.timeline.clone() {
            let s = stamp(&p);
            if s != self.timeline_stamp && s.is_some() {
                self.timeline_stamp = s;
                self.script = Script::load(&p);
                self.dirty = true;
            }
        }
        // a patch first: the compile writes it before the whole list, which then names the gen the patch made
        let patch = self.patch_path();
        let s = stamp(&patch);
        if s.is_some() && s != self.patch_stamp && self.patching.is_none() && self.reloading.is_none() {
            self.patch_stamp = s;
            let (tx, rx) = channel();
            let p = self.proxy.clone();
            std::thread::spawn(move || {
                let _ = tx.send(Patch::load(&patch));
                let _ = p.send_event(());
            });
            self.patching = Some((Instant::now(), rx));
        }
        let s = stamp(&self.cfg.drawlist);
        if s.is_some() && s != self.list_stamp && self.reloading.is_none() && self.patching.is_none() {
            self.list_stamp = s;
            // the list a patch already made: nothing to read
            if List::gen_of(&self.cfg.drawlist) == Some(self.list.gen) && self.list.gen > 0 {
                return;
            }
            let (tx, rx) = channel();
            let (path, p) = (self.cfg.drawlist.clone(), self.proxy.clone());
            std::thread::spawn(move || {
                let _ = tx.send(List::load(&path));
                let _ = p.send_event(());
            });
            self.reloading = Some((Instant::now(), rx));
        }
    }

    fn patch_path(&self) -> String {
        format!("{}.patch.jsonl", self.cfg.drawlist.strip_suffix(".jsonl").unwrap_or(&self.cfg.drawlist))
    }

    /// Apply a patch read in the background: its frames replace the list's in place, while playing. Pictures
    /// already decoded and uploaded stay; a source whose file changed (a deck rendered again) is opened again.
    fn take_patch(&mut self) {
        let Some((seen, rx)) = &self.patching else { return };
        let seen = *seen;
        let Ok(got) = rx.try_recv() else { return };
        self.patching = None;
        let patch = match got {
            Ok(p) => p,
            Err(e) => {
                eprintln!("⚠ preview: the patch did not load ({e:#}); reading the whole list");
                self.list_stamp = None;
                return;
            }
        };
        let t = Instant::now();
        let first = self.list.frames[0].frame;
        let idxs: Vec<usize> = patch.frames.iter().map(|f| f.frame.saturating_sub(first) as usize).collect();
        let n = idxs.len();
        if !self.list.apply(patch) {
            // for another gen than the one shown (one was missed): the whole list, which names its gen
            self.list_stamp = None;
            return;
        }
        if let Err(e) = self.open_decoders() {
            eprintln!("⚠ preview: {e:#}");
        }
        // the seconds the patch touched are not the cached ones any more (their hashes changed)
        self.rehash_cache();
        self.cache_sync();
        // the cards drawn ahead stay, but for the frames the patch changed (or all, if a still's file changed)
        if self.r.forget_changed_stills() > 0 {
            self.ahead.reset(&self.list.frames, self.r.k);
        } else {
            self.ahead.reset_frames(&self.list.frames, self.r.k, &idxs);
        }
        self.warm_frames(idxs.iter().copied());
        if self.playing {
            let from = self.cur;
            self.plan(from..from + AHEAD_PLAY);
        } else {
            self.plan(self.cur..self.cur + 8);
        }
        if idxs.contains(&self.cur) {
            self.shown = None;
            self.dirty = true;
        }
        self.stats.patch_swap_ms.push(t.elapsed().as_secs_f64() * 1e3);
        self.stats.patch_frames.push(n);
        self.reload_shown = Some(seen);
        self.flash = Some((format!("{n} frames changed"), Instant::now()));
        self.dirty = true;
    }

    fn take_reload(&mut self) {
        let Some((seen, rx)) = &self.reloading else { return };
        let seen = *seen;
        let Ok(got) = rx.try_recv() else { return };
        self.reloading = None;
        let list = match got {
            Ok(l) => l,
            Err(e) => {
                // a half-written file, or a broken one: say so and keep playing the last
                eprintln!("⚠ preview: the new draw list did not load ({e:#})");
                self.flash = Some((format!("reload failed: {e}"), Instant::now()));
                return;
            }
        };
        let t = Instant::now();
        let frame = self.frame_no(self.cur);
        let was_playing = self.playing;
        if was_playing {
            self.toggle_play();
        }
        if list.header_line != self.list.header_line {
            if let Err(e) = self.r.fonts.use_header(&list.header_line, &self.cfg.public) {
                eprintln!("⚠ preview: the new draw list's fonts did not load ({e:#}); keeping the last ones");
            }
        }
        let remix = list.audio_key != self.list.audio_key || (list.duration_ms - self.list.duration_ms).abs() > 1.0;
        self.list = list;
        // the new list draws its own frames: the cached ones are chosen again (cache_sync, below)
        self.cached_segs.clear();
        self.cur = self.list.index_of(frame);
        self.drag_to = None;
        self.pending = None;
        self.r.forget_stills();
        self.ahead.reset(&self.list.frames, self.r.k);
        if let Err(e) = self.open_decoders() {
            eprintln!("⚠ preview: {e:#}");
        }
        if remix {
            self.mix_audio();
        }
        self.rehash_cache();
        self.cache_sync();
        self.warm();
        self.plan(self.cur..self.cur + 8);
        self.shown = None;
        self.dirty = true;
        self.stats.reload_swap_ms.push(t.elapsed().as_secs_f64() * 1e3);
        self.reload_shown = Some(seen);
        if was_playing {
            self.toggle_play();
        }
        self.flash = Some(("reloaded".into(), Instant::now()));
    }

    // ---- the loop ----

    /// One pass of the event loop. Returns when to wake next (None: on the next event).
    pub fn tick(&mut self) -> Option<Instant> {
        let t_tick = Instant::now();
        if trace() && self.playing {
            if let Some(end) = self.tick_end {
                if end.elapsed() > Duration::from_millis(60) {
                    eprintln!("· no tick for {:.0} ms (the event loop)", end.elapsed().as_secs_f64() * 1e3);
                }
            }
        }
        if let Some(mut b) = self.bench.take() {
            b.step(self);
            self.bench = Some(b);
        }
        self.poll_files();
        self.take_patch();
        self.take_reload();
        if let Some(c) = &mut self.cache {
            // playing, the second under the playhead would be done after it is shown: start a little ahead
            let from = c.seg_of(self.cur) + if self.playing { 2 } else { 0 };
            c.poll(&self.list, from);
        }
        self.cache_sync();
        if let Some(rx) = &self.mixing {
            if let Ok(got) = rx.try_recv() {
                self.mixing = None;
                match got {
                    Ok(pcm) => {
                        self.audio.set_pcm(Arc::new(pcm));
                        self.stats.audio_ready_ms = self.stats.since_start();
                    }
                    Err(e) => eprintln!("⚠ preview: no sound: {e:#}"),
                }
            }
        }
        let mut pick_ms = 0.0;
        if self.playing {
            if let Some(b) = &self.buffering {
                let (at, need) = (b.at, b.need);
                let ready = self.ready_ahead(at, need);
                let redraw = self.buffering.as_ref().map(|b| b.ready != ready).unwrap_or(false);
                if let Some(b) = &mut self.buffering {
                    b.ready = ready;
                }
                if ready >= need {
                    self.end_buffering(true);
                } else if redraw
                    || self.buffering.as_ref().is_some_and(|b| b.drawn.elapsed() > Duration::from_millis(33))
                {
                    if let Some(b) = &mut self.buffering {
                        b.drawn = Instant::now();
                    }
                    self.dirty = true; // the mark turns
                }
            } else {
                // the clock is the sound: show the frame for what is being heard
                pick_ms = self.audio.clock_ms();
                let n = ((pick_ms + 1e-6) * self.fps() / 1e3).floor() as i64;
                let idx = (n - self.list.frames[0].frame as i64).max(0) as usize;
                if idx >= self.len() || !self.audio.playing() {
                    self.toggle_play();
                    self.cur = self.len() - 1;
                } else if self.ring.is_some() {
                    let t = ring::now();
                    let o = t - pick_ms / 1e3;
                    let s = match self.clock_offset {
                        Some(s) if (o - s).abs() < 0.05 => s + 0.02 * (o - s),
                        _ => o,
                    };
                    self.clock_offset = Some(s);
                    let r = self.ring.as_ref().unwrap();
                    r.anchor(s, 0.0);
                    let dropped = r.take_dropped();
                    if !dropped.is_empty() {
                        let n = dropped.len() as u64;
                        self.stats.dropped += n;
                        self.run.drop_at(dropped[0] as u64, n);
                        self.note_trouble(dropped[0], n, 0);
                        self.last_drop = Some(Instant::now());
                    }
                    self.compose_ahead(idx, pick_ms);
                    if self.last_present.is_none_or(|t| t.elapsed() > Duration::from_millis(250)) {
                        self.fps_now = self.fps();
                        self.last_present = Some(Instant::now());
                    }
                } else if idx != self.cur {
                    if !self.all_cached(idx) {
                        // never a stand-in while playing: wait for the frame, visibly
                        self.start_buffering(idx);
                    } else {
                        if idx > self.cur + 1 {
                            self.stats.dropped += (idx - self.cur - 1) as u64; // behind: skip, never stall the sound
                            self.run.drop_at(self.list.frames[self.cur + 1].frame as u64, (idx - self.cur - 1) as u64);
                            let at = self.list.frames[self.cur + 1].frame;
                            self.note_trouble(at, (idx - self.cur - 1) as u64, 0);
                            self.last_drop = Some(Instant::now());
                        }
                        self.cur = idx;
                        self.plan(idx..idx + AHEAD_PLAY);
                        self.dirty = true;
                    }
                }
            }
        }
        let late = self.woke && self.shown.map(|(i, exact)| i != self.cur || !exact).unwrap_or(true);
        self.woke = false;
        if let Some((_, t)) = &self.flash {
            if t.elapsed() > Duration::from_secs(3) {
                self.flash = None;
                self.dirty = true;
            }
        }
        if let Some((_, t)) = &self.trouble_note {
            if !self.playing && t.elapsed() > Duration::from_secs(5) {
                self.trouble_note = None;
                self.dirty = true;
            }
        }
        let ring_on = self.playing && self.buffering.is_none() && self.ring.is_some();
        if ring_on {
            self.dirty = false;
        }
        if (self.dirty || late) && self.layer.is_some() && !ring_on {
            self.dirty = false;
            let t = Instant::now();
            // buffering: the last frame stays as it was drawn; only the window around it changes
            let exact = if self.buffering.is_some() && !self.redraw_shown {
                self.shown.map(|(_, e)| e).unwrap_or(false)
            } else {
                self.redraw_shown = false;
                self.render()
            };
            self.r.backend.flush();
            let draw_ms = t.elapsed().as_secs_f64() * 1e3;
            let new_frame = self.shown.map(|(i, _)| i != self.cur).unwrap_or(true);
            // when the frame should be on screen, on the media clock its drawable reports in
            let due =
                (self.playing && self.buffering.is_none() && new_frame && !self.occluded && self.window_visible())
                    .then(|| {
                        let ahead_s = (self.ms(self.cur) - self.audio.clock_ms()) / 1e3;
                        (self.frame_no(self.cur), unsafe { CACurrentMediaTime() } + ahead_s)
                    });
            self.drawing_exact = exact;
            let t = Instant::now();
            self.present(due);
            let present_ms = t.elapsed().as_secs_f64() * 1e3;
            if trace() && self.playing && draw_ms + present_ms > 1e3 / self.fps() {
                eprintln!("· f{} draw {draw_ms:.1} ms, present {present_ms:.1} ms", self.frame_no(self.cur));
            }
            if self.playing && self.buffering.is_none() && new_frame {
                let after = self.audio.clock_ms();
                let start = self.ms(self.cur);
                self.stats.frame(pick_ms - start, after - start, draw_ms, present_ms, exact, 1e3 / self.fps());
                if let Some(lp) = self.last_present {
                    let dt = lp.elapsed().as_secs_f64();
                    self.fps_now = self.fps_now * 0.9 + 0.1 / dt.max(1e-4);
                }
                self.last_present = Some(Instant::now());
            }
            self.shown = Some((self.cur, exact));
            if exact {
                if let Some(p) = self.pending.take() {
                    self.last_lat = p.t0.elapsed().as_secs_f64() * 1e3;
                    self.stats
                        .lat
                        .entry(format!("{:?}{}", p.kind, if p.cached { "-cached" } else { "" }))
                        .or_default()
                        .push(self.last_lat);
                }
                if let Some(seen) = self.reload_shown.take() {
                    self.stats.reload_shown_ms.push(seen.elapsed().as_secs_f64() * 1e3);
                    self.stats.reload_shown_at.push(crate::bench::epoch_ms());
                }
                if let Some(i) = self.drag_to.take() {
                    self.seek(i, Kind::Drag);
                }
            }
        }
        self.take_on_screen();
        self.watch_gpu();
        if trace() && self.playing && t_tick.elapsed() > Duration::from_millis(60) {
            eprintln!("· a tick took {:.0} ms", t_tick.elapsed().as_secs_f64() * 1e3);
        }
        self.tick_end = Some(Instant::now());
        if self.playing {
            // sleep to the next frame boundary of the clock (at most 8 ms: the clock is an estimate)
            let now_ms = self.audio.clock_ms();
            let next_ms = (self.frame_no(self.cur) + 1) as f64 * 1e3 / self.fps();
            // the time to spare until then draws one motion sample of a card ahead (when the GPU is done with the last)
            if next_ms - now_ms > 12.0 && self.shown == Some((self.cur, true)) && self.layer.is_some() {
                self.ahead_step(1, 3.0);
            }
            let now_ms = self.audio.clock_ms();
            Some(Instant::now() + Duration::from_secs_f64(((next_ms - now_ms) / 1e3).clamp(0.001, 0.008)))
        } else {
            // paused on an exact frame: decode on ahead of it, so play starts without a wait (the ready-ahead bar grows)
            if self.shown == Some((self.cur, true)) && self.idle_planned != Some(self.cur) && self.pending.is_none() {
                self.idle_planned = Some(self.cur);
                self.plan(self.cur..self.cur + AHEAD_PLAY);
                self.dirty = true;
            }
            let more = self.layer.is_some() && self.ahead_step(16, 6.0);
            // the files are polled even when nothing moves
            Some(Instant::now() + Duration::from_millis(if more || self.bench.is_some() { 4 } else { 100 }))
        }
    }

    /// Draw the playhead's frame into the composition-size surface with the export's code. False when a picture's
    /// frame is not decoded yet (it shows the nearest one it has meanwhile).
    fn render(&mut self) -> bool {
        let fi = self.cur;
        test_slow_draw(self.list.originals.contains_key(&fi));
        let n_ops = self.list.frames[fi].ops.len();
        let mut images: Vec<Option<Image>> = Vec::with_capacity(n_ops);
        let mut mattes: Vec<Option<Image>> = vec![None; n_ops];
        let mut exact = true;
        let mut used: HashSet<(String, i64, bool)> = HashSet::new();
        // a preview proxy is smaller than the file the list's crops are measured in: scale them to it
        let mut scaled: Option<Frame> = None;
        for oi in 0..n_ops {
            // what the export's draw.rs decodes for this op (studio_render::needs): a picture, and an occluder's
            // matte (docs/layers.md, docs/parallax.md), each a still or a video frame
            let op = self.list.frames[fi].ops[oi].clone();
            let n = op_needs(&op, self.r.k);
            let image = match &n.picture {
                Some(Need::Still(src)) => self.r.still(src),
                Some(Need::Video { src, time_ms, mips, .. }) if self.decoders.contains_key(*src) => {
                    let p = op.picture().expect("a video need is a picture's");
                    // a preview proxy is smaller than the file the list's crops are measured in: scale them to it
                    let d = &self.decoders[*src];
                    let (mw, mh) = (d.meta.width as f32, d.meta.height as f32);
                    let mut mips = *mips;
                    if let Some(sz) = self.list.sources.get(&p.src) {
                        if (sz.width - mw).abs() > 0.5 || (sz.height - mh).abs() > 0.5 {
                            let (sx, sy) = (mw / sz.width, mh / sz.height);
                            let mut q = p.clone();
                            q.crop.x *= sx;
                            q.crop.w *= sx;
                            q.crop.y *= sy;
                            q.crop.h *= sy;
                            mips = self.r.wants_mips(&q);
                            let f = scaled.get_or_insert_with(|| Frame {
                                frame: self.list.frames[fi].frame,
                                ops: self.list.frames[fi].ops.clone(),
                            });
                            match &mut f.ops[oi] {
                                Op::Occluder(o) => o.picture = q,
                                op => *op = Op::Picture(q),
                            }
                        }
                    }
                    let (img, hit) = self.frame_image(src, time_ms + PICK_LEAD_MS, mips, &mut used);
                    exact &= hit;
                    img
                }
                _ => None,
            };
            images.push(image);
            mattes[oi] = match &n.matte {
                Some(Need::Still(src)) => self.r.still(src),
                Some(Need::Video { src, time_ms, mips, .. }) => {
                    let (mi, hit) = self.frame_image(src, time_ms + PICK_LEAD_MS, *mips, &mut used);
                    exact &= hit;
                    mi
                }
                None => None,
            };
        }
        self.uploads.retain(|k, _| used.contains(k));
        self.r.set_mattes(mattes);
        // a photo card's layers drawn ahead (ahead.rs) are laid over the video ops below them
        let drawn = self.ahead.drawn(fi);
        let f = scaled.as_ref().unwrap_or(&self.list.frames[fi]);
        if let Err(e) = self.r.compose_with(self.surface.canvas(), &self.list.header, f, &images, &drawn) {
            eprintln!("⚠ preview: frame {}: {e:#}", f.frame);
        }
        exact
    }

    /// Headless: draw composition frames `frames` exactly as the window would (render(), at the composition's size
    /// times --scale, no window and no bar) and save each as `<dir>/frame-NNNNNN.png`, the names studio-render's
    /// --png-dir writes, so the two can be held side by side. Waits for each frame's pictures to decode (up to 20 s;
    /// a frame saved with a neighbouring picture is reported).
    pub fn dump(&mut self, frames: &[u32], dir: &str) -> Result<()> {
        std::fs::create_dir_all(dir)?;
        for &n in frames {
            let Some(i) = (0..self.len()).find(|&i| self.frame_no(i) == n) else {
                eprintln!("⚠ dump: frame {n} is not in the list");
                continue;
            };
            self.cur = i;
            self.plan(i..i + 1);
            let t = Instant::now();
            while !self.all_cached(i) && t.elapsed() < Duration::from_secs(20) {
                std::thread::sleep(Duration::from_millis(5));
            }
            // a card's layers as playback shows them: drawn ahead (ahead.rs)
            let info = self.surface.image_info();
            while self.ahead.has_runs(i) && self.ahead.step(&mut self.r, &self.list.frames, &info, i, 64, 1e4) {
                if let Backend::Metal(g) = &mut self.r.backend {
                    let _ = g.ctx.flush_submit_and_sync_cpu();
                }
                if self.ahead.ready(i) {
                    break;
                }
            }
            let exact = self.render();
            self.r.backend.flush();
            if let Backend::Metal(g) = &mut self.r.backend {
                let _ = g.ctx.flush_submit_and_sync_cpu();
            }
            let path = format!("{dir}/frame-{n:06}.png");
            save_png(&mut self.surface, &path)?;
            eprintln!("{path}{}", if exact { "" } else { " (a picture not decoded in time: a neighbouring frame)" });
        }
        Ok(())
    }

    /// Source `src`'s frame at `t` ms, uploaded (once per frame and mip choice), or the nearest decoded meanwhile;
    /// true when it is the frame asked for.
    fn frame_image(
        &mut self,
        src: &str,
        t: f64,
        mips: bool,
        used: &mut HashSet<(String, i64, bool)>,
    ) -> (Option<Image>, bool) {
        let Some(d) = self.decoders.get(src) else { return (None, true) };
        let (pic, hit) = match d.get(t) {
            Some(pic) => (Some(pic), true),
            None => (d.nearest(t), false),
        };
        let img = match pic.filter(|p| !p.planes.is_empty()) {
            Some(pic) => {
                let key = (src.to_string(), (pic.pts * 1000.0).floor() as i64, mips);
                used.insert(key.clone());
                if !self.uploads.contains_key(&key) {
                    let meta = self.decoders[src].meta.clone();
                    let t = Instant::now();
                    if let Some(img) = self.r.backend.picture(&meta, &pic.planes, mips) {
                        self.uploads.insert(key.clone(), img);
                    }
                    self.stats.upload_ms.push(t.elapsed().as_secs_f64() * 1e3);
                }
                self.uploads.get(&key).cloned()
            }
            None => None,
        };
        let img = img.or_else(|| self.last_img.get(src).cloned());
        if let Some(i) = &img {
            self.last_img.insert(src.to_string(), i.clone());
        }
        (img, hit)
    }

    /// The window: the frame scaled to fit, the timeline and the readout, into the layer's next drawable.
    /// `due`: a frame of a play run, and when it should be on screen (CACurrentMediaTime s): when its drawable is
    /// shown, the time is kept for take_on_screen.
    fn present(&mut self, due: Option<(u32, f64)>) {
        let Some(layer) = self.layer.clone() else { return };
        objc2::rc::autoreleasepool(|_| {
            let t = Instant::now();
            let Some(drawable) = layer.next_drawable() else {
                // no drawable within a second: nothing reaches the screen
                if let Some((frame, at)) = due {
                    self.on_screen.lock().unwrap().push((frame, at, 0.0));
                }
                return;
            };
            if trace() && t.elapsed() > Duration::from_millis(10) {
                eprintln!("· next drawable waited {:.1} ms", t.elapsed().as_secs_f64() * 1e3);
            }
            if let Some((frame, at)) = due {
                let q = self.on_screen.clone();
                let block = block::ConcreteBlock::new(move |d: &metal::DrawableRef| {
                    q.lock().unwrap().push((frame, at, d.presented_time()));
                })
                .copy();
                drawable.add_presented_handler(&block);
            }
            let (w, h) = self.win_px;
            let info = unsafe { mtl::TextureInfo::new(drawable.texture().as_ptr() as mtl::Handle) };
            let target = sk_gpu::backend_render_targets::make_mtl((w, h), &info);
            let Backend::Metal(g) = &mut self.r.backend else { return };
            let Some(mut surf) = sk_gpu::surfaces::wrap_backend_render_target(
                &mut g.ctx,
                &target,
                sk_gpu::SurfaceOrigin::TopLeft,
                ColorType::BGRA8888,
                None,
                None,
            ) else {
                return;
            };
            let frame = self.surface.image_snapshot();
            ui::draw(surf.canvas(), &frame, self);
            drop(frame);
            let Backend::Metal(g) = &mut self.r.backend else { return };
            let _ = g.ctx.flush_and_submit();
            if let Some(path) = self.shot.take() {
                if let Err(e) = save_png(&mut surf, &path) {
                    eprintln!("shot: {e:#}");
                }
            }
            drop(surf);
            let Backend::Metal(g) = &self.r.backend else { return };
            let cb = g.queue().new_command_buffer();
            cb.present_drawable(drawable);
            cb.commit();
        });
    }

    /// Is any of the window on screen (NSWindow occlusionState)? A hidden window's frames are never shown.
    fn window_visible(&self) -> bool {
        let Some(w) = &self.window else { return false };
        let Ok(h) = w.window_handle() else { return true };
        let RawWindowHandle::AppKit(h) = h.as_raw() else { return true };
        unsafe {
            use objc2::runtime::AnyObject;
            let view = h.ns_view.as_ptr() as *mut AnyObject;
            let win: *mut AnyObject = objc2::msg_send![view, window];
            if win.is_null() {
                return false;
            }
            let state: usize = objc2::msg_send![win, occlusionState];
            state & (1 << 1) != 0 // NSWindowOcclusionStateVisible
        }
    }

    /// Draw card layers ahead (ahead.rs). True while there is more to draw.
    fn ahead_step(&mut self, passes: usize, cpu_ms: f64) -> bool {
        let info = self.surface.image_info();
        self.ahead.step(&mut self.r, &self.list.frames, &info, self.cur, passes, cpu_ms)
    }

    /// Frames that reached the screen (their presented handlers): count those more than a frame and a half after
    /// they were due, or never shown, as late on screen. Presented on time and shown late is the GPU (or the
    /// window server) behind: other apps' work, or ours queued deeper than the drawables show.
    fn take_on_screen(&mut self) {
        let got: Vec<(u32, f64, f64)> = std::mem::take(&mut *self.on_screen.lock().unwrap());
        let visible = !self.occluded && self.window_visible();
        let p = self.refresh;
        for (frame, due, shown) in got {
            if !visible {
                continue;
            }
            let lag = if shown > 0.0 { shown - due } else { f64::INFINITY };
            if lag.is_finite() {
                self.stats.screen_lag_ms.push(lag * 1e3);
            }
            // the ring asks for each frame at a refresh, and the window server shows it a steady time after (its own
            // pipeline): a frame more than half a refresh later than this run's usual is a refresh missed
            let late_after = if self.ring.is_some() {
                let mut v: Vec<f64> = self.recent_lag.iter().copied().collect();
                v.sort_by(|a, b| a.total_cmp(b));
                v.get(v.len() / 2).copied().unwrap_or(0.0) + p / 2.0
            } else {
                1.5 / self.fps()
            };
            if lag.is_finite() {
                self.recent_lag.push_back(lag);
                if self.recent_lag.len() > 31 {
                    self.recent_lag.pop_front();
                }
            }
            // the cadence, from when the frames were shown: refreshes between one frame and the next
            if let Some((f0, t0)) = self.last_shown_at {
                if frame == f0 + 1 && shown > 0.0 && t0 > 0.0 {
                    *self.stats.cadence.entry(((shown - t0) / p).round() as u32).or_default() += 1;
                }
            }
            self.last_shown_at = Some((frame, shown));
            if lag > late_after {
                self.stats.late_screen += 1;
                self.run.late_screen += 1;
                self.note_trouble(frame, 0, 1);
                if trace() {
                    eprintln!(
                        "· f{frame} on screen {}",
                        if shown > 0.0 { format!("{:.0} ms late", lag * 1e3) } else { "never".into() }
                    );
                }
            }
        }
    }

    /// Keep the GPU samples of a play run (one a second) for its log line and the stats.
    fn watch_gpu(&mut self) {
        let s = self.gpu.now();
        let Some(at) = s.at else { return };
        if self.run.gpu_seen.is_some_and(|t| t >= at) {
            return;
        }
        let was = self.run.gpu_seen.replace(at);
        if self.playing && was.is_some() {
            self.run.gpu.push((s.util, s.own));
            self.stats.gpu_util.push(s.util);
            self.stats.gpu_own.push(s.own);
        }
        if s.others_busy() != self.gpu_badge {
            self.gpu_badge = s.others_busy();
            self.dirty = true;
        }
    }

    /// Dropped or late-on-screen frames at composition frame `frame`: marked on the bar by second, and said.
    fn note_trouble(&mut self, frame: u32, dropped: u64, late: u64) {
        let s = self.gpu.now();
        let (util, own) = if s.fresh() { (s.util, s.own) } else { (f64::NAN, f64::NAN) };
        let sec = (frame as f64 / self.fps()).floor() as u32;
        let e = self.trouble.entry(sec).or_insert((0, 0, util, own));
        e.0 += dropped;
        e.1 += late;
        if util.is_finite() {
            e.2 = if e.2.is_finite() { e.2.max(util) } else { util };
            e.3 = own;
        }
        let e = *e;
        self.trouble_note = Some((trouble_text(e), Instant::now()));
        self.dirty = true;
    }

    /// Per pixel column of the timeline: is every picture of the frame there decoded (the green marks).
    pub fn ready_marks(&self, columns: usize) -> Vec<bool> {
        let spans: HashMap<&String, Vec<(f64, f64)>> = self.decoders.iter().map(|(n, d)| (n, d.spans())).collect();
        let mut out = vec![false; columns];
        if spans.values().all(|s| s.is_empty()) {
            return out;
        }
        let n = self.len();
        // only frames near the playhead can be cached: look at those
        let lo = self.cur.saturating_sub(120);
        let hi = (self.cur + 120).min(n);
        for i in lo..hi {
            let f = &self.list.frames[i];
            let ok = frame_videos(f, self.r.k).filter_map(|n| n.video()).all(|(src, t)| {
                let t = t + PICK_LEAD_MS;
                spans.get(&src.to_string()).map(|s| s.iter().any(|(a, b)| *a <= t && t < *b)).unwrap_or(true)
            });
            if ok {
                out[(i * columns / n).min(columns - 1)] = true;
            }
        }
        out
    }

    pub fn finish(&mut self) {
        if self.playing {
            self.toggle_play();
        }
        if let Some(b) = self.bench.take() {
            b.finish(self);
        }
        self.decoders.clear();
    }
}

/// What went wrong in a second of play, and the likely cause: `dropped 7 (drawing)`, `late on screen 12 (GPU 99%,
/// other apps)`.
pub fn trouble_text((dropped, late, util, own): (u64, u64, f64, f64)) -> String {
    let others = util.is_finite() && util > 85.0 && own < 25.0;
    let gpu = if util.is_finite() { format!("GPU {util:.0}%") } else { "GPU ?".into() };
    let mut parts = Vec::new();
    if dropped > 0 {
        parts.push(if others {
            format!("dropped {dropped} ({gpu}, other apps)")
        } else {
            format!("dropped {dropped} (drawing)")
        });
    }
    if late > 0 {
        let why = if others {
            format!("{gpu}, other apps")
        } else if util.is_finite() && util > 85.0 {
            format!("{gpu}, this player")
        } else {
            "window server".into()
        };
        parts.push(format!("late on screen {late} ({why})"));
    }
    parts.join(", ")
}

/// STUDIO_PREVIEW_TRACE=1: a stderr line for each slow frame, each wait for a drawable and each frame late on screen.
fn trace() -> bool {
    static T: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *T.get_or_init(|| std::env::var("STUDIO_PREVIEW_TRACE").is_ok_and(|v| !v.is_empty() && v != "0"))
}

#[link(name = "QuartzCore", kind = "framework")]
extern "C" {
    fn CACurrentMediaTime() -> f64;
}

fn iso8601(secs: u64) -> String {
    // civil from days (Howard Hinnant's algorithm), UTC
    let (days, rem) = ((secs / 86400) as i64, secs % 86400);
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + (m <= 2) as i64;
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem / 60 % 60, rem % 60)
}

pub fn save_png(surface: &mut Surface, path: &str) -> Result<()> {
    let img = surface.image_snapshot();
    let raster = img.make_raster_image(None, None).ok_or_else(|| anyhow!("no raster image"))?;
    let data = raster.encode(None, skia_safe::EncodedImageFormat::PNG, None).ok_or_else(|| anyhow!("png encode"))?;
    std::fs::write(path, data.as_bytes()).with_context(|| format!("writing {path}"))
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    static kCGColorSpaceSRGB: *const std::ffi::c_void;
    fn CGColorSpaceCreateWithName(name: *const std::ffi::c_void) -> *mut std::ffi::c_void;
    fn CGColorSpaceRelease(cs: *mut std::ffi::c_void);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn times() {
        assert_eq!(iso8601(1_765_555_200), "2025-12-12T16:00:00Z");
    }
}

/// A mid-grey frame of source `src` (a picture's or a matte's) for the warm-up, uploaded once per source and mip
/// choice.
fn grey(
    r: &mut Renderer,
    decoders: &HashMap<String, Decoder>,
    greys: &mut HashMap<(String, bool), Image>,
    src: &str,
    mips: bool,
) -> Option<Image> {
    let key = (src.to_string(), mips);
    if !greys.contains_key(&key) {
        let d = decoders.get(src)?;
        let grey = vec![128u8; d.meta.plane_bytes()];
        let img = r.backend.picture(&d.meta, &grey, mips)?;
        greys.insert(key.clone(), img);
    }
    greys.get(&key).cloned()
}

/// The counters at the start of a play run and where it dropped frames, for `log_play_run`.
#[derive(Default)]
struct PlayRun {
    t0: Option<Instant>,
    from: usize,
    presented0: u64,
    dropped0: u64,
    stale0: u64,
    buffered0: u64,
    buffered_ms0: f64,
    /// (first skipped composition frame, how many), merged when they run on
    drops: Vec<(u64, u64)>,
    /// frames that reached the screen more than a frame and a half late (or never)
    late_screen: u64,
    /// the GPU samples while it played: (utilization %, this player's %), and the last one seen
    gpu: Vec<(f64, f64)>,
    gpu_seen: Option<Instant>,
}

impl PlayRun {
    fn start(from: usize, s: &Stats) -> Self {
        PlayRun {
            t0: Some(Instant::now()),
            from,
            presented0: s.presented,
            dropped0: s.dropped,
            stale0: s.stale,
            buffered0: s.buffered,
            buffered_ms0: s.buffered_ms,
            drops: Vec::new(),
            late_screen: 0,
            gpu: Vec::new(),
            gpu_seen: None,
        }
    }
    fn drop_at(&mut self, frame: u64, n: u64) {
        if let Some((f, m)) = self.drops.last_mut() {
            if *f + *m + 3 >= frame {
                *m += n;
                return;
            }
        }
        self.drops.push((frame, n));
    }
}

/// STUDIO_PREVIEW_SLOW_DRAW=<ms>: each frame drawn live (not from the render cache) takes a random 0–2× this much
/// longer, to see what heavy frames do on purpose.
fn test_slow_draw(cached: bool) {
    static SLOW: std::sync::OnceLock<u64> = std::sync::OnceLock::new();
    let slow =
        *SLOW.get_or_init(|| std::env::var("STUDIO_PREVIEW_SLOW_DRAW").ok().and_then(|v| v.parse().ok()).unwrap_or(0));
    if slow > 0 && !cached {
        std::thread::sleep(Duration::from_micros(crate::cache::chance(slow * 2000)));
    }
}
