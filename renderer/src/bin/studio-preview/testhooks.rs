//! Switches for making trouble on purpose, to see what the player does about it (none is on unless set):
//!
//! - `STUDIO_PREVIEW_SLOW_DECODE=<ms>`: each decoded frame takes this much longer (a stall: buffering).
//! - `STUDIO_PREVIEW_SLOW_DRAW=<ms>`: each frame drawn live (not from the render cache) takes a random 0–2× this
//!   much longer (heavy frames: drops live, none from the cache).
//! - `STUDIO_PREVIEW_CACHE_CHAOS=<percent>`: that share of the cache's segment renders is killed part way (as a
//!   crash would end it), and each starts 0–2 s late.
use std::sync::OnceLock;
use std::time::Duration;

fn env_num(name: &str) -> u64 {
    std::env::var(name).ok().and_then(|v| v.parse().ok()).unwrap_or(0)
}

pub fn slow_decode() {
    static MS: OnceLock<u64> = OnceLock::new();
    let ms = *MS.get_or_init(|| env_num("STUDIO_PREVIEW_SLOW_DECODE"));
    if ms > 0 {
        std::thread::sleep(Duration::from_millis(ms));
    }
}

/// `cached`: the frame comes from the render cache (never slowed).
pub fn slow_draw(cached: bool) {
    static MS: OnceLock<u64> = OnceLock::new();
    let ms = *MS.get_or_init(|| env_num("STUDIO_PREVIEW_SLOW_DRAW"));
    if ms > 0 && !cached {
        std::thread::sleep(Duration::from_micros(below(ms * 2000)));
    }
}

/// The percent of cache renders to kill (0: none).
pub fn cache_chaos() -> u64 {
    static P: OnceLock<u64> = OnceLock::new();
    *P.get_or_init(|| env_num("STUDIO_PREVIEW_CACHE_CHAOS"))
}

/// A pseudo-random number below `n` (xorshift, seeded from the clock).
pub fn below(n: u64) -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static S: AtomicU64 = AtomicU64::new(0);
    let mut x = S.load(Ordering::Relaxed);
    if x == 0 {
        x = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(1)
            | 1;
    }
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
