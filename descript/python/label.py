"""label.py — word-boundary spike (v1): VAD + RMS + spectral flatness -> 3-class
frame labels -> gapKind per inter-word gap. Uses the fixture's existing word
times (forced-alignment refinement is a later iteration).

  uv run --python .venv/bin/python python/label.py \
      --audio <clip>.wav \
      --words <clip>.json \
      --out  /tmp/.../labelout

Emits <out>/labels.json (words + per-gap gapKind + summary) and <out>/plot.png
(waveform, vad, rms, flatness, 3-class band, word spans, gap annotations)."""
import argparse, json, os
import numpy as np
import soundfile as sf
from scipy.signal import resample_poly
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import Rectangle
from silero_vad import load_silero_vad
import torch

HZ = 100                       # frame grid (10 ms) — matches Env.rms
SR16 = 16000
VAD_WIN = 512                  # silero v5 native window @16k (32 ms)


def load_mono(path):
    x, sr = sf.read(path, dtype="float64")
    if x.ndim > 1:
        x = x.mean(axis=1)
    return x, sr


def frame_rms(x, sr, hz=HZ):
    hop = sr / hz
    n = int(np.floor(len(x) / hop))
    win = int(round(hop))
    out = np.zeros(n)
    for i in range(n):
        a = int(round(i * hop))
        seg = x[a:a + win]
        if len(seg):
            out[i] = np.sqrt(np.mean(seg.astype(np.float64) ** 2))
    return out


