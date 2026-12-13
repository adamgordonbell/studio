#!/usr/bin/env -S uv run --quiet --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy", "scipy"]
# ///
"""
generate: the built-in sound-effect library, made from noise and sine waves, so it has no licence question.

    sfx/generate.py            # → sfx/library/<name>.wav (48 kHz mono 16-bit) + sfx/library.json

Every sound is synthesised here from a fixed seed, so running it again writes the same files. Each one is
normalised to the same hit loudness (the loudest 100 ms, K-weighted as BS.1770 does: HIT_LUFS) with its peak
under PEAK_DBFS, so the mixer can place any of them at one level under the voice (src/sfx/, docs/sfx.md).

library.json records, per sound, its length and `peakMs`: where its energy peaks from the start of the file. A
whoosh is heard at its middle, so a cue that wants the whoosh to peak as a card lands starts it that much early.

Change a sound by changing its function and running this again; commit the script, the WAVs and the JSON together.
"""
import json
import sys
from pathlib import Path

import numpy as np
from scipy import signal
from scipy.io import wavfile

SR = 48000
HIT_LUFS = -12.0
PEAK_DBFS = -1.0
HERE = Path(__file__).resolve().parent
OUT = HERE / "library"


def t_axis(seconds: float) -> np.ndarray:
    return np.arange(int(seconds * SR)) / SR


def noise(rng: np.random.Generator, n: int) -> np.ndarray:
    return rng.standard_normal(n)


def env_ad(n: int, attack: float, decay_tau: float) -> np.ndarray:
    """Linear attack over `attack` s, then an exponential decay with time constant `decay_tau` s."""
    t = np.arange(n) / SR
    a = np.clip(t / max(attack, 1e-4), 0, 1)
    d = np.exp(-np.maximum(0, t - attack) / decay_tau)
    return a * d


def fade_tail(x: np.ndarray, ms: float = 8) -> np.ndarray:
    n = min(len(x), int(ms / 1000 * SR))
    x = x.copy()
    x[-n:] *= np.linspace(1, 0, n) ** 2
    return x


def swept_bandpass(x: np.ndarray, f0: np.ndarray, q: float) -> np.ndarray:
    """A state-variable band-pass whose centre follows f0 (Hz per sample): the moving resonance of a whoosh."""
    y = np.zeros_like(x)
    low = band = 0.0
    damp = 1.0 / q
    for i in range(len(x)):
        f = 2 * np.sin(np.pi * min(f0[i], SR / 6) / SR)
        high = x[i] - low - damp * band
        band += f * high
        low += f * band
        y[i] = band
    return y


def whoosh(rng, seconds: float, f_lo: float, f_hi: float, peak_at: float, q: float = 1.6) -> np.ndarray:
    """Noise through a band-pass that sweeps up to f_hi at `peak_at` (0–1 of the length) and back down, with the
    loudness peaking there too: air moving past. Two slightly detuned sweeps for some body."""
    n = int(seconds * SR)
    u = np.arange(n) / n
    shape = np.where(u < peak_at, (u / peak_at) ** 2.2, ((1 - u) / (1 - peak_at)) ** 1.6)
    f = f_lo * (f_hi / f_lo) ** shape
    x = swept_bandpass(noise(rng, n), f, q) + 0.6 * swept_bandpass(noise(rng, n), f * 1.35, q * 1.3)
    x *= shape**1.3
    return fade_tail(x)


def swipe(rng) -> np.ndarray:
    """A quick bright brush downwards: high-passed noise, a fast falling band, 180 ms."""
    n = int(0.18 * SR)
    u = np.arange(n) / n
    f = 9000 * (1500 / 9000) ** u
    x = swept_bandpass(noise(rng, n), f, 1.2)
    x = signal.sosfilt(signal.butter(2, 900, "highpass", fs=SR, output="sos"), x)
    x *= np.sin(np.pi * np.minimum(1, u / 0.35) / 2) * (1 - u) ** 1.5
    return fade_tail(x)


