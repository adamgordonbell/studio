"""eval_bounds.py — score word-boundary tools against the hand-labeled GOLDEN.

For every golden/<clip>.json in the eval set (the truth you dragged in the
labeler), compare each tool's predicted per-word start/end to the golden edges.
The eval set is a directory of your own clips: --dir or $SNAP_EVAL_DIR (python/README.md).

  python/.venv/bin/python python/eval_bounds.py [--dir DIR] [--clip X | --anchors] [--json out.json]

Metric (matches the thing we actually care about, not mean ms):
  Matching is RUN-AWARE: each golden unit's prediction is the ENVELOPE of the tool's
  words inside it, so a merged 'No no' run is scored on its outer edges, not the
  arbitrary internal split. Boundaries are then split:
    EDGE     — run-outer, silence-bounded (gap > RUN_GAP). THE METRIC — what matters.
    INTERNAL — abutting the neighbour. Fuzzy, low-stakes; reported for contrast only.
  Per group:
    bias       — mean signed offset per side. CALIBRATABLE → ignore for quality.
    cal_MAD    — robust scatter AFTER removing the bias = the random error that limits us.
    gross>100  — de-biased boundary off >100ms = randomly placed (not just shifted).
    severe>200 — ... way off.  miss — golden units the tool put nothing inside (Whisper drops).
The anchor clips (ANCHORS) are simple cases any method must nail; hill-climb on
--anchors, validate on the full set.

Tools scored:
  transcript  — raw Descript alignment marks (t/e); the input we refine. index-aligned.
  production  — computeWordBounds contentStart/contentEnd (shipped). via the TS dump in
                golden/.snap-dump.json — run scripts/snap-eval-dump.ts first. index-aligned.
  mms / en    — MMS_FA / WAV2VEC2_ASR_BASE_960H forced alignment on the Descript strings.
  en+vad      — en, clamped to VAD speech frames inside each span.
  groq        — Whisper large-v3 word timestamps (Whisper's OWN times — coarse). text-matched.
  wx          — WhisperX-lite: Whisper's strings, timed by wav2vec2 alignment. text-matched.

groq/wx use Whisper's word list (≠ golden), so they're matched to golden by text +
nearest time; golden words with no match count as 'miss'. Skipped golden words
(status='skip', null edges) are excluded; a clip with no ok-words contributes nothing.
"""
import argparse, json, os, sys, glob, re
import numpy as np, torch
from scipy.signal import resample_poly

HERE = os.path.dirname(os.path.abspath(__file__))
FIX = GOLD = None                                   # the eval set — set in run() (--dir / $SNAP_EVAL_DIR)
SR16 = 16000

sys.path.insert(0, HERE)
import snap_eval
from label import vad_probs, frame_rms, frame_flatness, classify_frames, load_mono, HZ, SIL, SPEECH, NONSP
from tile import tile_full, tile_words, refine_edges, mark_noise
from align import setup_aligner, align, vad_clamp
from groq_transcribe import transcribe as groq_transcribe
GROQ_MODEL = "whisper-large-v3"     # large-v3 > turbo (turbo drops disfluent words)


def _norm(s):
    return re.sub(r"[^a-z0-9']", "", s.lower())


def match_groq(groq_words, gold):
    """Groq's word list differs from golden (drops/adds/renames). Align by text +
    nearest start time, greedily. Returns a per-golden-index list of (w,start,end)
    or None where Groq produced no matching word (a MISS — counted against it)."""
    used, out = set(), []
    for g in gold:
        if g is None:
            out.append(None); continue
        gw = _norm(g[0])
        cands = [(i, w) for i, w in enumerate(groq_words) if i not in used and _norm(w["word"]) == gw]
        if not cands:
            out.append(None)
        else:
            i, w = min(cands, key=lambda iw: abs(iw[1]["start"] - g[1]))
            used.add(i); out.append((w["word"], float(w["start"]), float(w["end"])))
    return out


