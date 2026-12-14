//! How busy the GPU is, and how much of that is this player: once a second from the IOAccelerator's
//! PerformanceStatistics ("Device Utilization %", every app together) and from this process's own user clients'
//! accumulated GPU time (AppUsage), as `ioreg` shows them. No root needed. So a stutter can be put down to the
//! video or to the machine (another app's model or render holding the GPU).
use std::ffi::{c_char, c_void, CStr, CString};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, Default)]
pub struct Sample {
    /// the whole GPU, % of the last second
    pub util: f64,
    /// this process's share of it, % of the last second
    pub own: f64,
    pub at: Option<Instant>,
}

impl Sample {
    /// Busy, and mostly with other apps' work.
    pub fn others_busy(&self) -> bool {
        self.fresh() && self.util > 85.0 && self.own < 25.0
    }
    pub fn fresh(&self) -> bool {
        self.at.is_some_and(|t| t.elapsed() < Duration::from_secs(3))
    }
}

#[derive(Clone)]
pub struct GpuLoad(Arc<Mutex<Sample>>);

impl GpuLoad {
    /// Sample in the background from now on.
    pub fn start() -> GpuLoad {
        let s = Arc::new(Mutex::new(Sample::default()));
        let out = s.clone();
        let _ = std::thread::Builder::new().name("gpu load".into()).spawn(move || {
            let pid = std::process::id();
            let mut last: Option<(Instant, u64)> = None;
            loop {
                let (util, own_ns) = unsafe { read(pid) };
                let now = Instant::now();
                if let (Some(util), Some(ns)) = (util, own_ns) {
                    let own = match last {
                        Some((t, prev)) if ns >= prev => {
                            100.0 * (ns - prev) as f64 / (now - t).as_nanos().max(1) as f64
                        }
                        _ => 0.0,
                    };
                    if last.is_some() {
                        *out.lock().unwrap() = Sample { util, own: own.min(100.0), at: Some(now) };
                    }
                    last = Some((now, ns));
                } else if let Some(util) = util {
                    *out.lock().unwrap() = Sample { util, own: 0.0, at: Some(now) };
                }
                std::thread::sleep(Duration::from_millis(1000));
            }
        });
        GpuLoad(s)
    }

    pub fn now(&self) -> Sample {
        *self.0.lock().unwrap()
    }
}

type IoObject = u32;
#[link(name = "IOKit", kind = "framework")]
extern "C" {
    fn IOServiceMatching(name: *const c_char) -> *mut c_void;
    fn IOServiceGetMatchingServices(main: u32, matching: *mut c_void, it: *mut IoObject) -> i32;
    fn IOIteratorNext(it: IoObject) -> IoObject;
    fn IOObjectRelease(o: IoObject) -> i32;
    fn IORegistryEntryCreateCFProperty(
        e: IoObject,
        key: *const c_void,
        alloc: *const c_void,
        opts: u32,
    ) -> *const c_void;
    fn IORegistryEntryGetChildIterator(e: IoObject, plane: *const c_char, it: *mut IoObject) -> i32;
}
#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFStringCreateWithCString(alloc: *const c_void, s: *const c_char, enc: u32) -> *const c_void;
    fn CFDictionaryGetValue(d: *const c_void, k: *const c_void) -> *const c_void;
    fn CFNumberGetValue(n: *const c_void, ty: i32, out: *mut c_void) -> bool;
    fn CFArrayGetCount(a: *const c_void) -> isize;
    fn CFArrayGetValueAtIndex(a: *const c_void, i: isize) -> *const c_void;
    fn CFStringGetCString(s: *const c_void, buf: *mut c_char, size: isize, enc: u32) -> bool;
    fn CFGetTypeID(o: *const c_void) -> usize;
    fn CFStringGetTypeID() -> usize;
    fn CFNumberGetTypeID() -> usize;
    fn CFArrayGetTypeID() -> usize;
    fn CFDictionaryGetTypeID() -> usize;
    fn CFRelease(o: *const c_void);
}
const UTF8: u32 = 0x0800_0100;
const SINT64: i32 = 4;

