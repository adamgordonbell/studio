#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy", "scipy", "soundfile"]
# ///
"""Crosstalk gate: two mics recorded in one room in, one clean track per speaker out.

Each mic picks up its own speaker and, more quietly, the other one. This mutes that bleed, so each
output holds only its own speaker and is silent where the other talks. The outputs keep the
inputs' timing (same sample rate, same start, whole 10 ms frames), so the pair stays in sync.

  1. DETECT  every 10 ms frame is A, B, both or neither, from a fitted bleed filter and what is
             left after subtracting it (crosstalk_detector.py).
  2. SMOOTH  the jittery frame track is rounded up to utterance-shaped runs: pure pauses closed,
             slivers under 150 ms dropped.
  3. GATE    each mic's energy is cut into utterance-sized SECTIONS, and each whole section is
             kept or muted by dominance (is this mic the louder one?) plus the detector's vote.
             Bleed is partner-dominant, so it never enters an own section.

  studio crosstalk-gate --a host.wav --b guest.wav --a-label host --b-label guest --out-dir cleaned/
      -> cleaned/host_cleaned.wav, cleaned/guest_cleaned.wav   (16-bit PCM)

  studio crosstalk-gate --a a.wav --b b.wav --a-out a-clean.wav --b-out b-clean.wav

Detect track and render track can differ. Detection wants the level relationship of the raw
mics; what you ship may be a levelled copy. Pass it as --a-render / --b-render: the dominance
test and the muted output then use the render pair, detection the --a/--b pair. Never render a
float file whose peaks pass full scale (normalize_pair.py writes those, as detector input only):
the 16-bit output would clip, and the run warns when it does.

The mic balance (the level difference at which neither speaker is louder) is measured from the
audio on each run, once for the detect pair and once for the render pair, and printed.
--balance fixed uses the constant instead. --save-states writes the smoothed state track (uint8
per 10 ms frame: 0 neither, 1 A, 2 B, 3 both); --load-states gates from one without detecting
again, which is how to compare gate settings in about a minute. More in CROSSTALK.md.
"""
import os
for _v in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS",
           "VECLIB_MAXIMUM_THREADS", "NUMEXPR_NUM_THREADS"):
    os.environ.setdefault(_v, "1")          # single-thread BLAS: parallelism is across detect workers

import argparse
import sys
import time
from multiprocessing import Pool
from pathlib import Path

import numpy as np
import soundfile as sf
from scipy.signal import butter, sosfiltfilt

from crosstalk_detector import A, B, BOTH, FRAME_MS, GAP_OFFSET_DB, classify

# ---- gate constants (each has a flag; the defaults are the ones tuned by ear on real episodes) ----
BAND = (150, 6000)
ENV_SMOOTH_MS = 30.0
SECTION_DROP_DB = 22.0    # a section spans frames within this of the mic's speech peak (catches a quiet first word)
DOM_MARGIN_DB = 8.0       # a section frame must be own-dominant within this (excludes partner bleed)
DOM_KEEP_DB = 6.0         # a clearly own-dominant section is kept whatever the detector voted
SECTION_GAP_MS = 450.0    # bridge pauses inside an utterance up to this
PARTNER_TURN_MS = 150.0   # a partner-dominant gap this long is a real turn (mute it); shorter is a dip (bridge)
WEIGHT_THRESH = 0.35      # keep a section when at least this fraction of it is labelled this speaker
MIN_SECTION_MS = 60.0
RELEASE_DROP_DB = 18.0    # tail release: hold a section open through its decay, this far under the
RELEASE_HOLD_MS = 100.0   # section floor, while this speaker is outright louder. 0 = off.
RELEASE_MAX_MS = 800.0
RELEASE_DOM_DB = 0.0
KEEP_LEAN_DB = 5.0        # with --balance auto: each speaker's dominance is read this many dB in their own
                          # favour, on their own track. A plain midpoint mutes the quieter speaker's short
                          # replies (55 words on one episode); the cost of the lean is bleed, not words.