def gold_edges(clip_stem):
    """ok-word golden edges: list of (w, start, end), null/skip excluded → None slot."""
    g = json.load(open(os.path.join(GOLD, clip_stem + ".json")))
    out = []
    for w in g["words"]:
        if w.get("status") == "skip" or w.get("start") is None or w.get("end") is None:
            out.append(None)
        else:
            out.append((w["w"], float(w["start"]), float(w["end"])))
    return out


def transcript_edges(clip_stem):
    fx = json.load(open(os.path.join(FIX, clip_stem + ".json")))
    return [(w["w"], float(w["t"]), float(w["e"])) for w in fx["words"]]


def errors(pred, gold):
    """abs start/end errors (ms) over index-matched ok words; returns (starts, ends)."""
    se, ee = [], []
    for p, g in zip(pred, gold):
        if g is None or p is None:
            continue
        se.append(abs(p[1] - g[1]) * 1000)
        ee.append(abs(p[2] - g[2]) * 1000)
    return se, ee


# the simple-but-blown cases — any decent method MUST nail these. We hill-climb
# against them (and validate on the full set so we don't overfit 3 clips).
ANCHORS = ["don-uh-free", "don-oh-okay-subsume", "don-clean-6"]
TOOLS = ["transcript", "production", "mms", "en", "en+vad", "groq", "wx", "parakeet", "scribe", "elfa", "elfa05", "elfa05r", "elfa025", "vadisl", "vadrms", "vadwalk", "vadsnap", "tile", "tilescribe", "tilegroq"]
# A gross miss = a boundary that, AFTER removing the tool's constant offset (which
# we could just calibrate away), is still off by a lot — i.e. randomly placed, not
# systematically shifted. Bias-invariant and word-length-invariant on purpose.
GROSS_MS = 100       # de-biased edge error beyond this = "off the word"
SEVERE_MS = 200      # ... way off ("the audio isn't even there")
RUN_GAP = 0.08       # a golden gap wider than this = a real pause → a run EDGE boundary;
                     # narrower = words abut → an INTERNAL boundary (don't-care, fuzzy)


def iou(ps, pe, gs, ge):
    inter = max(0.0, min(pe, ge) - max(ps, gs))
    union = (pe - ps) + (ge - gs) - inter
    return inter / union if union > 0 else 0.0


def edge_flags(units):
    """for each golden ok-unit, is its START / END a real run edge (silence-bounded)
    vs internal to a run (abutting the neighbour)? Internal boundaries are fuzzy and
    low-stakes — the metric down-weights them. Returns list of (start_edge, end_edge)."""
    out = []
    for i, (_, s, e) in enumerate(units):
        start_edge = i == 0 or (s - units[i - 1][2]) > RUN_GAP
        end_edge = i == len(units) - 1 or (units[i + 1][1] - e) > RUN_GAP
        out.append((start_edge, end_edge))
    return out


def vad_islands(vad, hz=HZ, thr=0.5, close=0.03, mindur=0.05):
    """contiguous speech runs from the silero VAD curve (100Hz), small gaps closed,
    tiny blips dropped. These are the 'where there's actually speech' constraint."""
    sp = vad >= thr
    isl, i, n = [], 0, len(sp)
    while i < n:
        if sp[i]:
            j = i
            while j < n and sp[j]:
                j += 1
            isl.append([i / hz, j / hz]); i = j
        else:
            i += 1
    merged = []
    for s, e in isl:
        if merged and s - merged[-1][1] <= close:
            merged[-1][1] = e
        else:
            merged.append([s, e])
    return [(s, e) for s, e in merged if e - s >= mindur]