def frame_flatness(x, sr, hz=HZ, win_ms=25):
    """spectral flatness per frame: geomean(power)/mean(power). ~1 = noise-like
    (breath/fricative/room), ~0 = tonal (voiced speech)."""
    hop = sr / hz
    n = int(np.floor(len(x) / hop))
    w = int(round(win_ms / 1000 * sr))
    window = np.hanning(w)
    out = np.zeros(n)
    for i in range(n):
        c = int(round(i * hop))
        a = max(0, c - w // 2)
        seg = x[a:a + w]
        if len(seg) < w:
            seg = np.pad(seg, (0, w - len(seg)))
        sp = np.abs(np.fft.rfft(seg * window)) ** 2 + 1e-12
        out[i] = np.exp(np.mean(np.log(sp))) / np.mean(sp)
    return out


def vad_probs(x, sr, n_frames, hz=HZ):
    """silero per-32ms prob, mapped onto the 100 Hz frame grid (step fill)."""
    x16 = resample_poly(x, SR16, sr).astype(np.float32)
    model = load_silero_vad()
    model.reset_states()
    probs, centers = [], []
    for i in range(0, len(x16) - VAD_WIN, VAD_WIN):
        chunk = torch.from_numpy(x16[i:i + VAD_WIN])
        with torch.no_grad():
            p = model(chunk, SR16).item()
        probs.append(p)
        centers.append((i + VAD_WIN / 2) / SR16)   # seconds
    probs, centers = np.array(probs), np.array(centers)
    if not len(probs):
        return np.zeros(n_frames), probs, centers
    t = np.arange(n_frames) / hz                          # nearest-center, vectorized (was O(n_frames·n_probs);
    j = np.clip(np.searchsorted(centers, t), 1, len(centers) - 1)   # blows up on hour-long audio)
    j = np.where(t - centers[j - 1] <= centers[j] - t, j - 1, j)
    return probs[j], probs, centers


# 3-class labels
SIL, SPEECH, NONSP = 0, 1, 2
NAMES = {SIL: "silence", SPEECH: "speech", NONSP: "nonspeech"}


def classify_frames(rms, vad, flat, floor, vad_thr=0.5, flat_thr=0.45):
    lab = np.full(len(rms), SIL, dtype=int)
    for i in range(len(rms)):
        if vad[i] >= vad_thr:
            lab[i] = SPEECH
        elif rms[i] >= floor:
            # energy present but not speech -> breath/click/room if noise-like
            lab[i] = NONSP if flat[i] >= flat_thr else SPEECH
        else:
            lab[i] = SIL
    return lab


def classify_gap(lab, hz, e_i, t_j, abut_ms=35):
    width = t_j - e_i
    a, b = int(round(e_i * hz)), int(round(t_j * hz))
    seg = lab[a:b] if b > a else np.array([], dtype=int)
    frac = {k: float(np.mean(seg == v)) for k, v in (("speech", SPEECH), ("silence", SIL), ("nonspeech", NONSP))} if len(seg) else {"speech": 0, "silence": 0, "nonspeech": 0}
    # longest nonspeech run -> breath span
    runs, cur = 0, 0
    for v in seg:
        cur = cur + 1 if v == NONSP else 0
        runs = max(runs, cur)
    breath_ms = runs * 1000 / hz
    if width * 1000 <= abut_ms or len(seg) == 0:
        kind = "relmin"        # jammed: words abut, one shared boundary
    elif frac["silence"] >= 0.4:
        kind = "silence"       # a real pause -> free edge
    else:
        kind = "relmin"
    return {"width_ms": round(width * 1000, 1), "kind": kind,
            "breath_ms": round(breath_ms, 1), "frac": {k: round(v, 2) for k, v in frac.items()}}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--audio", required=True)
    ap.add_argument("--words", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)

    x, sr = load_mono(args.audio)
    meta = json.load(open(args.words))
    words = meta["words"]
    prod_thr = meta.get("threshold", 0.0016)

    rms = frame_rms(x, sr)
    flat = frame_flatness(x, sr)
    vad, vraw, vcen = vad_probs(x, sr, len(rms))
    floor = max(prod_thr, float(np.percentile(rms, 20)) * 1.5)   # silence floor
    lab = classify_frames(rms, vad, flat, floor)

    gaps = []
    for i in range(len(words) - 1):
        g = classify_gap(lab, HZ, words[i]["e"], words[i + 1]["t"])
        g["after"], g["before"] = words[i]["w"], words[i + 1]["w"]
        gaps.append(g)

    out = {"audio": os.path.basename(args.audio), "hz": HZ, "floor": round(floor, 5),
           "n_frames": len(rms), "words": words, "gaps": gaps,
           "frame_label_counts": {NAMES[k]: int(np.sum(lab == k)) for k in (SIL, SPEECH, NONSP)}}
    json.dump(out, open(os.path.join(args.out, "labels.json"), "w"), indent=2)

    # plot
    t = np.arange(len(rms)) / HZ
    fig, ax = plt.subplots(5, 1, figsize=(14, 9), sharex=True,
                           gridspec_kw={"height_ratios": [2, 1, 1, 1, 0.6]})
    tw = np.arange(len(x)) / sr
    ax[0].plot(tw, x, lw=0.4, color="#888"); ax[0].set_ylabel("wave")
    for w in words:
        ax[0].add_patch(Rectangle((w["t"], -1), w["e"] - w["t"], 2, color="#7c5cff", alpha=0.18))
        ax[0].text((w["t"] + w["e"]) / 2, 0.8, w["w"], ha="center", fontsize=9, color="#5a44c0")
    ax[1].plot(t, vad, color="#3bd07f"); ax[1].axhline(0.5, ls=":", color="#888"); ax[1].set_ylabel("vad"); ax[1].set_ylim(-.05, 1.05)
    ax[2].plot(t, rms, color="#e0913b"); ax[2].axhline(floor, ls=":", color="#888"); ax[2].set_ylabel("rms")
    ax[3].plot(t, flat, color="#d04ec0"); ax[3].axhline(0.45, ls=":", color="#888"); ax[3].set_ylabel("flatness"); ax[3].set_ylim(-.05, 1.05)
    cmap = {SIL: "#222", SPEECH: "#3bd07f", NONSP: "#d04ec0"}
    for i, v in enumerate(lab):
        ax[4].add_patch(Rectangle((i / HZ, 0), 1 / HZ, 1, color=cmap[v]))
    ax[4].set_ylabel("3-class"); ax[4].set_ylim(0, 1); ax[4].set_yticks([])
    for g in gaps:
        e = next(w["e"] for w in words if w["w"] == g["after"])
        ax[4].text(e, 1.15, f'{g["kind"]}\n{g["breath_ms"]:.0f}ms br', fontsize=7, color="#ccc")
    ax[-1].set_xlabel("seconds")
    fig.suptitle(f'{os.path.basename(args.audio)} — 3-class + gapKind (floor={floor:.4f})', fontsize=11)
    fig.tight_layout()
    fig.savefig(os.path.join(args.out, "plot.png"), dpi=110)

    print(json.dumps(out, indent=2))


if __name__ == "__main__":
    main()
