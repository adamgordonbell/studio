#!/usr/bin/env -S uv run --quiet --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy", "scipy", "soundfile"]
# ///
"""
declick: remove mouth clicks and other short impulsive clicks from a speech recording.

A click is found from the autoregressive prediction residual *inside the band where clicks live*, and removed
with a smooth bell-shaped gain dip in that band only. The speech under the click, and everything outside the
band, passes through untouched.

    declick.py in.wav out.wav                              # tuned defaults
    declick.py in.wav out.wav --band-lo 600 --atten 0.18   # adjusted for one recording

`studio declick` runs this; `master.py` runs it as its first step (audio/README.md).

WHY band-split and attenuate, not interpolate the whole waveform: a click is a small dot in time and frequency.
Interpolating the full-band waveform across it destroys the speech formants underneath, which sounds worse than
the click. A fast gain notch amplitude-modulates the band and leaves a new, fainter click. Splitting the band
out and dipping it with a smooth bell avoids both.

The defaults were tuned against a commercial declicker's output on one episode (the same audio before and after
its de-click pass), by coordinate descent on how much in-band energy each click loses, and checked on clicks
held out from the tuning. In blind listening it beats the untouched audio on audible clicks and does not make
anything worse; the commercial tool still edges it, with wider smoothing.

--band-lo and --band-hi are what such tools call the low and high frequency sliders; --atten is the depth.
"""
import argparse
import sys

import numpy as np
import soundfile as sf
from scipy.linalg import solve_toeplitz
from scipy.ndimage import median_filter
from scipy.signal import butter, filtfilt, lfilter

# The tuned settings: every key is a flag (band_lo → --band-lo) and a keyword of declick_channel.
DEFAULTS = {
    "band_lo": 800.0,  # Hz: the click band's low edge
    "band_hi": 8000.0,  # Hz: its high edge
    "thresh": 10.0,  # detection threshold, × the local residual sigma
    "prom_db": 10.0,  # a click's peak has to stand this far above the 100 ms around it
    "width_ms": 12.0,  # width of the repair dip, centred on the click
    "maxcore_ms": 30.0,  # longest dip: anything longer is not a click
    "atten": 0.25,  # in-band gain at the centre of the dip (0 = full notch)
    "p": 32,  # AR model order
    "block": 2048,  # AR analysis block, samples
    "max_gap": 8,  # residual samples this close together are one click
}


def ar_residual(x, p, block, hop):
    """What an order-p linear predictor fitted per block cannot predict of x: speech is predictable, a click is not."""
    n = len(x)
    res = np.zeros(n)
    wsum = np.zeros(n)
    win = np.hanning(block)
    for start in range(0, max(1, n - block + 1), hop):
        seg = x[start : start + block]
        if len(seg) < block:
            break
        sw = seg * win
        ac = np.correlate(sw, sw, mode="full")[block - 1 : block - 1 + p + 1]
        if ac[0] <= 0:
            continue
        ac[0] *= 1.0001
        try:
            a = solve_toeplitz((ac[:p], ac[:p]), ac[1 : p + 1])
        except Exception:
            continue
        e = lfilter(np.r_[1.0, -a], [1.0], seg)
        res[start : start + block] += e * win
        wsum[start : start + block] += win
    wsum[wsum == 0] = 1.0
    return res / wsum


def local_sigma(absr, sr):
    """A robust running scale of the residual (median over 10 ms blocks, smoothed), floored so silence can't trigger."""
    B = max(1, int(0.010 * sr))
    nb = len(absr) // B
    blk = absr[: nb * B].reshape(nb, B)
    med = np.median(blk, axis=1)
    sm = median_filter(med, size=5)
    floor = np.median(med) * 0.5 + 1e-12
    sm = np.maximum(sm, floor)
    sigma = np.repeat(1.4826 * sm, B)
    return np.r_[sigma, np.full(len(absr) - len(sigma), sigma[-1] if len(sigma) else 1.0)]