def rms_refine(rms, hz, t, side, window=0.035, frac=0.2):
    """walk a coarse edge `t` to the precise RMS onset/offset nearby. Scale-free:
    in a ±window, threshold at frac of the way from the local silence floor to the
    local speech peak; START=first crossing up, END=last frame above. The VAD island
    edge is the robust ballpark; this shaves the ~30ms silero quantization off it."""
    n = len(rms)
    lo_i, hi_i = max(0, int((t - window) * hz)), min(n - 1, int((t + window) * hz))
    if hi_i <= lo_i:
        return t
    seg = np.asarray(rms[lo_i:hi_i + 1], float)
    floor, peak = float(seg.min()), float(seg.max())
    if peak <= floor:
        return t
    above = seg >= floor + frac * (peak - floor)
    idx = np.where(above)[0]
    if not len(idx):
        return t
    return (lo_i + (idx[0] if side == "start" else idx[-1] + 1)) / hz


def energy_walk(rms, hz, seed, side, floor, peak, bound, max_reach=0.3):
    """your prod-snap's bounded walk, VAD-seeded. From `seed`, walk OUTWARD while
    energy stays above a low release threshold (floor+10%): forward through the
    consonant release on ends, backward into the lead-in on starts. Stops at the
    silence trough, the neighbour `bound` (subsume guard), or seed±max_reach."""
    n = len(rms)
    thr = floor + 0.10 * (peak - floor)
    si = int(round(seed * hz))
    if side == "end":
        lim = min(n - 1, int(round(min(bound, seed + max_reach) * hz)))
        i = max(0, min(si, lim))
        while i < lim and rms[i] >= thr:
            i += 1
        return i / hz
    lim = max(0, int(round(max(bound, seed - max_reach) * hz)))
    i = min(n - 1, max(si, lim))
    while i > lim and rms[i - 1] >= thr:
        i -= 1
    return i / hz


def vad_walk(words, islands, rms, hz=HZ, window=0.15, run_gap=RUN_GAP):
    """VAD island seed → bounded energy walk on each run's outer edges (release-aware
    EDIT points: ends extend through the release to the trough, starts back to the
    lead-in), neighbour-bounded by the adjacent run so it never subsumes a word."""
    if not words or not islands:
        return list(words)
    out = [list(w) for w in words]
    starts = [s for s, _ in islands]; ends = [e for _, e in islands]
    runs, cur = [], [0]
    for i in range(1, len(out)):
        (runs.append(cur), cur := [i]) if out[i][1] - out[i - 1][2] > run_gap else cur.append(i)
    runs.append(cur)
    floor = float(np.percentile(rms, 10))
    for k, run in enumerate(runs):
        i0, i1 = run[0], run[-1]
        seg = rms[max(0, int(out[i0][1] * hz)):int(out[i1][2] * hz) + 1]
        peak = float(np.max(seg)) if len(seg) else floor + 1e-6
        # snap to island edge, then walk — bounded by the neighbouring run (or clip)
        cs = [x for x in starts if abs(x - out[i0][1]) <= window]
        seed_s = min(cs, key=lambda x: abs(x - out[i0][1])) if cs else out[i0][1]
        prev_bound = out[runs[k - 1][-1]][2] if k > 0 else 0.0
        out[i0][1] = energy_walk(rms, hz, seed_s, "start", floor, peak, prev_bound)
        ce = [x for x in ends if abs(x - out[i1][2]) <= window]
        seed_e = min(ce, key=lambda x: abs(x - out[i1][2])) if ce else out[i1][2]
        next_bound = out[runs[k + 1][0]][1] if k + 1 < len(runs) else len(rms) / hz
        out[i1][2] = energy_walk(rms, hz, seed_e, "end", floor, peak, next_bound)
    return [(w[0], w[1], w[2]) for w in out]