def pop(rng, f_start: float, f_end: float, seconds: float = 0.12) -> np.ndarray:
    """A soft pop: a sine whose pitch drops fast (a bubble), a touch of filtered click on the front."""
    t = t_axis(seconds)
    f = f_end + (f_start - f_end) * np.exp(-t / 0.012)
    ph = 2 * np.pi * np.cumsum(f) / SR
    body = np.sin(ph) * env_ad(len(t), 0.002, 0.03)
    click = signal.sosfilt(signal.butter(2, [1500, 5000], "bandpass", fs=SR, output="sos"), noise(rng, len(t)))
    click *= env_ad(len(t), 0.0005, 0.003) * 0.25
    return fade_tail(body + click)


def click(rng) -> np.ndarray:
    """A UI click: a ring near 3.2 kHz and a lower knock at 900 Hz, struck by a short noise transient, 60 ms.

    The rings carry the sound, not the strike: an impulse alone peaks far over its loudness (24 dB over its loudest
    100 ms, against about 12 for the others), so it could not reach HIT_LUFS under PEAK_DBFS, and at the bus's
    level the limiter took 4 dB off it."""
    n = int(0.06 * SR)
    t = np.arange(n) / SR
    hi = np.sin(2 * np.pi * 3200 * t + rng.uniform(0, 2 * np.pi)) * env_ad(n, 0.0008, 0.014)
    lo = np.sin(2 * np.pi * 900 * t + rng.uniform(0, 2 * np.pi)) * env_ad(n, 0.0008, 0.018) * 0.6
    b, a = signal.iirpeak(3200, 4, fs=SR)
    strike = signal.lfilter(b, a, noise(rng, n)) * env_ad(n, 0.0003, 0.002) * 0.5
    return fade_tail(hi + lo + strike)


def tick(rng, f_res: float, body_hz: float) -> np.ndarray:
    """A typing tick: a key's plastic click (noise ringing a resonance) and the thock under it, 45 ms."""
    n = int(0.045 * SR)
    burst = noise(rng, n) * env_ad(n, 0.0003, 0.004)
    b, a = signal.iirpeak(f_res, 6, fs=SR)
    top = signal.lfilter(b, a, burst)
    t = np.arange(n) / SR
    thock = np.sin(2 * np.pi * body_hz * t) * env_ad(n, 0.001, 0.012) * 0.35
    return fade_tail(top + thock)


def riser(rng, seconds: float = 1.2) -> np.ndarray:
    """Tension building into a reveal: noise through a band that climbs, a sine sweeping up an octave and a half,
    getting louder to the end, then a quick 30 ms release."""
    n = int(seconds * SR)
    u = np.arange(n) / n
    f = 400 * (6000 / 400) ** (u**1.5)
    air = swept_bandpass(noise(rng, n), f, 2.5)
    tone_f = 220 * 2 ** (1.5 * u**1.3)
    tone = np.sin(2 * np.pi * np.cumsum(tone_f) / SR) + 0.3 * np.sin(2 * np.pi * np.cumsum(tone_f * 2.01) / SR)
    x = air + 0.25 * tone
    x *= u**2.4
    rel = int(0.03 * SR)
    x[-rel:] *= np.linspace(1, 0, rel)
    return x


def hit(rng) -> np.ndarray:
    """A low hit: a kick-like sine falling from 130 to 45 Hz with a slow tail, a short noise transient on top, and
    gentle saturation for weight on small speakers. 600 ms."""
    t = t_axis(0.6)
    f = 45 + 85 * np.exp(-t / 0.035)
    body = np.sin(2 * np.pi * np.cumsum(f) / SR) * env_ad(len(t), 0.002, 0.16)
    trans = signal.sosfilt(signal.butter(2, [200, 3000], "bandpass", fs=SR, output="sos"), noise(rng, len(t)))
    trans *= env_ad(len(t), 0.0005, 0.012) * 0.5
    x = np.tanh(1.8 * (body + trans)) / np.tanh(1.8)
    return fade_tail(x, 30)


def ding(rng) -> np.ndarray:
    """A small bell: inharmonic partials (a struck bar's ratios) on 1320 Hz, the higher ones dying faster. 1.4 s."""
    t = t_axis(1.4)
    f0 = 1320
    x = np.zeros_like(t)
    for ratio, amp, tau in [(1.0, 1.0, 0.55), (2.76, 0.45, 0.22), (5.40, 0.25, 0.1), (8.93, 0.12, 0.05)]:
        x += amp * np.sin(2 * np.pi * f0 * ratio * t + rng.uniform(0, 2 * np.pi)) * np.exp(-t / tau)
    x *= np.clip(t / 0.002, 0, 1)
    return fade_tail(x, 40)


