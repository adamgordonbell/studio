#!/usr/bin/env -S uv run --quiet --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy", "scipy"]
# ///
"""
measure: how the sound-effect bus sits under the voice, from compile's out/sfx/cues.json.

    sfx/measure.py <out>/sfx/cues.json [--voice <voice.wav|video>] [--mix <render.mp4>] [--json <report.json>]

The voice defaults to the composition's pre-cut sound (the first .studio/audio/cut-*.wav beside the cues' out/).
Prints, all BS.1770 (K-weighted; a mono file counts once, a stereo file as the sum of its channels):

    voice integrated, bus integrated (gated, so silence between hits does not count), and with --mix the render's
    integrated and how much the effects added to it
    per cue: the bus's 3 s short-term loudness centred on the hit against the voice's integrated and against the
    voice's own short-term there; the hit's loudest 100 ms against the voice's loudest 100 ms within ±300 ms
    density: the closest two hits, and the most hits in any 2 s and any 5 s

The renderers play the mono bus in both channels at -3 dB each, so its loudness in the render is the mono file's.
"""
import argparse
import json
import subprocess
import sys
from pathlib import Path

import numpy as np
from scipy import signal

SR = 48000


def load(path: str, mono: bool = False) -> np.ndarray:
    """Any file ffmpeg reads → (channels, samples) float64 at 48 kHz."""
    ch = "1" if mono else "2"
    raw = subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-i", path, "-vn", "-ac", ch, "-ar", str(SR), "-f", "f32le", "-"],
                         capture_output=True, check=True).stdout
    x = np.frombuffer(raw, dtype=np.float32).astype(np.float64)
    return x.reshape(-1, int(ch)).T


def kweighted_power(x: np.ndarray) -> np.ndarray:
    """Per-sample K-weighted power summed over channels."""
    b1, a1 = [1.53512485958697, -2.69169618940638, 1.19839281085285], [1.0, -1.69065929318241, 0.73248077421585]
    b2, a2 = [1.0, -2.0, 1.0], [1.0, -1.99004745483398, 0.99007225036621]
    y = signal.lfilter(b2, a2, signal.lfilter(b1, a1, x, axis=1), axis=1)
    return (y**2).sum(axis=0)


def lufs(ms: float) -> float:
    return float(-0.691 + 10 * np.log10(ms + 1e-15))