def energy_edge(rms, hz, seed, side, thr, lo_b, hi_b, reach=0.16):
    """find the TRUE energy edge near `seed`, BOTH directions: within a window
    (bounded by the neighbour run via lo_b/hi_b), the onset = first frame >= thr,
    the offset = last frame >= thr. Pulls a stranded-in-silence edge back to where
    the level actually hits the floor, or pushes a too-tight one out. None of vadwalk's
    one-way limitation. (This is your prod voicedSpan, VAD-seeded + neighbour-bounded.)"""
    n = len(rms)
    lo = max(0, int(round(max(lo_b, seed - reach) * hz)))
    hi = min(n - 1, int(round(min(hi_b, seed + reach) * hz)))
    if hi <= lo:
        return seed
    above = [i for i in range(lo, hi + 1) if rms[i] >= thr]
    if not above:
        return seed
    return above[0] / hz if side == "start" else (above[-1] + 1) / hz


def vad_snap(words, islands, rms, hz=HZ, run_gap=RUN_GAP, frac=0.18):
    """vadisl edges, but CORRECTIVE: keep VAD's tight edge where it already sits on
    speech, and only energy-snap an edge that's stranded in silence (the floating
    'It's' end / late 'uh' start) back to where the level actually crosses. Best of
    both: vadisl's tight typical + the bidirectional pull only where it's needed."""
    base = vad_island_snap(words, islands)
    if not base or not islands:
        return base
    out = [list(w) for w in base]
    n = len(rms)
    SUS = 0.04                                          # sustained-silence window (your prod's SUSTAIN)

    def speech_side(t, side, thr):
        """is there speech in the SUS window on the word's side of t? (start: just
        after; end: just before). If not, the edge is stranded in silence."""
        a, b = (t, t + SUS) if side == "start" else (t - SUS, t)
        seg = rms[max(0, int(a * hz)):int(b * hz) + 1]
        return len(seg) > 0 and float(np.max(seg)) >= thr

    runs, cur = [], [0]
    for i in range(1, len(out)):
        (runs.append(cur), cur := [i]) if out[i][1] - out[i - 1][2] > run_gap else cur.append(i)
    runs.append(cur)
    floor = float(np.percentile(rms, 10))
    for k, run in enumerate(runs):
        i0, i1 = run[0], run[-1]
        seg = rms[max(0, int(out[i0][1] * hz)):int(out[i1][2] * hz) + 1]
        peak = float(np.max(seg)) if len(seg) else floor + 1e-6
        thr = floor + frac * (peak - floor)
        prev_b = out[runs[k - 1][-1]][2] if k > 0 else 0.0
        next_b = out[runs[k + 1][0]][1] if k + 1 < len(runs) else n / hz
        if not speech_side(out[i0][1], "start", thr):   # start stranded in silence → pull to onset
            out[i0][1] = energy_edge(rms, hz, out[i0][1], "start", thr, prev_b, out[i1][2])
        if not speech_side(out[i1][2], "end", thr):     # end stranded in silence → pull back to offset
            out[i1][2] = energy_edge(rms, hz, out[i1][2], "end", thr, out[i0][1], next_b)
    return [(w[0], w[1], w[2]) for w in out]




def vad_island_snap(words, islands, window=0.15, run_gap=RUN_GAP, rms=None, hz=HZ):
    """snap each RUN's outer edges to the nearest VAD island boundary (within window),
    optionally RMS-refining that edge to the precise energy crossing. Internal/abutting
    boundaries are left alone — VAD+RMS govern only the run edges, which is what matters."""
    if not words or not islands:
        return list(words)
    out = [list(w) for w in words]
    starts = [s for s, _ in islands]; ends = [e for _, e in islands]
    runs, cur = [], [0]
    for i in range(1, len(out)):
        (runs.append(cur), cur := [i]) if out[i][1] - out[i - 1][2] > run_gap else cur.append(i)
    runs.append(cur)
    for run in runs:
        i0, i1 = run[0], run[-1]
        cs = [x for x in starts if abs(x - out[i0][1]) <= window]
        if cs:
            out[i0][1] = min(cs, key=lambda x: abs(x - out[i0][1]))
            if rms is not None:
                out[i0][1] = rms_refine(rms, hz, out[i0][1], "start")
        ce = [x for x in ends if abs(x - out[i1][2]) <= window]
        if ce:
            out[i1][2] = min(ce, key=lambda x: abs(x - out[i1][2]))
            if rms is not None:
                out[i1][2] = rms_refine(rms, hz, out[i1][2], "end")
    return [(w[0], w[1], w[2]) for w in out]