/// A CFString, released when dropped.
struct Key(*const c_void);
impl Key {
    fn new(s: &str) -> Key {
        let c = CString::new(s).unwrap();
        Key(unsafe { CFStringCreateWithCString(std::ptr::null(), c.as_ptr(), UTF8) })
    }
}
impl Drop for Key {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CFRelease(self.0) }
        }
    }
}

unsafe fn number(v: *const c_void) -> Option<i64> {
    if v.is_null() || CFGetTypeID(v) != CFNumberGetTypeID() {
        return None;
    }
    let mut x: i64 = 0;
    CFNumberGetValue(v, SINT64, &mut x as *mut i64 as *mut c_void).then_some(x)
}

unsafe fn string(v: *const c_void) -> Option<String> {
    if v.is_null() || CFGetTypeID(v) != CFStringGetTypeID() {
        return None;
    }
    let mut buf = [0 as c_char; 256];
    CFStringGetCString(v, buf.as_mut_ptr(), buf.len() as isize, UTF8)
        .then(|| CStr::from_ptr(buf.as_ptr()).to_string_lossy().into_owned())
}

/// The GPU's utilization (the busiest accelerator's), and this process's accumulated GPU time in ns (its user
/// clients of every accelerator, summed).
unsafe fn read(pid: u32) -> (Option<f64>, Option<u64>) {
    let mut it: IoObject = 0;
    if IOServiceGetMatchingServices(0, IOServiceMatching(c"IOAccelerator".as_ptr()), &mut it) != 0 {
        return (None, None);
    }
    let (stats_key, util_key) = (Key::new("PerformanceStatistics"), Key::new("Device Utilization %"));
    let (creator_key, usage_key, time_key) =
        (Key::new("IOUserClientCreator"), Key::new("AppUsage"), Key::new("accumulatedGPUTime"));
    let me = format!("pid {pid},");
    let mut util: Option<f64> = None;
    let mut own: Option<u64> = None;
    loop {
        let acc = IOIteratorNext(it);
        if acc == 0 {
            break;
        }
        let stats = IORegistryEntryCreateCFProperty(acc, stats_key.0, std::ptr::null(), 0);
        if !stats.is_null() {
            if CFGetTypeID(stats) == CFDictionaryGetTypeID() {
                if let Some(u) = number(CFDictionaryGetValue(stats, util_key.0)) {
                    util = Some(util.unwrap_or(0.0).max(u as f64));
                }
            }
            CFRelease(stats);
        }
        let mut kids: IoObject = 0;
        if IORegistryEntryGetChildIterator(acc, c"IOService".as_ptr(), &mut kids) == 0 {
            loop {
                let c = IOIteratorNext(kids);
                if c == 0 {
                    break;
                }
                let who = IORegistryEntryCreateCFProperty(c, creator_key.0, std::ptr::null(), 0);
                let mine = string(who).is_some_and(|s| s.starts_with(&me));
                if !who.is_null() {
                    CFRelease(who);
                }
                if mine {
                    let usage = IORegistryEntryCreateCFProperty(c, usage_key.0, std::ptr::null(), 0);
                    if !usage.is_null() {
                        if CFGetTypeID(usage) == CFArrayGetTypeID() {
                            for i in 0..CFArrayGetCount(usage) {
                                let d = CFArrayGetValueAtIndex(usage, i);
                                if !d.is_null() && CFGetTypeID(d) == CFDictionaryGetTypeID() {
                                    if let Some(ns) = number(CFDictionaryGetValue(d, time_key.0)) {
                                        *own.get_or_insert(0) += ns.max(0) as u64;
                                    }
                                }
                            }
                        }
                        CFRelease(usage);
                    }
                }
                IOObjectRelease(c);
            }
            IOObjectRelease(kids);
        }
        IOObjectRelease(acc);
    }
    IOObjectRelease(it);
    (util, own.or(Some(0)))
}

#[cfg(test)]
mod tests {
    #[test]
    fn reads_the_gpu_utilization() {
        let (util, own) = unsafe { super::read(std::process::id()) };
        let u = util.expect("an IOAccelerator with PerformanceStatistics");
        assert!((0.0..=100.0).contains(&u));
        assert!(own.is_some());
    }
}