class Loud:
    def __init__(self, x: np.ndarray):
        p = kweighted_power(x)
        self.cum = np.concatenate([[0], np.cumsum(p)])
        self.n = len(p)

    def window(self, center_s: float, width_s: float) -> float:
        a = int(max(0, (center_s - width_s / 2) * SR))
        b = int(min(self.n, (center_s + width_s / 2) * SR))
        w = int(width_s * SR)
        return lufs((self.cum[b] - self.cum[a]) / w) if b > a else -120.0

    def max_window(self, lo_s: float, hi_s: float, width_s: float = 0.1, hop_s: float = 0.005) -> float:
        best = -120.0
        t = lo_s
        while t <= hi_s:
            best = max(best, self.window(t, width_s))
            t += hop_s
        return best

    def integrated(self) -> float | None:
        w, h = int(0.4 * SR), int(0.1 * SR)
        idx = np.arange(0, max(1, self.n - w), h)
        blocks = (self.cum[idx + w] - self.cum[idx]) / w
        l = np.array([lufs(b) for b in blocks])
        l = l[l > -70]
        if len(l) == 0:
            return None
        gate = 10 * np.log10(np.mean(10 ** (l / 10))) - 10
        k = l[l > gate]
        return float(10 * np.log10(np.mean(10 ** (k / 10))))


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("cues")
    ap.add_argument("--voice")
    ap.add_argument("--mix")
    ap.add_argument("--json")
    a = ap.parse_args()
    meta = json.loads(Path(a.cues).read_text())
    bus_path = meta["file"]
    voice_path = a.voice
    if not voice_path:
        found = sorted((Path(a.cues).parent.parent / "audio").glob("cut-*.wav"))
        if not found:
            sys.exit("no voice: pass --voice")
        voice_path = str(found[0])
    voice = Loud(load(voice_path))
    bus = Loud(load(bus_path, mono=True))
    vi = voice.integrated()
    bi = bus.integrated()
    report = {"voice_integrated_lufs": vi, "bus_integrated_lufs": bi,
              "bus_vs_voice_integrated_db": None if bi is None or vi is None else bi - vi,
              "level_setting_db": meta["levelDb"], "cues": []}
    if a.mix:
        mi = Loud(load(a.mix)).integrated()
        report["mix_integrated_lufs"] = mi
        report["mix_minus_voice_db"] = None if mi is None or vi is None else mi - vi
    hits = [c["hitMs"] / 1000 for c in meta["cues"]]
    for c in meta["cues"]:
        t = c["hitMs"] / 1000
        st_bus = bus.window(t, 3.0)
        st_voice = voice.window(t, 3.0)
        hit = bus.max_window(t - 0.05, t + 0.15)
        vpeak = voice.max_window(t - 0.3, t + 0.3)
        report["cues"].append(dict(t=round(t, 3), sound=c["sound"], kind=c["kind"],
                                   shortterm_vs_voice_integrated=round(st_bus - vi, 1),
                                   shortterm_vs_voice_shortterm=round(st_bus - st_voice, 1),
                                   hit100_vs_voice_integrated=round(hit - vi, 1),
                                   hit100_vs_voice_peak100=round(hit - vpeak, 1)))
    gaps = np.diff(sorted(hits)) if len(hits) > 1 else np.array([])
    dens = lambda w: max((sum(1 for u in hits if s <= u < s + w) for s in hits), default=0)
    report["density"] = dict(count=len(hits), duration_s=round(bus.n / SR, 1),
                             per_minute=round(len(hits) / (bus.n / SR) * 60, 1),
                             min_gap_ms=round(float(gaps.min()) * 1000) if len(gaps) else None,
                             median_gap_ms=round(float(np.median(gaps)) * 1000) if len(gaps) else None,
                             max_in_2s=dens(2.0), max_in_5s=dens(5.0))
    col = lambda k: [c[k] for c in report["cues"]]
    if report["cues"]:
        report["summary"] = {k: dict(median=float(np.median(col(k))), min=min(col(k)), max=max(col(k)))
                             for k in ["shortterm_vs_voice_integrated", "shortterm_vs_voice_shortterm",
                                       "hit100_vs_voice_integrated", "hit100_vs_voice_peak100"]}
    fmt = lambda v: "n/a" if v is None else f"{v:.1f}"
    print(f"voice  {fmt(vi)} LUFS integrated    bus {fmt(bi)} LUFS integrated (gated)    "
          f"bus - voice {fmt(report['bus_vs_voice_integrated_db'])} dB    setting {meta['levelDb']} dB")
    if a.mix:
        print(f"render {fmt(report['mix_integrated_lufs'])} LUFS: the effects add {fmt(report['mix_minus_voice_db'])} dB")
    print(f"{'t':>7} {'sound':13} {'kind':10} {'st/voiceI':>9} {'st/voiceST':>10} {'hit/voiceI':>10} {'hit/vPeak':>9}")
    for c in report["cues"]:
        print(f"{c['t']:7.3f} {c['sound']:13} {c['kind']:10} {c['shortterm_vs_voice_integrated']:9.1f} "
              f"{c['shortterm_vs_voice_shortterm']:10.1f} {c['hit100_vs_voice_integrated']:10.1f} "
              f"{c['hit100_vs_voice_peak100']:9.1f}")
    for k, v in report.get("summary", {}).items():
        print(f"  {k:32} median {v['median']:6.1f}  range {v['min']} .. {v['max']}")
    print("  density", report["density"])
    if a.json:
        Path(a.json).write_text(json.dumps(report, indent=1))


if __name__ == "__main__":
    main()
