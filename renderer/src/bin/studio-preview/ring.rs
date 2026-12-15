//! Slack between drawing and the screen while playing: a ring of finished window pictures (the frame and the window
//! around it, as `ui::draw` draws it), drawn ahead of the clock by the event loop, and a presenter thread that puts
//! each on screen at its refresh (`presentDrawable:atTime:`), whatever the event loop is doing then.
//!
//! The event loop (app.rs `compose_ahead`) draws frame after frame into free slots while there are free slots and
//! decoded frames, up to RING frames ahead. The presenter wakes each few ms, takes the last slot whose time has come
//! (the earlier ones it passes over are dropped), copies it into the layer's next drawable and asks for it to be shown
//! at the refresh nearest the frame's time on the sound's clock: so a frame stays exactly its share of refreshes
//! (4 at 30 fps on a 120 Hz panel), and a stall of the event loop or a slow frame shorter than the ring's lead is
//! absorbed. Each slot's copy is queued on the same Metal queue as the drawing, after it, so the GPU orders them.
use foreign_types_shared::ForeignTypeRef;
use metal::{MTLOrigin, MTLPixelFormat, MTLSize, MTLStorageMode, MTLTextureUsage};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

/// Finished frames kept ahead of the clock (at 30 fps, 267 ms of slack).
pub const RING: usize = 8;
/// How long before a frame's refresh the presenter hands it over.
const LEAD_S: f64 = 0.045;

