#!/usr/bin/env python3
"""imprint_fill.py — per-episode voice-imprint scoring for filler-lexicon words.

The acoustic third opinion behind conf=rescued (lib/filler-detect.ts): the
boundary-confidence gate blocks a cut on TEXT-ALIGNMENT evidence (STT disagrees /
tile too short); this pass judges the AUDIO. For each lexicon word with enough
trustworthy seed instances, it builds an exemplar set from the episode's own
free+high-conf hits (self-bootstrap — no cross-episode model, no mic drift),
DTW-matches every candidate-tier instance against them over log-mel, calibrates
a STRICT threshold (zero false-accepts on impostor words + shifted + merged
negative sets — err toward leaving it in), and merges per-word results into the
labels file:

  word labels gain:   imprint    — match distance (lower = more like a real
                                   freestanding instance of this word)
                      imprintOk  — under the word's strict threshold
  top level gains:    imprintVersion, imprintCal — {word: {thr, seeds, ...}}

Consumers (detectFillers) rescue a conf=low hit to conf=rescued when its label
says imprintOk — review-first in FST, never batch-cut until graduated.

  imprint_fill.py <labels.json> <wav> [--force]

Feasibility numbers behind the design (prototype: real likes median 0.049 vs mislabels/merges 0.14–0.20; at the strict
threshold 0/17 human-confirmed bads passed).
"""
import argparse, json, os, re, sys

import numpy as np
import soundfile as sf

import finelib
from scipy.signal import get_window, resample_poly

IMPRINT_VERSION = "imp-v4"  # v4: seed trust reads the label's own tile-v9 sttOk (tile.py computes
# the duration + STT 1-to-1 verdict at label time); the local stt_conf_high replica and the
# --transcript sidecar input are gone. v2: imprintOk at the 2%-FA threshold (strict kept as thrStrict).
# v3.1: outward dip search stops at the neighbour WORD's boundary (15:35 fix).
# v3: + wide-dip seam refinement (startR/startDbR/endR/endDbR) — the second signal.
# The ±20ms edge window in tile.py misses the true silence dip when the word
# anchor is off by 30–120ms (the known labeler error shape). For every scored
# instance we search a wider, mostly-outward window with the SAME fine-RMS/floor
# math as tile._edge_db and record the best dip (position + dB) when it beats the
# raw edge. Consumers only ACT on it two-signal style: detectFillers upgrades a
# near hit to free on refined dips only when the imprint also vouches (imprintOk),
# and presents the upgrade as conf=rescued (review-first, never batch-cut).

# Shared constants from labels-contract.json — the ONE source the TS consumers
# (filler-detect.ts, remove-fillers-edits.ts) read too. Never restate values here.
_CONTRACT = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "labels-contract.json")))
HESITATIONS = set(_CONTRACT["lexicon"]["hesitations"])
LEXICON = HESITATIONS | set(_CONTRACT["lexicon"]["discourse"])

# Seed selection: label-time sttOk (tile.py) plus own-edge freedom, so exemplars
# are the same hits the pipeline already trusts. (Cross-track voicing isn't
# visible per-track; own-edge <FREE_DB is the necessary part and good enough.)
FREE_DB = float(_CONTRACT["freeDb"])
CAND_DB = float(_CONTRACT["candDb"])  # only candidate-tier instances get scored (embedded never surfaces)

MIN_SEEDS = 12  # one guest track had 14 free+high likes — 15 left its whole like pool unscored
MAX_EXEMPLARS = 40
N_IMPOSTORS = 150
N_SHIFT = 60
N_MERGED = 60
SHIFT_S = 0.15
PREFILTER_TOP = 10  # cheap fixed-length cosine prefilter, DTW only the best K

SR = 16000
N_FFT, HOP, N_MEL = 400, 160, 40
MAX_CLIP_S = 2.0  # merged/garbage tiles can be long; cap the analysis window

# Wide-dip seam refinement — same formulas as tile.py's _fine/_edge_db, via finelib
# (5ms-hop RMS, floor = p20 × 1.5, dip = quietest 20ms window, dB above floor).
DIP_HOP_MS = finelib.HOP_MS
DIP_WIN = finelib.EDGE_WIN  # s — the dip is the quietest window this wide (tile._edge_db's ±win)
DIP_REACH_OUT = 0.12  # s — how far OUTWARD from the labeled boundary to search
DIP_REACH_IN = 0.04  # s — small inward allowance (anchor may be slightly wide)
DIP_MIN_GAIN_DB = 1.0  # only record a refinement that actually beats the raw edge