def envelope(units, words):
    """run-aware match: each golden unit's prediction is the ENVELOPE of all tool
    words sitting inside it (so a merged 'No no' run matches the tool's No+no
    together, scoring the run edges, not the arbitrary internal split). Centre-in-
    span, else max-overlap; None if the tool put nothing there (a miss)."""
    out = []
    for (_, gs, ge) in units:
        inside = [(s, e) for (w, s, e) in words if gs <= (s + e) / 2 <= ge]
        if not inside:
            inside = [(s, e) for (w, s, e) in words if min(e, ge) - max(s, gs) > 0]
        out.append((min(s for s, e in inside), max(e for s, e in inside)) if inside else None)
    return out


def mad(a):
    """median absolute deviation about the median — robust scatter."""
    a = np.asarray(a, float)
    return float(np.median(np.abs(a - np.median(a)))) if len(a) else 0.0


def predict_all(stem, snap_dump, mms, en):
    """every tool's per-word (w, start, end) for one clip; models only if there's truth."""
    gold = gold_edges(stem)
    n_ok = sum(1 for g in gold if g is not None)
    tr = transcript_edges(stem)
    words = [w[0] for w in tr]
    preds = {"transcript": tr}
    if stem in snap_dump:
        preds["production"] = [(d["w"], d["contentStart"], d["contentEnd"]) for d in snap_dump[stem]]
    if n_ok:
        x, sr = load_mono(os.path.join(FIX, stem + ".wav"))
        x16 = resample_poly(x, SR16, sr).astype("float32")
        t16 = torch.from_numpy(x16).unsqueeze(0)
        for name, setup in (("mms", mms), ("en", en)):
            a = align(*setup, t16, words)
            preds[name] = [(r["w"], r["t"], r["e"]) for r in a]
            if name == "en":
                rms = frame_rms(x, sr)
                vad, _, _ = vad_probs(x, sr, len(rms))
                c = vad_clamp(a, vad)
                preds["en+vad"] = [(r["w"], r["ct"], r["ce"]) for r in c]
                # vadisl = transcript marks with each RUN's outer edges snapped to the
                # nearest silero speech-island boundary (VAD governs the edges only)
                islands = vad_islands(vad)
                preds["vadisl"] = vad_island_snap(tr, islands)
                preds["vadrms"] = vad_island_snap(tr, islands, rms=rms)   # + tight RMS edge refine (rejected)
                preds["vadwalk"] = vad_walk(tr, islands, rms)             # + bounded release-aware walk
                preds["vadsnap"] = vad_snap(tr, islands, rms)             # + bidirectional energy-edge snap
                flat = frame_flatness(x, sr)
                tiles = mark_noise(refine_edges(tile_full(tr, rms, vad, flat), x, sr), rms, vad, flat)  # full cover + min-RMS edge refine + noise islands
                preds["tile"] = [(t["w"], t["start"], t["end"]) for t in tiles if t["kind"] == "word"]
                # edge-freedom: each silence gap's REPRESENTATIVE level (median dB above the
                # track's own noise floor). A real pause sits ~at floor (free edge); a loose
                # "silence" label over a run-together gap reads loud (blocked) — the RMS audits
                # the label. min/trough is fooled by a single dip; median is robust.
                floor = max(float(np.percentile(rms, 20)) * 1.5, 1e-4)
                for t in tiles:
                    if t["kind"] == "silence":
                        seg = rms[int(t["start"] * HZ):int(t["end"] * HZ)]
                        if len(seg):
                            t["level"] = round(20.0 * np.log10(max(float(np.median(seg)), 1e-6) / floor), 1)
                preds["_floor"] = floor
                preds["_tiles"] = tiles                                   # for the review UI (incl. silence)
        try:                                          # groq large-v3 word timestamps (cached)
            gw = groq_transcribe(os.path.join(FIX, stem + ".wav"), model=GROQ_MODEL)
            preds["groq"] = [(w["word"], float(w["start"]), float(w["end"])) for w in gw]
            # wx = WhisperX-lite: Whisper's CORRECTED strings, but timed by wav2vec2
            # forced alignment (not Whisper's coarse times). Tests "fix the transcript,
            # then time it precisely" — does the right word count kill the stutter miss?
            wx_words = [w["word"] for w in gw]
            if wx_words:
                a = align(*en, t16, wx_words)
                preds["wx"] = [(r["w"], r["t"], r["e"]) for r in a]
        except Exception as e:
            print(f"    (groq/wx skipped on {stem}: {e})")
        # parakeet = Parakeet TDT v3 word timestamps (its OWN words + times, text-matched
        # like groq). Produced OFFLINE by parakeet_probe.py --dump from a separate venv
        # (parakeet-mlx conflicts with this venv's pins) into golden/.parakeet-dump.json.
        pk_path = os.path.join(GOLD, ".parakeet-dump.json")
        if os.path.isfile(pk_path):
            pk = json.load(open(pk_path))
            if stem in pk:
                preds["parakeet"] = [(w["w"], float(w["start"]), float(w["end"])) for w in pk[stem]]
        # scribe = ElevenLabs Scribe v2 verbatim STT (its OWN words + times); elfa =
        # ElevenLabs Forced Alignment of OUR transcript words. Both produced offline
        # by elevenlabs_fetch.py into golden/.{scribe,elfa}-dump.json.
        # tilescribe = the WHOLESALE-API test: tile.py run on Scribe's words instead of
        # Descript's marks (would the tiler survive swapping its word source to the API?)
        for name in ("scribe", "elfa", "elfa05", "elfa05r", "elfa025", "tilescribe", "tilegroq"):
            dp = os.path.join(GOLD, f".{name}-dump.json")
            if os.path.isfile(dp):
                d = json.load(open(dp))
                if stem in d:
                    preds[name] = [(w["w"], float(w["start"]), float(w["end"])) for w in d[stem]]
    return gold, preds, n_ok