#[link(name = "QuartzCore", kind = "framework")]
extern "C" {
    fn CACurrentMediaTime() -> f64;
}
pub fn now() -> f64 {
    unsafe { CACurrentMediaTime() }
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum State {
    Free,
    /// drawn (its GPU work queued): (list index, composition frame, its time ms)
    Ready(usize, u32, f64),
    Presenting,
}

pub struct Shared {
    pub slots: Vec<State>,
    /// presenting: the sound's clock as (CACurrentMediaTime s, composition ms) at one moment; None: stopped
    pub anchor: Option<(f64, f64)>,
    pub quit: bool,
    /// the presenter is between taking a slot and handing it back
    pub busy: bool,
    /// the last list index put on screen while playing
    pub presented: Option<usize>,
    /// frames passed over (their time went by while a later one was ready)
    pub dropped: Vec<u32>,
    /// a refresh seen on screen (presentedTime), and the display's refresh period, s
    pub vsync: Option<f64>,
    pub period: f64,
    /// the last frame handed over and the refresh it was asked for: (composition ms, refresh s)
    pub last: Option<(f64, f64)>,
}

/// The slots' pictures: window-size BGRA textures the event loop draws into and the presenter copies from.
pub struct Ring {
    pub tex: Vec<metal::Texture>,
    pub size: (i32, i32),
    pub sh: Arc<(Mutex<Shared>, Condvar)>,
    thread: Option<std::thread::JoinHandle<()>>,
}

struct SendLayer(metal::MetalLayer);
unsafe impl Send for SendLayer {}

impl Ring {
    /// `on_screen` gets (composition frame, the refresh it was meant for, when it was shown) for each frame;
    /// `shown` is called after each present (the event loop draws the next into the freed slot).
    pub fn new(
        device: &metal::Device,
        queue: metal::CommandQueue,
        layer: metal::MetalLayer,
        size: (i32, i32),
        period: f64,
        on_screen: Arc<Mutex<Vec<(u32, f64, f64)>>>,
        shown: Arc<dyn Fn() + Send + Sync>,
    ) -> Ring {
        let d = metal::TextureDescriptor::new();
        d.set_pixel_format(MTLPixelFormat::BGRA8Unorm);
        d.set_width(size.0 as u64);
        d.set_height(size.1 as u64);
        d.set_storage_mode(MTLStorageMode::Private);
        d.set_usage(MTLTextureUsage::RenderTarget | MTLTextureUsage::ShaderRead);
        let tex: Vec<metal::Texture> = (0..RING).map(|_| device.new_texture(&d)).collect();
        let sh = Arc::new((
            Mutex::new(Shared {
                slots: vec![State::Free; RING],
                anchor: None,
                quit: false,
                busy: false,
                presented: None,
                dropped: vec![],
                vsync: None,
                period,
                last: None,
            }),
            Condvar::new(),
        ));
        let (sh2, tex2, layer) = (sh.clone(), tex.clone(), SendLayer(layer));
        let thread = std::thread::Builder::new()
            .name("present".into())
            .spawn(move || present_loop(sh2, tex2, queue, layer, size, on_screen, shown))
            .expect("presenter thread");
        Ring { tex, size, sh, thread: Some(thread) }
    }

    /// A free slot to draw into, if any.
    pub fn free(&self) -> Option<usize> {
        self.sh.0.lock().unwrap().slots.iter().position(|s| *s == State::Free)
    }
    pub fn ready(&self, slot: usize, idx: usize, frame: u32, ms: f64) {
        let mut g = self.sh.0.lock().unwrap();
        g.slots[slot] = State::Ready(idx, frame, ms);
        self.sh.1.notify_all();
    }
    /// Start presenting against the clock, or move its anchor (each tick: the clock is an estimate).
    pub fn anchor(&self, at: f64, ms: f64) {
        let mut g = self.sh.0.lock().unwrap();
        g.anchor = Some((at, ms));
        self.sh.1.notify_all();
    }
    /// Stop presenting and empty the ring; returns once the presenter has handed back what it held, so the event
    /// loop can use the layer itself. Returns the last index shown and how many drawn frames were never shown.
    pub fn stop(&self) -> (Option<usize>, u64) {
        let mut g = self.sh.0.lock().unwrap();
        g.anchor = None;
        g.last = None;
        while g.busy {
            g = self.sh.1.wait_timeout(g, Duration::from_millis(5)).unwrap().0;
        }
        let unshown = g.slots.iter().filter(|s| matches!(s, State::Ready(..))).count() as u64;
        for s in g.slots.iter_mut() {
            *s = State::Free;
        }
        (g.presented.take(), unshown)
    }
    pub fn take_dropped(&self) -> Vec<u32> {
        std::mem::take(&mut self.sh.0.lock().unwrap().dropped)
    }
}

impl Drop for Ring {
    fn drop(&mut self) {
        self.stop();
        self.sh.0.lock().unwrap().quit = true;
        self.sh.1.notify_all();
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

fn present_loop(
    sh: Arc<(Mutex<Shared>, Condvar)>,
    tex: Vec<metal::Texture>,
    queue: metal::CommandQueue,
    layer: SendLayer,
    size: (i32, i32),
    on_screen: Arc<Mutex<Vec<(u32, f64, f64)>>>,
    shown: Arc<dyn Fn() + Send + Sync>,
) {
    let layer = layer.0;
    // the frame's moment comes once a refresh: ahead of the decoders' threads (a cached second's decode is a burst
    // on every core), which otherwise keep it off a core past its refresh now and then
    unsafe {
        libc::pthread_set_qos_class_self_np(libc::qos_class_t::QOS_CLASS_USER_INTERACTIVE, 0);
    }
    loop {
        let mut g = sh.0.lock().unwrap();
        if g.quit {
            return;
        }
        let Some((at, ms0)) = g.anchor else {
            let _ = sh.1.wait_timeout(g, Duration::from_millis(50)).unwrap();
            continue;
        };
        let due = |ms: f64| at + (ms - ms0) / 1e3;
        let t = now();
        // the slots whose time has come (within the lead), oldest first
        let mut come: Vec<(usize, usize, u32, f64)> = g
            .slots
            .iter()
            .enumerate()
            .filter_map(|(i, s)| match *s {
                State::Ready(idx, f, ms) if due(ms) <= t + LEAD_S => Some((i, idx, f, ms)),
                _ => None,
            })
            .collect();
        if come.is_empty() {
            // sleep to the next one's lead (or a few ms; the event loop wakes us when it adds one)
            let next = g
                .slots
                .iter()
                .filter_map(|s| match *s {
                    State::Ready(_, _, ms) => Some(due(ms) - LEAD_S - t),
                    _ => None,
                })
                .fold(0.004f64, f64::min)
                .max(0.0005);
            let _ = sh.1.wait_timeout(g, Duration::from_secs_f64(next)).unwrap();
            continue;
        }
        come.sort_by_key(|c| c.1);
        let (slot, idx, frame, ms) = *come.last().unwrap();
        // the ones before it are too late now: passed over (one already shown later is only stale)
        for &(s, i, f, _) in &come[..come.len() - 1] {
            g.slots[s] = State::Free;
            if g.presented.is_none_or(|p| i > p) {
                g.dropped.push(f);
            }
        }
        g.slots[slot] = State::Presenting;
        g.busy = true;
        // a drawable asked for at t is shown at the first refresh a refresh after t: ask midway, a refresh and a half
        // before, so it is never a toss-up between two.
        // the refresh to show it at: the last frame's plus its share of refreshes (4 at 30 fps on 120 Hz), so the
        // cadence stays even although the clock's estimate jitters; only when that drifts more than 3/4 of a
        // refresh from the frame's time on the clock, the refresh nearest that time
        let p = g.period;
        // (the window server shows a drawable a refresh after the one it is asked for: ask a refresh early)
        let want = due(ms) - p;
        let nearest = g.vsync.map(|v| v + ((want - v) / p).round() * p).unwrap_or(want);
        let vsync = match g.last {
            Some((ms1, v1)) if ms > ms1 => {
                let follow = v1 + ((ms - ms1) / 1e3 / p).round() * p;
                if (follow - want).abs() <= 0.75 * p {
                    follow
                } else {
                    if std::env::var_os("STUDIO_PREVIEW_TRACE").is_some() {
                        eprintln!("· f{frame} cadence resynced: {:+.1} ms off its time", (follow - want) * 1e3);
                    }
                    nearest
                }
            }
            _ => nearest,
        };
        g.last = Some((ms, vsync));
        drop(g);

        objc2::rc::autoreleasepool(|_| {
            if let Some(drawable) = layer.next_drawable() {
                let dt = drawable.texture();
                if dt.width() as i32 == size.0 && dt.height() as i32 == size.1 {
                    let cb = queue.new_command_buffer();
                    let blit = cb.new_blit_command_encoder();
                    blit.copy_from_texture(
                        &tex[slot],
                        0,
                        0,
                        MTLOrigin { x: 0, y: 0, z: 0 },
                        MTLSize { width: size.0 as u64, height: size.1 as u64, depth: 1 },
                        dt,
                        0,
                        0,
                        MTLOrigin { x: 0, y: 0, z: 0 },
                    );
                    blit.end_encoding();
                    let (q, sh2) = (on_screen.clone(), sh.clone());
                    let block = block::ConcreteBlock::new(move |d: &metal::DrawableRef| {
                        let at = d.presented_time();
                        q.lock().unwrap().push((frame, vsync, at));
                        if at > 0.0 {
                            sh2.0.lock().unwrap().vsync = Some(at);
                        }
                    })
                    .copy();
                    drawable.add_presented_handler(&block);
                    unsafe {
                        use objc2::runtime::AnyObject;
                        let cbp = cb.as_ptr() as *mut AnyObject;
                        let dp = drawable.as_ptr() as *mut AnyObject;
                        let _: () = objc2::msg_send![cbp, presentDrawable: dp, atTime: vsync - 0.5 * p];
                    }
                    cb.commit();
                }
            }
        });
        let mut g = sh.0.lock().unwrap();
        if g.slots[slot] == State::Presenting {
            g.slots[slot] = State::Free;
        }
        if g.anchor.is_some() {
            g.presented = Some(idx);
        }
        g.busy = false;
        sh.1.notify_all();
        drop(g);
        shown();
    }
}