PAD_PRE_MS = 175.0        # edge pad: soft onsets ("s", "th", "h") and final consonants sit 5-23 dB under
PAD_POST_MS = 125.0       # the section floor, so no level test finds them. 0 = off. 25 ms of each is the fade.
FADE_MS = 25.0
SMOOTH_MIN_GAP_MS = 120.0
SMOOTH_MIN_ON_MS = 150.0


# ======================== 1. DETECT (chunked, parallel) ========================
# The detector takes its noise floors as percentiles of what it is given and was validated on
# 20-30 s clips, so chunk at 30 s (1 s of context each side for FIR continuity) to stay in that
# regime. Workers are single-threaded (BLAS pinned above); parallel across chunks.

def _read(path, t0, t1, sr):
    a, _ = sf.read(str(path), start=int(t0 * sr), stop=int(t1 * sr), dtype="float32", always_2d=False)
    return (a.mean(1) if a.ndim > 1 else a).astype(np.float64)


def _worker(job):
    idx, t0, t1, sr, dur, pad, frame_ms, a_path, b_path, offset = job
    rs = max(0.0, t0 - pad); re = min(dur, t1 + pad)
    a = _read(a_path, rs, re, sr); b = _read(b_path, rs, re, sr)
    fs = frame_ms / 1000.0
    skip = int(round((t0 - rs) / fs)); n_body = int(round((t1 - t0) / fs))
    states = classify(a, b, sr=sr, frame_ms=frame_ms, gap_offset_db=offset)
    return idx, states[skip:skip + n_body]


def detect(a_path, b_path, chunk=30.0, pad=1.0, workers=8, offset=GAP_OFFSET_DB):
    info = sf.info(str(a_path)); sr, dur = info.samplerate, info.duration
    jobs, idx, c = [], 0, 0.0
    while c < dur:
        ce = min(c + chunk, dur)
        jobs.append((idx, c, ce, sr, dur, pad, FRAME_MS, str(a_path), str(b_path), offset)); idx += 1; c = ce
    print(f"  detect: {dur/60:.1f}min @ {sr}Hz -> {len(jobs)} chunks x {chunk:.0f}s | {workers} workers")
    t = time.time(); results = [None] * len(jobs)
    with Pool(workers) as pool:
        for n, (i, codes) in enumerate(pool.imap_unordered(_worker, jobs), 1):
            results[i] = codes
            if n % 20 == 0 or n == len(jobs):
                el = time.time() - t
                print(f"    {n}/{len(jobs)} chunks  {el/60:.1f}min  ~{el/n*(len(jobs)-n)/60:.1f}min left",
                      flush=True)
    return np.concatenate(results), sr


# ======================== 2. SMOOTH (morphological de-jitter) ========================

def _runs(mask, val):
    m = (mask == val).view(np.int8)
    idx = np.flatnonzero(np.diff(np.concatenate([[0], m, [0]])))
    return list(zip(idx[0::2], idx[1::2]))


def _smooth_mask(active, partner, min_gap_f, min_on_f):
    m = active.copy()
    for s, e in _runs(m, False):                        # close pure-pause gaps (never partner turns)
        if s == 0 or e == len(m):
            continue
        if (e - s) < min_gap_f and not partner[s:e].any():
            m[s:e] = True
    for s, e in _runs(m, True):                         # open: drop sub-threshold jitter slivers
        if (e - s) < min_on_f:
            m[s:e] = False
    return m


def smooth(state, frame_ms, min_gap_ms, min_on_ms):
    gap = int(round(min_gap_ms / frame_ms)); on = int(round(min_on_ms / frame_ms))
    a_on = np.isin(state, [A, BOTH]); b_on = np.isin(state, [B, BOTH])
    a_s = _smooth_mask(a_on, b_on, gap, on); b_s = _smooth_mask(b_on, a_on, gap, on)
    return np.where(a_s & b_s, BOTH, np.where(a_s, A, np.where(b_s, B, 0))).astype(np.uint8)