def run():
    ap = argparse.ArgumentParser()
    ap.add_argument("--clip", help="score a single clip stem (default: all golden)")
    ap.add_argument("--anchors", action="store_true", help="score only the diagnostic anchor clips")
    ap.add_argument("--json", help="write the per-tool/per-clip report here")
    ap.add_argument("--points", help="write per-clip golden + best-tool POINTS here (for the review UI) and exit")
    snap_eval.add_dir_arg(ap)
    args = ap.parse_args()
    global FIX, GOLD
    FIX, GOLD = snap_eval.resolve(args.dir)

    if args.anchors:
        stems = [s for s in ANCHORS if os.path.isfile(os.path.join(GOLD, s + ".json"))]
    elif args.clip:
        stems = [args.clip]
    else:
        stems = sorted(os.path.basename(p)[:-5] for p in glob.glob(os.path.join(GOLD, "*.json"))
                       if not os.path.basename(p).startswith("."))
    dump_path = os.path.join(GOLD, ".snap-dump.json")
    snap_dump = json.load(open(dump_path)) if os.path.isfile(dump_path) else {}
    if not snap_dump:
        print("! no golden/.snap-dump.json — run `npx tsx scripts/snap-eval-dump.ts` for the production column")

    print("loading aligners (mms, en) …")
    mms = setup_aligner("mms")
    en = setup_aligner("en")

    if args.points:                                    # dump points for the visual review UI, then exit
        SHOW = ["tile", "vadisl", "production"]
        BEST = "tile"
        clips, allerr = {}, {"start": [], "end": []}
        for stem in stems:
            if not os.path.isfile(os.path.join(FIX, stem + ".wav")):
                continue
            gold = gold_edges(stem)
            gold_raw = json.load(open(os.path.join(GOLD, stem + ".json")))["words"]
            _, preds, _ = predict_all(stem, snap_dump, mms, en)
            units = [g for g in gold if g is not None]
            flags = edge_flags(units)
            env = envelope(units, preds[BEST]) if BEST in preds else [None] * len(units)
            ce = []                                    # this clip's BEST edge errors (signed ms)
            for (uw, gs, ge), pred, (se_e, ee_e) in zip(units, env, flags):
                if pred is None:
                    continue
                if se_e:
                    ce.append(("start", (pred[0] - gs) * 1000))
                if ee_e:
                    ce.append(("end", (pred[1] - ge) * 1000))
            clips[stem] = {"golden": [{"w": w["w"], "start": w.get("start"), "end": w.get("end"),
                                       "skip": w.get("status") == "skip"} for w in gold_raw],
                           "tools": {t: [{"w": a, "start": s, "end": e} for (a, s, e) in preds[t]]
                                     for t in SHOW if t in preds},
                           "tiles": preds.get("_tiles", []),   # full word|silence|noise cover for the UI
                           "floor": preds.get("_floor"),       # track noise floor (edge-freedom reference)
                           "_edges": ce}
            for side, e in ce:
                allerr[side].append(e)
            print(f"  points: {stem}")
        # rank worst-first by BEST's de-biased edge grossness
        bias = {s: (float(np.mean(allerr[s])) if allerr[s] else 0.0) for s in ("start", "end")}
        for stem, d in clips.items():
            cal = [abs(e - bias[side]) for side, e in d.pop("_edges")]
            d["gross"] = sum(1 for c in cal if c > GROSS_MS)
            d["worst_ms"] = round(max(cal), 0) if cal else 0
        order = sorted(clips, key=lambda s: (-clips[s]["gross"], -clips[s]["worst_ms"]))
        json.dump({"best": BEST, "order": order, "clips": clips}, open(args.points, "w"), indent=2)
        print(f"\nwrote {args.points}  ({len(clips)} clips, best={BEST})")
        print("  worst-first: " + ", ".join(f"{s}({clips[s]['gross']}g/{int(clips[s]['worst_ms'])}ms)" for s in order[:6]))
        return

    # collect per-BOUNDARY records (run-aware envelope match). Each is a dict:
    #   {clip, w, side:'start'|'end', err: signed ms, edge: bool}
    # edge=True is a real run-outer boundary (silence-bounded) — what matters.
    # edge=False is internal-to-a-run (abutting) — fuzzy, down-weighted.
    rec = {t: [] for t in TOOLS}
    miss = {t: [] for t in TOOLS}     # golden ok-units the tool put nothing inside (e.g. Whisper drops)
    for stem in stems:
        if not os.path.isfile(os.path.join(FIX, stem + ".wav")):
            continue
        gold, preds, n_ok = predict_all(stem, snap_dump, mms, en)
        units = [g for g in gold if g is not None]
        flags = edge_flags(units)
        for t in TOOLS:
            if t not in preds:
                continue
            env = envelope(units, preds[t])
            for (uw, gs, ge), pred, (se_edge, ee_edge) in zip(units, env, flags):
                if pred is None:
                    miss[t].append(f"{stem}:{uw}")
                    continue
                ps, pe = pred
                rec[t].append({"clip": stem, "w": uw, "side": "start", "err": (ps - gs) * 1000, "edge": se_edge})
                rec[t].append({"clip": stem, "w": uw, "side": "end", "err": (pe - ge) * 1000, "edge": ee_edge})
        print(f"  {stem:24} n={n_ok}")

    def stats(t):
        r = rec[t]
        if not r:
            return None
        # bias is per-side (start/end calibrate differently); compute over all boundaries
        for side in ("start", "end"):
            errs = [b["err"] for b in r if b["side"] == side]
            bias = float(np.mean(errs)) if errs else 0.0
            for b in r:
                if b["side"] == side:
                    b["cal"] = b["err"] - bias          # de-biased
        bs = float(np.mean([b["err"] for b in r if b["side"] == "start"]))
        be = float(np.mean([b["err"] for b in r if b["side"] == "end"]))

        def block(bounds):
            if not bounds:
                return None
            cal = np.array([abs(b["cal"]) for b in bounds])
            gross = [b for b in bounds if abs(b["cal"]) > GROSS_MS]
            return {"n": len(bounds), "cal_mad": round(mad([b["cal"] for b in bounds]), 1),
                    "cal_p90": round(float(np.percentile(cal, 90)), 1),
                    "gross": len(gross), "severe": sum(1 for b in bounds if abs(b["cal"]) > SEVERE_MS),
                    "gross_list": sorted(gross, key=lambda b: -abs(b["cal"]))}

        edges = [b for b in r if b["edge"]]
        internal = [b for b in r if not b["edge"]]
        eb, ib = block(edges), block(internal)
        return {"bias_start_ms": round(bs, 1), "bias_end_ms": round(be, 1), "miss": len(miss[t]),
                "edge": eb, "internal": ib, "miss_words": miss[t]}

    print("\n=== EDGE BOUNDARIES — run-outer, silence-bounded (THE METRIC: these are what matter) ===")
    print(f"  {'tool':12} {'edges':>5} {'miss':>4} {'bias_s':>7} {'bias_e':>7} {'cal_MAD':>8} {'cal_p90':>8} {'gross>100':>10} {'sev':>4}")
    overall = {}
    for t in TOOLS:
        s = stats(t)
        if not s or not s["edge"]:
            continue
        overall[t] = s
        e = s["edge"]
        print(f"  {t:12} {e['n']:5d} {s['miss']:4d} {s['bias_start_ms']:+7.1f} {s['bias_end_ms']:+7.1f} "
              f"{e['cal_mad']:8.1f} {e['cal_p90']:8.1f} {e['gross']:4d}/{e['n']:<4d} {e['severe']:4d}")

    print("\n--- internal boundaries (abutting, don't-care — shown for contrast, NOT the target) ---")
    for t in TOOLS:
        s = overall.get(t)
        if s and s["internal"]:
            i = s["internal"]
            print(f"  {t:12} {i['n']:5d} {'':>20} {i['cal_mad']:8.1f} {i['cal_p90']:8.1f} {i['gross']:4d}/{i['n']:<4d} {i['severe']:4d}")

    print("\n=== EDGE GROSS MISSES (run-outer boundary off >%dms after de-bias — the real failures) ===" % GROSS_MS)
    for t in TOOLS:
        s = overall.get(t)
        if not s or not s["edge"]["gross_list"]:
            continue
        items = [f"{b['clip'].replace('don-', '').replace('adam-', '')}:{b['w']}.{b['side']}({b['cal']:+.0f})"
                 for b in s["edge"]["gross_list"]]
        print(f"  {t:12} {', '.join(items)}")

    drops = [(t, overall[t]["miss_words"]) for t in TOOLS if overall.get(t) and overall[t]["miss_words"]]
    if drops:
        print("\n=== DROPPED WORDS (tool produced no word here at all — e.g. Whisper cleaned a disfluency) ===")
        for t, mw in drops:
            print(f"  {t:12} {', '.join(mw)}")

    if args.json:
        json.dump({"overall": overall, "anchors": ANCHORS, "clips": stems}, open(args.json, "w"), indent=2)
        print(f"\nwrote {args.json}")


if __name__ == "__main__":
    run()