norm_word = lambda w: re.sub(r"[^a-z']", "", w.lower())


# ── audio + features ───────────────────────────────────────────────────────────
class Clips:
    def __init__(self, wav):
        self.wav = wav
        self.sr = sf.info(wav).samplerate

    def read(self, t0, t1):
        t1 = min(t1, t0 + MAX_CLIP_S)
        a, b = max(0, int(t0 * self.sr)), max(0, int(t1 * self.sr))
        if b <= a:
            return np.zeros(N_FFT, dtype=np.float32)
        x, _ = sf.read(self.wav, start=a, stop=b, dtype="float32", always_2d=True)
        x = x.mean(axis=1)
        if self.sr != SR:
            x = resample_poly(x, SR, self.sr)
        return x


_mel_fb = None


def mel_fb():
    global _mel_fb
    if _mel_fb is None:
        f = np.linspace(0, SR / 2, N_FFT // 2 + 1)
        mpts = np.linspace(0, 2595 * np.log10(1 + (SR / 2) / 700), N_MEL + 2)
        fpts = 700 * (10 ** (mpts / 2595) - 1)
        fb = np.zeros((N_MEL, len(f)))
        for i in range(N_MEL):
            l, c, r = fpts[i], fpts[i + 1], fpts[i + 2]
            fb[i] = np.clip(np.minimum((f - l) / max(c - l, 1e-9), (r - f) / max(r - c, 1e-9)), 0, None)
        _mel_fb = fb
    return _mel_fb


def logmel(x):
    if len(x) < N_FFT:
        x = np.pad(x, (0, N_FFT - len(x)))
    w = get_window("hann", N_FFT)
    n = 1 + (len(x) - N_FFT) // HOP
    frames = np.lib.stride_tricks.as_strided(x, (n, N_FFT), (x.strides[0] * HOP, x.strides[0])).copy()
    spec = np.abs(np.fft.rfft(frames * w, axis=1)) ** 2
    lm = np.log10(np.maximum(spec @ mel_fb().T, 1e-10))
    return lm - lm.mean(axis=0, keepdims=True)  # per-clip mean-norm (level invariance)


def unit_rows(A):
    return A / (np.linalg.norm(A, axis=1, keepdims=True) + 1e-9)


def dtw(A, B):
    """Path-normalized DTW with cosine frame distance. A:(n,d) B:(m,d)."""
    D = 1 - unit_rows(A) @ unit_rows(B).T
    n, m = D.shape
    C = np.full((n + 1, m + 1), np.inf)
    C[0, 0] = 0.0
    for i in range(1, n + 1):
        crow, cprev, drow = C[i], C[i - 1], D[i - 1]
        for j in range(1, m + 1):
            crow[j] = drow[j - 1] + min(cprev[j], crow[j - 1], cprev[j - 1])
    return C[n, m] / (n + m)


PRE_FRAMES = 20


def prevec(lm):
    """Fixed-length flattened resample — the cheap prefilter representation."""
    idx = np.linspace(0, len(lm) - 1, PRE_FRAMES).round().astype(int)
    v = lm[idx].ravel()
    return v / (np.linalg.norm(v) + 1e-9)


class Matcher:
    """Score a clip's log-mel against an exemplar set: cosine prefilter to the
    top-K nearest exemplars, DTW those, return the min distance."""

    def __init__(self, exemplar_lms):
        self.lms = exemplar_lms
        self.pre = np.stack([prevec(e) for e in exemplar_lms])

    def score(self, lm, exclude=None):
        sims = self.pre @ prevec(lm)
        if exclude is not None:
            sims[exclude] = -np.inf
        order = np.argsort(-sims)[:PREFILTER_TOP]
        return min(dtw(lm, self.lms[k]) for k in order if np.isfinite(sims[k]))


# ── wide-dip seam refinement ───────────────────────────────────────────────────
class FineRms:
    """Full-track 5ms-hop RMS + noise floor, tile.py's _fine replicated (chunked
    read so a 2GB wav never lands in memory at once)."""

    def __init__(self, wav):
        info = sf.info(wav)
        self.hop = max(1, int(info.samplerate * DIP_HOP_MS / 1000))
        self.dt = self.hop / info.samplerate
        chunks = []
        with sf.SoundFile(wav) as f:
            carry = np.zeros(0, dtype="float32")
            while True:
                x = f.read(1 << 22, dtype="float32", always_2d=True)
                if len(x) == 0:
                    break
                x = np.concatenate([carry, x.mean(axis=1)])
                n = len(x) // self.hop
                if n:
                    chunks.append(finelib.frame_rms(x, self.hop))
                carry = x[n * self.hop :]
        self.fr = np.concatenate(chunks) if chunks else np.zeros(0)
        self.floor = finelib.floor_of(self.fr)

    def dip(self, lo, hi):
        """Quietest DIP_WIN window in [lo,hi]: (centre time, dB above floor) —
        the wide-window generalization of tile._edge_db."""
        a = max(0, int(round(lo / self.dt)))
        b = min(len(self.fr), int(round(hi / self.dt)) + 1)
        w = max(1, int(round(DIP_WIN / self.dt)))
        if b - a < w:
            return None
        seg = self.fr[a:b]
        sums = np.convolve(seg, np.ones(w) / w, mode="valid")
        k = int(np.argmin(sums))
        db = finelib.db_above(float(seg[k : k + w].min()), self.floor)
        return ((a + k + w / 2) * self.dt, round(db, 1))


def refine_edges(words, i, rms):
    """Wide-dip search around word i's boundaries. The OUTWARD reach never
    crosses the neighbouring WORD's labeled boundary (minus half a dip window):
    intervening silence tiles are fair territory, but a dip inside a neighbour
    word's span can sit on a soft onset the RMS band can't see — one episode's 15:35
    "like" took the next word with it that way. Inward reach (±40ms into the
    word's own tile) stays: it serves the merged-anchor case. Returns
    label-field updates."""
    w = words[i]
    upd = {}
    pad = DIP_WIN / 2
    prev_end = words[i - 1]["end"] if i > 0 else 0.0
    next_start = words[i + 1]["start"] if i + 1 < len(words) else w["end"] + DIP_REACH_OUT
    lo = max(w["start"] - DIP_REACH_OUT, prev_end + pad)
    if lo < w["start"] + DIP_REACH_IN:
        d = rms.dip(lo, w["start"] + DIP_REACH_IN)
        if d and d[1] <= w.get("startDb", 999) - DIP_MIN_GAIN_DB:
            upd["startR"], upd["startDbR"] = round(d[0], 3), d[1]
    hi = min(w["end"] + DIP_REACH_OUT, next_start - pad)
    if w["end"] - DIP_REACH_IN < hi:
        d = rms.dip(w["end"] - DIP_REACH_IN, hi)
        if d and d[1] <= w.get("endDb", 999) - DIP_MIN_GAIN_DB:
            upd["endR"], upd["endDbR"] = round(d[0], 3), d[1]
    return upd


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("labels")
    ap.add_argument("wav")
    ap.add_argument("--force", action="store_true")
    args = ap.parse_args()

    lj = json.load(open(args.labels))
    if not args.force and lj.get("imprintVersion") == IMPRINT_VERSION:
        print(f"imprint fresh ({IMPRINT_VERSION}) — {os.path.basename(args.labels)}")
        return
    labels = lj["labels"]
    words = [l for l in labels if l.get("kind") == "word"]
    # Strip every field this pass owns before rescoring — a word that no longer
    # earns a refinement must not keep a stale one from a previous version (v3's
    # into-the-neighbour endR survived the v3.1 rescore exactly this way).
    for w in words:
        for k in ("imprint", "imprintOk", "startR", "startDbR", "endR", "endDbR"):
            w.pop(k, None)

    clips = Clips(args.wav)
    rng = np.random.default_rng(7)
    cal = {}
    n_scored = 0
    print("  computing full-track fine RMS for seam refinement…")
    rms = FineRms(args.wav)
    n_refined = 0

    # candidate instances by lexicon word (own-edge candidate tier only — an
    # embedded instance never surfaces, so a score would be dead weight)
    by_word = {}
    for i, w in enumerate(words):
        b = norm_word(w["w"])
        if b in LEXICON and max(w.get("startDb", 999), w.get("endDb", 999)) < CAND_DB and w["end"] > w["start"]:
            by_word.setdefault(b, []).append(i)

    for bare, idxs in sorted(by_word.items()):
        seeds = [
            i
            for i in idxs
            if max(words[i].get("startDb", 999), words[i].get("endDb", 999)) < FREE_DB
            and words[i].get("sttOk", True)  # tile-v9 verdict; absent (old labels) ⇒ trusted
        ]
        if len(seeds) < MIN_SEEDS:
            print(f"  {bare}: {len(seeds)} seeds < {MIN_SEEDS} — skipped")
            continue

        rng.shuffle(seeds)
        ex_idx = seeds[:MAX_EXEMPLARS]
        ex_lms = [logmel(clips.read(words[i]["start"], words[i]["end"])) for i in ex_idx]
        matcher = Matcher(ex_lms)
        ex_pos = {wi: k for k, wi in enumerate(ex_idx)}  # word idx → exemplar slot (self-exclusion)

        # negatives: impostor words (similar duration, non-lexicon), shifted
        # seeds (mis-anchor sim), merged-with-next (merge sim)
        durs = [words[i]["end"] - words[i]["start"] for i in seeds]
        lo, hi = np.percentile(durs, 10), np.percentile(durs, 90)
        imp = [
            (w["start"], w["end"])
            for w in words
            if norm_word(w["w"]) not in LEXICON and 0.12 <= w["end"] - w["start"] and lo <= w["end"] - w["start"] <= hi
        ]
        rng.shuffle(imp)
        neg = imp[:N_IMPOSTORS]
        neg += [(words[i]["start"] + SHIFT_S, words[i]["end"] + SHIFT_S) for i in seeds[:N_SHIFT]]
        merged = []
        for i in seeds[:N_MERGED]:
            j = i + 1
            if j < len(words) and words[j]["start"] - words[i]["end"] < 0.4:
                merged.append((words[i]["start"], words[j]["end"]))
        neg += merged
        neg_scores = [matcher.score(logmel(clips.read(a, b))) for a, b in neg]
        # Two calibration points: strict = zero false-accepts on the negative sets
        # (v1's bar); operational = 2%-FA (a by-ear review of the strict tier played
        # clean, and the prototype measured recall 42%→89% going strict→2%).
        # The 2% point rests on ~4 samples of a small negative pool, so it can run
        # away when the pool is acoustically easy (one track's "right": p2 = 0.111,
        # passing 90% of candidates) — cap it at 2× the strict bar.
        thr_strict = float(min(neg_scores))
        thr = float(min(np.percentile(neg_scores, 2), 2 * thr_strict))

        n_ok = 0
        for i in idxs:
            s = matcher.score(logmel(clips.read(words[i]["start"], words[i]["end"])), exclude=ex_pos.get(i))
            words[i]["imprint"] = round(float(s), 4)
            words[i]["imprintOk"] = bool(s < thr)
            n_ok += s < thr
            n_scored += 1
            upd = refine_edges(words, i, rms)
            if upd:
                words[i].update(upd)
                n_refined += 1
        # Separation sanity: seed instances are verified-real, so their median score
        # anchors where the real population sits. A threshold far above it (>3×)
        # means the negative pool was acoustically easy and the bar drifted loose.
        seed_scores = [words[i]["imprint"] for i in seeds if "imprint" in words[i]]
        sep = float(np.median(seed_scores)) if seed_scores else float("nan")
        cal[bare] = {
            "thr": round(thr, 4),
            "thrStrict": round(thr_strict, 4),
            "seedMedian": round(sep, 4),
            "seeds": len(seeds),
            "exemplars": len(ex_idx),
            "negatives": len(neg),
            "scored": len(idxs),
            "pass": int(n_ok),
        }
        loose = " ⚠ LOOSE (thr >3× seed-median — negative pool too easy)" if sep == sep and thr > 3 * sep else ""
        print(
            f"  {bare}: thr {thr:.3f} (2%-FA capped at 2×strict {thr_strict:.3f}) on {len(neg)} negs, "
            f"scored {len(idxs)}, pass {n_ok}, seed-median {sep:.3f}{loose}"
        )

    lj["imprintVersion"] = IMPRINT_VERSION
    lj["imprintCal"] = cal
    tmp = args.labels + f".tmp-{os.getpid()}"
    with open(tmp, "w") as f:
        json.dump(lj, f)
    os.replace(tmp, args.labels)
    print(f"imprint: {n_scored} instances scored, {n_refined} seam-refined → {os.path.basename(args.labels)}")


if __name__ == "__main__":
    main()