# ======================== 3. GATE (dominance section-fill) ========================

def _band(x, sr):
    return sosfiltfilt(butter(4, BAND, btype="band", fs=sr, output="sos"), x)


def _env_db(xb, sr):
    spf = int(round(sr * FRAME_MS / 1000)); n = len(xb) // spf
    e = 10 * np.log10(np.mean(xb[:n * spf].reshape(n, spf).astype(np.float64) ** 2, axis=1) + 1e-12)
    k = max(1, int(round(ENV_SMOOTH_MS / FRAME_MS)))
    return np.convolve(e, np.ones(k) / k, mode="same")


def balance_point(a_env, b_env, state=None, min_solo_f=3000):
    """The level difference (A mic minus B mic, dB) at which neither speaker is louder.

    That difference sits in two clusters, one when only A talks and one when only B talks; the
    balance point is halfway between their medians. Medians of each cluster, not an average over
    the tape, so it does not move with how much each person talks (thinning either speaker's
    frames 5x moved it under 1 dB on a real episode).

    With a detector state track the clusters are its solo frames. Without one (before detection,
    which itself needs the number) the frames where either mic is active are split in two by
    1-D 2-means. On a real episode the two agreed within 1 dB, on the raw and on a levelled pair."""
    g = a_env - b_env
    if state is not None:
        a_solo, b_solo = g[state == A], g[state == B]
        if len(a_solo) >= min_solo_f and len(b_solo) >= min_solo_f:
            return float((np.median(a_solo) + np.median(b_solo)) / 2)
    act = (a_env > np.percentile(a_env, 95) - SECTION_DROP_DB) | (b_env > np.percentile(b_env, 95) - SECTION_DROP_DB)
    g = g[act]
    lo, hi = np.percentile(g, [10, 90])
    for _ in range(50):
        cut = (lo + hi) / 2
        lo2, hi2 = np.median(g[g < cut]), np.median(g[g >= cut])
        done = abs(lo2 - lo) + abs(hi2 - hi) < 0.01
        lo, hi = lo2, hi2
        if done:
            break
    return float((lo + hi) / 2)


def _pair_env(a, b, sr):
    a_env = _env_db(_band(a, sr), sr); b_env = _env_db(_band(b, sr), sr)
    m = min(len(a_env), len(b_env))
    return a_env[:m], b_env[:m]


def section_fill(own_env, own_dom, attrib, drop_db, dom_margin, gap_f, turn_f, weight, min_f, dom_keep,
                 rel_db=0.0, rel_hold_f=0, rel_cap_f=0, rel_dom=0.0):
    """Chunk own-mic energy into utterance-sized SECTIONS (own-dominant AND above floor), keep each
    whole section by a detector weight-vote OR clear own-dominance.

    rel_db>0 adds a TAIL RELEASE (on by default; 0 turns it off). The section floor is relative -- drop_db under the
    speaker's own p95 -- but a trail-off falls 25-40 dB under peak, so the end of a sentence is
    structurally below it and gets punched out mid-utterance. The
    release holds a section open through its decay, but only where own_dom > rel_dom, i.e. we are
    outright louder than the partner: in back-to-back talking own_dom sits near zero so it never
    fires and the tight edge is preserved, and it extends only where the partner is provably not
    speaking. Measured: relaxing that to the section's own -dom_margin costs ~3x the crosstalk leak
    for the same tail recovery. rel_hold_f matters because tails are not monotonic (one measured
    tail dips to -61 dB then returns to -36) -- closing on the first frame under the release floor
    recovers ~17% of the tail instead of all of it."""
    floor = np.percentile(own_env, 95) - drop_db
    m = (own_env > floor) & (own_dom > -dom_margin)     # above floor AND not partner-dominated (bleed)
    if rel_db > 0:                                      # BEFORE bridging: a trail-off is not a gap
        rel_floor = floor - rel_db                      # between sections, it is the decaying end of
        ok = (own_env > rel_floor) & (own_dom > rel_dom)  # one, so no bridge ever reaches it
        for s, e in _runs(m, True):
            j, quiet = e, 0
            while j < len(m) and (j - e) < rel_cap_f:
                if ok[j]:
                    quiet = 0
                else:
                    quiet += 1
                    if quiet > rel_hold_f:              # stayed under the release floor long enough
                        break                           # -> the utterance really has ended
                j += 1
            m[e:max(e, j - quiet)] = True               # rewind the trailing quiet run; don't keep it
    partner_dom = own_dom < -dom_margin
    for s, e in _runs(m, False):                        # bridge within-utterance pauses ONLY
        if s > 0 and e < len(m) and (e - s) <= gap_f and (
                (e - s) < turn_f or partner_dom[s:e].mean() < 0.5):
            m[s:e] = True                               # short dip OR true pause -> bridge; a >=turn_f
        # partner-dominant gap is the partner's real turn -> leave muted (no bleed bridged across)
    keep = np.zeros(len(own_env), bool)
    for s, e in _runs(m, True):
        if (e - s) < min_f:
            continue
        if attrib[s:e].mean() >= weight or np.median(own_dom[s:e]) >= dom_keep:
            keep[s:e] = True
    return keep