def kweight(x: np.ndarray) -> np.ndarray:
    b1, a1 = [1.53512485958697, -2.69169618940638, 1.19839281085285], [1.0, -1.69065929318241, 0.73248077421585]
    b2, a2 = [1.0, -2.0, 1.0], [1.0, -1.99004745483398, 0.99007225036621]
    return signal.lfilter(b2, a2, signal.lfilter(b1, a1, x))


def hit_lufs(x: np.ndarray) -> float:
    """The loudest 100 ms, K-weighted: how loud the sound is when it hits. Mono counts once (BS.1770)."""
    k = kweight(np.concatenate([x, np.zeros(int(0.1 * SR))])) ** 2
    w = int(0.1 * SR)
    c = np.concatenate([[0], np.cumsum(k)])
    ms = (c[w:] - c[:-w]) / w
    return float(-0.691 + 10 * np.log10(ms.max() + 1e-12))


def peak_ms(x: np.ndarray) -> float:
    """Where the sound's energy peaks (the loudest 20 ms), from the start of the file."""
    w = int(0.02 * SR)
    e = np.convolve(x**2, np.ones(w) / w, mode="same")
    return round(float(np.argmax(e)) / SR * 1000, 1)


SOUNDS = {
    # name: (function, what it is for)
    "whoosh-short": (lambda r: whoosh(r, 0.28, 350, 5000, 0.55), "a quick move: a word or small card sliding in"),
    "whoosh": (lambda r: whoosh(r, 0.5, 250, 4200, 0.6), "a card or panel sliding in, a slide change"),
    "whoosh-long": (lambda r: whoosh(r, 0.9, 180, 3200, 0.62, q=1.3), "a big move: a full-frame cutaway, a zoom"),
    "swipe": (swipe, "a wipe or push transition"),
    "pop": (lambda r: pop(r, 900, 330), "something landing: a card or big word arriving"),
    "pop-low": (lambda r: pop(r, 520, 170, 0.15), "a heavier landing"),
    "click": (click, "a click, a step in a list"),
    "tick-1": (lambda r: tick(r, 3600, 240), "a typed letter or word (one of three, rotated)"),
    "tick-2": (lambda r: tick(r, 2900, 210), "a typed letter or word"),
    "tick-3": (lambda r: tick(r, 4300, 270), "a typed letter or word"),
    "riser": (riser, "tension into a reveal; ends on the reveal"),
    "hit": (hit, "a low thump: a punch-in, a big reveal"),
    "ding": (ding, "a bell: a checkmark, a right answer"),
}


def main() -> None:
    if len(sys.argv) > 1 and sys.argv[1] in ("-h", "--help"):
        print(__doc__)
        return
    OUT.mkdir(exist_ok=True)
    manifest = {}
    for i, (name, (fn, use)) in enumerate(SOUNDS.items()):
        rng = np.random.default_rng(1000 + i)
        x = fn(rng).astype(np.float64)
        x -= x.mean()
        x *= 10 ** ((HIT_LUFS - hit_lufs(x)) / 20)
        peak = np.abs(x).max()
        ceiling = 10 ** (PEAK_DBFS / 20)
        if peak > ceiling:
            x *= ceiling / peak
        pcm = np.round(np.clip(x, -1, 1) * 32767).astype(np.int16)
        wavfile.write(OUT / f"{name}.wav", SR, pcm)
        y = pcm.astype(np.float64) / 32767
        manifest[name] = {
            "file": f"library/{name}.wav",
            "durationMs": round(len(pcm) / SR * 1000, 1),
            "peakMs": peak_ms(y),
            "hitLufs": round(hit_lufs(y), 2),
            "peakDbfs": round(20 * np.log10(np.abs(y).max()), 2),
            "use": use,
        }
        print(f"{name:14} {manifest[name]['durationMs']:7.1f} ms  peak at {manifest[name]['peakMs']:6.1f} ms  "
              f"{manifest[name]['hitLufs']:6.2f} LUFS(100 ms)  {manifest[name]['peakDbfs']:6.2f} dBFS")
    (HERE / "library.json").write_text(json.dumps({"sampleRate": SR, "hitLufs": HIT_LUFS, "sounds": manifest},
                                                  indent=1) + "\n")


if __name__ == "__main__":
    main()