def declick_channel(
    x, sr, *, band_lo, band_hi, thresh, prom_db, width_ms, maxcore_ms, atten, p, block, max_gap
):
    """One channel (float array) → (declicked, repairs, candidates dropped for not standing out enough)."""
    nyq = sr / 2.0
    band_hi = min(band_hi, nyq * 0.99)
    bb, ba = butter(4, [band_lo / nyq, band_hi / nyq], btype="band")
    band = filtfilt(bb, ba, x)  # the click band
    rest = x - band  # everything else: passes through untouched

    res = ar_residual(band, p, block, block // 2)
    absr = np.abs(res)
    sigma = local_sigma(absr, sr)
    idx = np.flatnonzero(absr > (thresh * sigma))
    if len(idx) == 0:
        return x.copy(), 0, 0
    gaps = np.flatnonzero(np.diff(idx) > max_gap)
    cores = list(zip(np.r_[idx[0], idx[gaps + 1]], np.r_[idx[gaps], idx[-1]]))

    band_fixed = band.copy()
    maxcore = int(maxcore_ms / 1000 * sr)
    half = int(width_ms / 1000 * sr / 2)
    ctx = int(0.10 * sr)
    repairs = 0
    dropped = 0
    for cs, ce in cores:
        peak = np.abs(band[cs : ce + 1]).max()
        a, b = max(0, cs - ctx), min(len(band), ce + ctx)
        around = np.r_[band[a:cs], band[ce + 1 : b]]
        crms = np.sqrt(np.mean(around**2)) if len(around) else 1e-9
        if 20 * np.log10(max(peak, 1e-9) / max(crms, 1e-9)) < prom_db:
            dropped += 1
            continue
        pk = cs + int(np.argmax(absr[cs : ce + 1]))
        s = max(0, min(cs, pk - half))
        e = min(len(band) - 1, max(ce, pk + half))
        e = min(e, s + maxcore)
        gap = np.arange(s, e + 1)
        bump = 0.5 - 0.5 * np.cos(np.linspace(0, 2 * np.pi, len(gap)))  # 0 at the edges, 1 at the centre
        band_fixed[gap] = band[gap] * (1 - (1 - atten) * bump)
        repairs += 1
    return rest + band_fixed, repairs, dropped


def declick_file(infile, outfile, **settings):
    """infile → outfile (16-bit WAV, same rate and channels). Returns what it did, for the caller to print."""
    s = {**DEFAULTS, **settings}
    data, sr = sf.read(infile, dtype="float64", always_2d=True)  # (samples, channels): stereo stays stereo
    if data.shape[0] < s["block"]:
        raise ValueError(f"{infile} is too short to declick ({data.shape[0]} samples; it needs {s['block']})")
    out = np.empty_like(data)
    repairs = dropped = 0
    for ch in range(data.shape[1]):
        y, r, d = declick_channel(data[:, ch], sr, **s)
        out[:, ch] = np.clip(y, -1, 1)
        repairs += r
        dropped += d
    sf.write(outfile, out if data.shape[1] > 1 else out[:, 0], sr, subtype="PCM_16", format="WAV")
    seconds = data.shape[0] / sr
    return {
        "repairs": repairs,
        "dropped": dropped,
        "seconds": seconds,
        "channels": data.shape[1],
        "band": (s["band_lo"], s["band_hi"]),
    }


def summary(r):
    per_min = r["repairs"] / r["seconds"] * 60 if r["seconds"] else 0.0
    return (
        f"declick: {r['repairs']} repairs ({per_min:.1f}/min), {r['dropped']} below the prominence gate, "
        f"band={r['band'][0]:.0f}-{r['band'][1]:.0f}Hz, {r['channels']}ch"
    )


def add_settings(ap):
    """The declick flags, on any parser (master.py takes them too)."""
    g = ap.add_argument_group("declick settings")
    d = DEFAULTS
    g.add_argument("--band-lo", type=float, default=d["band_lo"], metavar="HZ", help="click band low edge (%(default)s)")
    g.add_argument("--band-hi", type=float, default=d["band_hi"], metavar="HZ", help="click band high edge (%(default)s)")
    g.add_argument("--thresh", type=float, default=d["thresh"], help="detection threshold, × local residual sigma (%(default)s)")
    g.add_argument("--prom-db", type=float, default=d["prom_db"], metavar="DB", help="least prominence of a click over its surroundings (%(default)s)")
    g.add_argument("--width-ms", type=float, default=d["width_ms"], metavar="MS", help="width of the repair dip (%(default)s)")
    g.add_argument("--maxcore-ms", type=float, default=d["maxcore_ms"], metavar="MS", help="longest repair (%(default)s)")
    g.add_argument("--atten", type=float, default=d["atten"], help="in-band gain at the click's centre, 0 = full notch (%(default)s)")
    g.add_argument("--p", type=int, default=d["p"], help="AR model order (%(default)s)")
    g.add_argument("--block", type=int, default=d["block"], help="AR analysis block in samples (%(default)s)")
    g.add_argument("--max-gap", type=int, default=d["max_gap"], help="samples that join two detections into one click (%(default)s)")


def settings_from(args):
    return {k: getattr(args, k) for k in DEFAULTS}


def main(argv=None):
    ap = argparse.ArgumentParser(
        prog="declick", description="Band-split declicker for speech: in.wav → out.wav (16-bit, same rate and channels)."
    )
    ap.add_argument("infile")
    ap.add_argument("outfile")
    add_settings(ap)
    a = ap.parse_args(argv)
    try:
        print(summary(declick_file(a.infile, a.outfile, **settings_from(a))))
    except (OSError, ValueError, sf.LibsndfileError) as e:
        sys.exit(f"declick: {e}")


if __name__ == "__main__":
    main()