def pad_edges(keep, own_dom, partner_only, pre_f, post_f, dom_margin):
    """Extend every kept section pre_f frames back and post_f frames forward, stopping at the first
    frame where the partner is speaking alone (detector) or dominant (own_dom < -dom_margin).

    A word's soft onset and its final consonant are below the section floor (measured on one episode: 44
    of 45 clipped edges, 5-23 dB under it), so the section opens late and closes early. They are too
    quiet for a level test, so this does not look for them: it keeps the audio next to a section
    wherever the partner is not there to bleed. The guard is what keeps a tight edge in back-to-back
    talking; unguarded, the same pad kept 120 s of partner-only audio on one episode, guarded it kept none."""
    if pre_f <= 0 and post_f <= 0:
        return keep
    bad = partner_only | (own_dom < -dom_margin)
    out = keep.copy()
    for s, e in _runs(keep, True):
        j = s
        while j > 0 and (s - j) < pre_f and not bad[j - 1]:
            j -= 1
        out[j:s] = True
        j = e
        while j < len(keep) and (j - e) < post_f and not bad[j]:
            j += 1
        out[e:j] = True
    return out


def render(raw, keep, sr):
    spf = int(round(sr * FRAME_MS / 1000)); n = min(len(keep), len(raw) // spf)
    g = np.repeat(keep[:n].astype(np.float32), spf)
    raw = raw[:len(g)].astype(np.float32).copy()
    f = int(round(sr * FADE_MS / 1000))
    if f > 1:
        dif = np.diff(g.astype(np.int8))
        for s in np.where(dif > 0)[0] + 1:
            g[s:min(len(g), s + f)] = np.linspace(0, 1, min(f, len(g) - s), endpoint=False)
        for s in np.where(dif < 0)[0] + 1:
            a = max(0, s - f); g[a:s] = np.linspace(1, 0, s - a)
    return raw * g


def _read_full(path):
    x, _ = sf.read(str(path), dtype="float32", always_2d=False)
    return x.mean(1) if x.ndim > 1 else x


def gate(state, render_a, render_b, sr, args):
    a_env, b_env = _pair_env(render_a, render_b, sr)
    m = min(len(a_env), len(state)); a_env, b_env, st = a_env[:m], b_env[:m], state[:m]
    offset = GAP_OFFSET_DB
    if args.balance == "auto":
        offset = balance_point(a_env, b_env, st)
        print(f"  balance (render pair): {offset:+.1f} dB measured  (fixed value would be {GAP_OFFSET_DB:+.1f})")
    lean = args.keep_lean_db if args.balance == "auto" else 0.0
    a_dom = (a_env - b_env) - offset + lean             # each track is gated on its own, so the lean can
    b_dom = -(a_env - b_env) + offset + lean            # favour keeping both: the cost is bleed, not words
    gap_f = int(round(args.section_gap_ms / FRAME_MS)); min_f = int(round(args.min_section_ms / FRAME_MS))
    turn_f = int(round(args.partner_turn_ms / FRAME_MS))
    rel_hold_f = int(round(args.release_hold_ms / FRAME_MS))
    rel_cap_f = int(round(args.release_max_ms / FRAME_MS))
    pre_f = int(round(args.pad_pre_ms / FRAME_MS)); post_f = int(round(args.pad_post_ms / FRAME_MS))
    out = {}
    for label, own_c, partner_c, own_env, own_dom, raw in (
            (args.a_label, [A, BOTH], B, a_env, a_dom, render_a),
            (args.b_label, [B, BOTH], A, b_env, b_dom, render_b)):
        keep = section_fill(own_env, own_dom, np.isin(st, own_c),
                            args.section_drop_db, args.dom_margin_db, gap_f, turn_f,
                            args.weight, min_f, args.dom_keep_db,
                            args.release_drop_db, rel_hold_f, rel_cap_f, args.release_dom_db)
        keep = pad_edges(keep, own_dom, st == partner_c, pre_f, post_f, args.dom_margin_db)
        out[label] = (render(raw, keep, sr), keep.mean())
    return out


def main():
    ap = argparse.ArgumentParser(
        prog="crosstalk-gate",
        description="Crosstalk gate for two mics in one room: mute each mic where the other speaker talks.")
    ap.add_argument("--a", required=True, type=Path, help="mic A, the detect input (raw)")
    ap.add_argument("--b", required=True, type=Path, help="mic B, the detect input (raw)")
    ap.add_argument("--a-label", default="a", help="speaker A's name, used in <label>_cleaned.wav and the log (default: a)")
    ap.add_argument("--b-label", default="b", help="speaker B's name (default: b)")
    ap.add_argument("--a-render", type=Path, help="track to mute and write for A, e.g. a levelled copy (default: --a)")
    ap.add_argument("--b-render", type=Path, help="track to mute and write for B (default: --b)")
    ap.add_argument("--out-dir", type=Path, help="write <a-label>_cleaned.wav and <b-label>_cleaned.wav here")
    ap.add_argument("--a-out", type=Path, help="output path for A (instead of --out-dir)")
    ap.add_argument("--b-out", type=Path, help="output path for B (instead of --out-dir)")
    ap.add_argument("--workers", type=int, default=min(8, os.cpu_count() or 1))
    ap.add_argument("--section-drop-db", type=float, default=SECTION_DROP_DB)
    ap.add_argument("--dom-margin-db", type=float, default=DOM_MARGIN_DB)
    ap.add_argument("--dom-keep-db", type=float, default=DOM_KEEP_DB)
    ap.add_argument("--section-gap-ms", type=float, default=SECTION_GAP_MS)
    ap.add_argument("--partner-turn-ms", type=float, default=PARTNER_TURN_MS)
    ap.add_argument("--min-section-ms", type=float, default=MIN_SECTION_MS)
    ap.add_argument("--weight", type=float, default=WEIGHT_THRESH)
    ap.add_argument("--release-drop-db", type=float, default=RELEASE_DROP_DB,
                    help="tail release depth below the section floor; 0 = off")
    ap.add_argument("--release-hold-ms", type=float, default=RELEASE_HOLD_MS)
    ap.add_argument("--release-max-ms", type=float, default=RELEASE_MAX_MS)
    ap.add_argument("--release-dom-db", type=float, default=RELEASE_DOM_DB)
    ap.add_argument("--pad-pre-ms", type=float, default=PAD_PRE_MS,
                    help="keep this much before each kept section unless the partner is speaking; 0 = off")
    ap.add_argument("--pad-post-ms", type=float, default=PAD_POST_MS,
                    help="keep this much after each kept section unless the partner is speaking; 0 = off")
    ap.add_argument("--balance", choices=("fixed", "auto"), default="auto",
                    help="mic balance point: auto (default) = measured per run, separately for the "
                         f"detect pair and the render pair; fixed = {GAP_OFFSET_DB:g} dB")
    ap.add_argument("--keep-lean-db", type=float, default=KEEP_LEAN_DB,
                    help="with --balance auto: dB of dominance given to each speaker on their own track")
    ap.add_argument("--save-states", type=Path, help="save the smoothed uint8 state track (.npy)")
    ap.add_argument("--load-states", type=Path,
                    help="skip detection and gate from a --save-states track (for comparing gate settings)")
    args = ap.parse_args()

    if args.a_label == args.b_label:
        sys.exit("--a-label and --b-label must differ")
    if args.a_out and args.b_out:
        a_out, b_out = args.a_out, args.b_out
    elif args.out_dir and not (args.a_out or args.b_out):
        a_out = args.out_dir / f"{args.a_label}_cleaned.wav"; b_out = args.out_dir / f"{args.b_label}_cleaned.wav"
    else:
        sys.exit("Need --out-dir, or both --a-out and --b-out")
    a_src, b_src = args.a_render or args.a, args.b_render or args.b
    rates = {str(p): sf.info(str(p)).samplerate for p in (args.a, args.b, a_src, b_src)}
    if len(set(rates.values())) > 1:
        sys.exit(f"The tracks must share one sample rate: {rates}")
    sr = rates[str(args.a)]
    for p in (a_out, b_out):
        p.parent.mkdir(parents=True, exist_ok=True)

    render_a = _read_full(a_src)
    render_b = _read_full(b_src)

    print(f"crosstalk-gate: detect[{args.a.name},{args.b.name}] render[{a_src.name},{b_src.name}]")
    t = time.time()
    if args.load_states:
        state = np.load(args.load_states)
    else:
        det_offset, det_env = GAP_OFFSET_DB, None
        if args.balance == "auto":
            same = not args.a_render and not args.b_render
            da, db = (render_a, render_b) if same else (_read_full(args.a), _read_full(args.b))
            det_env = _pair_env(da, db, sr)
            del da, db
            det_offset = balance_point(*det_env)
            print(f"  balance (detect pair): {det_offset:+.1f} dB estimated  (fixed value would be {GAP_OFFSET_DB:+.1f})")
        state, _ = detect(args.a, args.b, workers=args.workers, offset=det_offset)
        state = smooth(state, FRAME_MS, SMOOTH_MIN_GAP_MS, SMOOTH_MIN_ON_MS)
        if det_env is not None:                         # the estimate was made without labels; check it
            m = min(len(det_env[0]), len(state))        # against the detector's own solo frames
            chk = balance_point(det_env[0][:m], det_env[1][:m], state[:m])
            print(f"  balance (detect pair): {chk:+.1f} dB re-measured from the detector's solo frames")
            if abs(chk - det_offset) > 3.0:
                print(f"  WARNING: estimate and re-measure differ by {abs(chk - det_offset):.1f} dB; "
                      f"the detector ran on a doubtful balance point")
        if args.save_states:
            np.save(args.save_states, state)
    outs = gate(state, render_a, render_b, sr, args)
    for flag, label, path in (("a", args.a_label, a_out), ("b", args.b_label, b_out)):
        cleaned, kept = outs[label]
        over = int(np.count_nonzero(np.abs(cleaned) >= 1.0))
        if over:
            print(f"  WARNING {label}: {over} samples at or over 0 dBFS will hard-clip in the 16-bit output "
                  f"({over / max(len(cleaned), 1) * 100:.4f}%). The render track is probably a "
                  f"normalize_pair float (detector input only): pass the original mic as --{flag}-render.")
        sf.write(str(path), cleaned, sr, subtype="PCM_16")
        print(f"  {label}: {kept*100:.1f}% kept -> {path}")
    print(f"done in {(time.time()-t)/60:.1f}min")


if __name__ == "__main__":
    main()
