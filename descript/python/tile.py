"""tile.py — turn a Descript transcript into a richer, anchor-corrected one.

This is the productized core of the word-boundary work. Given a clip's audio and
Descript's word marks (which drift — a mark can sit well off the actual speech), it
lays a COMPLETE labeling over the timeline: every instant is exactly one label, kind ∈
word | silence | noise. Word labels carry corrected start/end anchors; silence/noise
labels are the gaps. Boundaries are shared transitions — a word's end IS the next
label's start — so nothing strands in silence and nothing is left uncovered.

It depends only on label.py (rms / silero-VAD / spectral-flatness framing at 100Hz);
no aligners, no torch ASR, no transcription. The richer transcript is the eval's
'tile' column, which scores 0 gross / 0 severe vs hand-labeled golden (see eval_bounds.py).

  # library
  from tile import tile_audio
  tiles = tile_audio("clip.wav", [{"w": "It's", "t": 0.22, "e": 0.52}, ...])

  # CLI: transcript in → enriched transcript out
  python tile.py clip.wav transcript.json -o clip.labels.json

Input transcript: {"words": [{"w", "t"|"start", "e"|"end"}, ...], "windowStart"?: float}
Output: {"windowStart", "words":[{w,start,end}], "silences":[[s,e]], "noise":[[s,e]],
         "labels":[{kind,w,start,end}]}  — labels is the source of truth; the rest is derived.
"""
import os
import numpy as np
import finelib
from label import frame_rms, vad_probs, frame_flatness, classify_frames, load_mono, HZ, SIL, SPEECH, NONSP

ABS_FLOOR = 10.0 ** (-60.0 / 20.0)   # -60 dBFS: the silence floor never sits below this (see tile_full)
NOISE_BELOW_SPEECH_DB = 25.0         # noise gate: island peak within this of the track's speech level (see mark_noise)
NOISE_OVER_FLOOR_DB = 10.0           # ...and at least this far over the silence floor
MIN_NOISE = 0.04                     # a loud blip shorter than this is a transient, not a noise island


def tile_full(words, rms, vad, flat, hz=HZ, trail=0.02, merge=0.08):
    """Complete word|sil|noise cover of the clip, as an ordered list of
    {kind, w, start, end}. `words` is [(w, t, e), ...] (Descript marks). rms/vad/flat
    are the 100Hz frame features for this audio (see tile_audio for the wrapper).

    ROBUST assignment uses MERGED speech segments (brief intra-word dips glued, so a
    fricative can't split a word). FINE bounds come from per-segment ENERGY BURSTS,
    threshold normalized to each segment's own peak (the clip floor sits in dead
    silence and can't see inter-word room tone). Words are matched to bursts MONOTONICALLY
    by burst centre (marks drift, so edge-distance mis-snaps a late mark onto the next
    burst). A word with no nearby burst is ISOLATED — the energy detector missed it (a
    near-silent /f/) — and keeps its transcript mark. Gaps between bursts become sil, or
    noise where NONSP frames dominate; a word's end trails `trail`s into a following gap."""
    n = len(rms)
    dur = n / hz if n else 0.0
    if not words:
        return [{"kind": "silence", "w": "", "start": 0.0, "end": dur}] if n else []
    # Silence floor: a little above the track's quietest 20%, but never below an
    # ABSOLUTE floor (-60 dBFS). Relative-only broke two ways on one video
    # (2026-09-25): on a speech-only Adobe export the quietest frames are
    # digital zero, so p20*1.5 lands within 1 dB of the residual and every
    # frame of a 21 s gap reads as above-floor; on a raw walk-and-talk a traffic
    # bed 7 dB over p20 read as voiced (tonal, VAD-dead) and glued to the word
    # before it. Below -60 dBFS nothing is speech on any track we cut.
    floor = max(float(np.percentile(rms, 20)) * 1.5, ABS_FLOOR)
    lab = classify_frames(rms, vad, flat, floor)
    sp = lab == SPEECH
    raw, i = [], 0                                       # raw speech runs (frame idx)
    while i < n:
        if sp[i]:
            j = i
            while j < n and sp[j]:
                j += 1
            raw.append([i, j]); i = j
        else:
            i += 1
    VAD_RUN = 0.20                                       # min VAD peak for a run to count as speech
    live = []
    for a, b in raw:                                     # VAD-dead energy (thump/rustle on gated audio:
        if float(np.max(vad[a:b])) >= VAD_RUN:           # floor≈0 and flatness≈0, so classify_frames'
            live.append([a, b])                          # energy fallback calls it speech) is NOT word-
        else:                                            # eligible — real words bottom out ~0.37 peak,
            lab[a:b] = NONSP                             # these sit ≤0.11 (a guest's trailing "yeah" clip)
    raw = live
    if not raw:
        return [{"kind": "word", "w": w, "start": t, "end": e} for (w, t, e) in words]
    mg = int(round(merge * hz))                          # robust segments = runs glued over short dips
    merged = []
    for s in raw:
        if merged and s[0] - merged[-1][1] <= mg:
            merged[-1][1] = s[1]
        else:
            merged.append(list(s))
    segs = [(a / hz, b / hz) for a, b in merged]
    cents = [(t + e) / 2 for (_, t, e) in words]
    w_seg = []                                           # word → merged segment it belongs to (centre-in, else nearest)
    NEAR = 0.18                                          # admit a word to a burst within this of its edge; else isolated
    for c in cents:
        k = next((si for si, (s, e) in enumerate(segs) if s <= c <= e), None)
        if k is None:
            k = min(range(len(segs)), key=lambda si: abs(sum(segs[si]) / 2 - c))
        w_seg.append(k)
    res = [None] * len(words)
    MIN_SIL = 0.04                                       # a gap shorter than this is an intra-word dip, not silence
    SIL_FRAC = 0.28                                      # 'speech' = RMS above 28% of the segment's peak level
    def relmin(a, b, lo_t, hi_t):                        # frame of least energy between two word centres (abut split)
        lo = max(int(round(min(a, b) * hz)), int(round(lo_t * hz)))
        hi = min(int(round(max(a, b) * hz)), int(round(hi_t * hz)))
        return (lo + int(np.argmin(rms[lo:hi + 1]))) / hz if hi > lo else (a + b) / 2

    def bursts(segS, segE):
        """split a segment into speech BURSTS by a peak-relative energy threshold. Dips
        shorter than MIN_SIL are glued (intra-word fricative); each surviving gap is real
        silence. Burst edges = the actual speech onset/offset, independent of the marks."""
        lo, hi = int(round(segS * hz)), int(round(segE * hz))
        seg = np.asarray(rms[lo:hi + 1], float)
        if not len(seg):
            return [(segS, segE)]
        thr = floor + SIL_FRAC * (float(seg.max()) - floor)
        above = seg >= thr
        bl, i, m = [], 0, len(above)
        while i < m:
            if above[i]:
                j = i
                while j < m and above[j]:
                    j += 1
                bl.append([lo + i, lo + j]); i = j
            else:
                i += 1
        glue = int(round(MIN_SIL * hz))
        out = []
        for s in bl:
            if out and s[0] - out[-1][1] < glue:
                out[-1][1] = s[1]
            else:
                out.append(list(s))
        return [(a / hz, b / hz) for a, b in out] or [(segS, segE)]

    def vad_ok(b):                                       # burst backed by actual voicing, not a VAD-dead blob
        lo, hi = int(round(b[0] * hz)), min(int(round(b[1] * hz)) + 1, n)
        return hi > lo and float(np.max(vad[lo:hi])) >= VAD_RUN

    for si, (segS, segE) in enumerate(segs):
        wis = sorted([wi for wi in range(len(words)) if w_seg[wi] == si], key=lambda wi: cents[wi])
        if not wis:
            continue
        bl = bursts(segS, segE)
        bc = [sum(b) / 2 for b in bl]                    # burst centres
        # MONOTONIC assignment: words & bursts both run left-to-right, so a later word
        # can't claim an earlier burst. Match by burst CENTRE; a word whose nearest
        # admissible burst is still far (centre outside it ±NEAR) is ISOLATED.
        assign, bp = {}, 0
        for wi in wis:
            c = cents[wi]
            k = min(range(bp, len(bl)), key=lambda bi: abs(bc[bi] - c)) if bp < len(bl) else None
            if k is not None and not (bl[k][0] <= c <= bl[k][1]):
                # WORD PRIOR (soft-word rescue): the transcript corroborates a word HERE,
                # but the nearest burst doesn't contain its centre. The segment-peak
                # threshold buries a soft word beside a loud neighbour (clipped
                # 'like's) and the ±NEAR slop then snaps it onto the neighbour's burst,
                # spreading silence over real speech. Before allowing that, re-detect at
                # the word's own mark with a mark-local threshold; accept only audible
                # (≥6dB over floor), mark-overlapping energy that isn't just bl[k] again.
                # (A soft word's burst can be a couple of frames at its peak — demand
                # overlap with the mark, not centre containment; the refine passes shape
                # the edges afterwards.)
                t, e = words[wi][1], words[wi][2]
                seg = rms[max(0, int(round((t - 0.06) * hz))):int(round((e + 0.06) * hz)) + 1]
                if len(seg) and float(np.max(seg)) >= floor * 2.0:
                    loc = [b for b in bursts(t - 0.06, e + 0.06)
                           if b[1] > t and b[0] < e
                           and min(b[1], bl[k][1]) - max(b[0], bl[k][0]) < 0.5 * (b[1] - b[0])]
                    if loc:
                        res[wi] = [words[wi][0], *min(loc, key=lambda b: abs(sum(b) / 2 - c))]
                        continue
            if k is not None and bl[k][0] - NEAR <= c <= bl[k][1] + NEAR:
                assign.setdefault(k, []).append(wi); bp = k
            else:                                        # isolated → local burst around the mark, else the mark
                t, e = words[wi][1], words[wi][2]
                cand = bursts(t - 0.06, e + 0.06)
                # centre-in first; else a BLOATED mark (Descript span covers word + trailing
                # junk, centre lands in the junk) — accept a VAD-confirmed burst that overlaps
                # the mark at all (a trailing 'Yeah' marked 1.18-2.62 over a 0.34s word)
                loc = [b for b in cand if b[0] <= c <= b[1]] or \
                      [b for b in cand if b[1] > t and b[0] < e and vad_ok(b)]
                res[wi] = [words[wi][0], *(min(loc, key=lambda b: abs(sum(b) / 2 - c)) if loc else (t, e))]
        for k, group in assign.items():                  # one burst → its word(s), abut at relmin if shared
            a, b = bl[k]
            group.sort(key=lambda wi: cents[wi])
            # split between where each word's mark actually overlaps the burst, not the raw mark
            # centres: a BLOATED mark (word + its trailing pause; "know" marked 0.84 s over a
            # 0.3 s word) has its centre out in the silence, the search range collapses onto the
            # burst edge and the word is left a sliver at the very end of the sound.
            def cin(wi):
                if a <= cents[wi] <= b:
                    return cents[wi]                         # centre on the sound: unchanged
                t, e = max(words[wi][1], a), min(words[wi][2], b)
                return (t + e) / 2 if e > t else min(max(cents[wi], a), b)
            bnd = [a] + [relmin(cin(x), cin(y), a, b) for x, y in zip(group, group[1:])] + [b]
            # MIN SHARE: a word whose mark centre sits outside the burst (the mark drifted)
            # makes relmin search a range clamped to the burst edge, and the split lands ON
            # the edge — the word gets zero length ("That's a good": 'a' = 4.05-4.05). The
            # transcript says the word is there, so every word sharing a burst keeps a
            # sliver of it: 30 ms, or an equal share when the burst is too short for that.
            share = min(0.03, (b - a) / len(group))
            for q in range(1, len(bnd) - 1):
                bnd[q] = max(bnd[q], bnd[q - 1] + share)
            for q in range(len(bnd) - 2, 0, -1):
                bnd[q] = min(bnd[q], bnd[q + 1] - share)
            for idx, wi in enumerate(group):
                res[wi] = [words[wi][0], bnd[idx], bnd[idx + 1]]
        for k, (a, b) in enumerate(bl):                  # orphan burst (fricative half) → swallow a word ≤0.15s away
            if k in assign:
                continue
            # owner = a word whose MARK contains the burst centre (transcript evidence
            # outranks centre distance — a drawn-out word's centre sits far from its
            # own first burst); nearest centre only as fallback
            inmark = [w_ for w_ in wis
                      if words[w_][1] - 0.06 <= (a + b) / 2 <= words[w_][2] + 0.06]
            wi = min(inmark or wis, key=lambda wi: abs(cents[wi] - (a + b) / 2))
            if res[wi] and min(abs(cents[wi] - a), abs(cents[wi] - b)) <= 0.15:
                res[wi][1] = min(res[wi][1], a); res[wi][2] = max(res[wi][2], b)
            elif res[wi] and vad_ok((a, b)) \
                    and words[wi][1] - 0.06 <= (a + b) / 2 <= words[wi][2] + 0.06:
                # DRAWN-OUT word ('o…pera…tionalized'): stop closures / stretched
                # delivery split one word into several bursts with real gaps between
                # them, far beyond the ±0.15 centre reach. The transcript mark is the
                # evidence that binds them: an unclaimed VAD-hot burst whose centre
                # lies inside this word's mark belongs to the word, whatever the gap.
                # The VAD gate keeps breaths/rustle (VAD-dead) from riding in.
                res[wi][1] = min(res[wi][1], a); res[wi][2] = max(res[wi][2], b)
    for wi, (w, t, e) in enumerate(words):
        if res[wi] is None:
            res[wi] = [w, t, e]
    # ORDER RECONCILE. The transcript's word order is the truth; the spans above are not
    # guaranteed to respect it. The monotonic burst assignment keeps order, but the side
    # paths (word-prior rescue, isolated, orphan swallow) each place ONE word on a local
    # burst without looking at its neighbours, so a word can land INSIDE the previous
    # word's span, or even start before it ("I'm gonna": 'gonna' rescued onto 4.00-4.18
    # while "I'm" held 4.03-4.10). Sorting by start then emitted the pair reversed, and
    # the cover clamp below squeezed the loser to zero length. Where a later word starts
    # before the earlier one (inverted) or sits wholly inside it (nested), the two share
    # the union of their spans, split at the energy minimum between their mark centres —
    # the same rule two words on one burst already get. A plain partial overlap keeps the
    # old behaviour (the earlier word keeps its end; the cover clamp trims the later start).
    MIN_SHARE = 0.02                                     # each word of a reconciled pair keeps at least this
    seq = sorted(range(len(words)), key=lambda wi: (cents[wi], wi))
    for _ in range(4):                                   # a split can expose the next pair; settles in 1-2 passes
        changed = False
        for x, y in zip(seq, seq[1:]):
            rx, ry = res[x], res[y]
            inverted = ry[1] < rx[1] - 1e-9
            nested = ry[1] < rx[2] - 1e-9 and ry[2] <= rx[2] + 1e-9
            if not (inverted or nested):
                continue
            lo, hi = min(rx[1], ry[1]), max(rx[2], ry[2])
            if hi - lo >= 2 * MIN_SHARE:
                cut = min(max(relmin(cents[x], cents[y], lo, hi), lo + MIN_SHARE), hi - MIN_SHARE)
            else:
                cut = (lo + hi) / 2
            rx[1], rx[2], ry[1], ry[2] = lo, cut, cut, hi
            changed = True
        if not changed:
            break
    order = seq                                          # transcript order, never start order

    def gap_tiles(a, b):                                 # a gap is one silence tile here; mark_noise() splits out
        return [{"kind": "silence", "w": "", "start": a, "end": b}]   # the loud islands AFTER refine_edges has moved the word edges

    tiles, prev = [], 0.0
    for oi, wi in enumerate(order):
        w, ws, we = res[wi]
        ws = max(ws, prev)
        if ws - prev > 1e-3:
            tiles.extend(gap_tiles(prev, ws))
        nxt = res[order[oi + 1]][1] if oi + 1 < len(order) else dur
        we = max(we, ws)
        if nxt - we > 1e-3:                              # gap follows → trail into it (capture decay)
            we = min(we + trail, nxt)
        tiles.append({"kind": "word", "w": w, "start": ws, "end": we})
        prev = we
    if dur - prev > 1e-3:
        tiles.extend(gap_tiles(prev, dur))
    return tiles


_FRIC_END = ("s", "z", "x", "sh", "ch", "ce", "se", "ze", "ge", "ss", "zz", "f", "fe", "ve", "ph", "th", "gh")


def _fricative_final(w):
    """does the word end in a sibilant/fricative? — then a trailing fricative (its /s/, /z/…)
    can follow an interior stop-closure and is part of the word ('bucks' = /bʌk-s/). A nasal/
    stop/vowel ending ('some', 'up') has no such tail, so energy after it is breath, not word."""
    return w.lower().strip(".,!?;:\"'`’”").endswith(_FRIC_END)


def _fine(x, sr, hop_ms=finelib.HOP_MS):
    """Fine-resolution (hop_ms) RMS frames + the noise-floor estimate. Shared by the
    edge walk and the edge-freedom measurement so both read the SAME floor. Formulas
    live in finelib (shared with imprint_fill's streaming reader)."""
    hop = max(1, int(sr * hop_ms / 1000))
    fr = finelib.frame_rms(x, hop)
    return fr, finelib.floor_of(fr), hop / sr


def _edge_db(fr, floor, t, dt, win=finelib.EDGE_WIN):
    """EDGE FREEDOM, as a number: the quietest fine-RMS within ±`win` of boundary time
    `t`, in dB ABOVE the noise floor (clamped ≥0). ~0 dB = the edge dips to the floor (a
    real pause → the word is free on this side); large = no dip there (continuous voicing
    into the neighbour → embedded, not removable on its own). One value per boundary, so
    a word's endDb equals the next word's startDb (they share the boundary)."""
    if len(fr) == 0:
        return 0.0
    lo = max(0, int(round((t - win) / dt)))
    hi = min(len(fr), int(round((t + win) / dt)) + 1)
    if hi <= lo:
        return 0.0
    m = float(np.min(fr[lo:hi]))
    return round(finelib.db_above(m, floor), 1)


import os as _os
PAUSE_BELOW_SPEECH_DB = float(_os.environ.get("TILE_PAUSE_DB", "45"))   # a pause = this far under the speech level (or the floor band, whichever is higher)

LONG_QUIET = 0.12   # s — a quiet run this long is a pause, never a stop closure or a dip inside a release tail


def refine_edges(tiles, x, sr, hop_ms=5, k=1.1, max_reach=0.30, start_pad=0.020, end_pad=0.015, min_pause=0.06, end_reach=0.35):
    """Push each word↔gap edge outward at FINE (hop_ms) resolution to the floor band,
    capturing the soft attack/release the 100Hz burst threshold cuts too tight.

    The coarse 10ms/peak-relative tiler leaves silence-adjacent edges ~25-33ms inside
    the word (measured vs hand-golden); silero VAD is too coarse to fix it (32ms window,
    overshoots +87ms). Two regimes, from the golden:
      * END — the release tail rides ABOVE the floor, so a 5ms-hop RMS walk to `k`*floor
        tracks it (p90 ~32ms), + a small `end_pad` to seat the mean.
      * START — the soft attack sits BELOW the floor band (an RMS walk can't see it), but
        the miss is a uniform offset (MAD ~9ms), so a fixed `start_pad` back into the gap
        nails it.
    Word↔word abut edges (relmin) are left alone — min-loudness there is the internal dip,
    not the boundary. Continuous cover preserved (the gap edge moves with the word edge)."""
    if not tiles:
        return tiles
    fr, floor, dt = _fine(x, sr, hop_ms)
    nf = len(fr)
    if nf < 3:
        return tiles
    # The floor band is ALSO held to PAUSE_BELOW_SPEECH_DB under the chunk's speech level. On
    # heavily denoised audio (Auphonic) the percentile floor sits near digital silence, so a
    # real pause with -50 dB residue never "reached the floor": half-second pauses were
    # dissolved into the word before them and end walks ran the full reach into silence.
    loud = fr[fr > floor * 4]
    ref = float(np.percentile(loud, 90)) if len(loud) else 0.0
    pband = max(floor * k, ref * 10.0 ** (-PAUSE_BELOW_SPEECH_DB / 20.0))
    band = floor * k                                         # the edge WALK keeps the true floor band (a
    #   release tail / stop closure dips under pband for tens of ms and must be walked through:
    #   "bucks" lost its "cks" when the walk used pband) but may not enter a LONG quiet run
    quiet = fr <= pband
    longq = np.zeros(nf, bool)
    need = max(1, int(round(LONG_QUIET / dt)))
    i0 = None
    for q in range(nf + 1):
        if q < nf and quiet[q]:
            i0 = q if i0 is None else i0
        elif i0 is not None:
            if q - i0 >= need:
                longq[i0:q] = True
            i0 = None
    idx = lambda t: int(round(t / dt))

    def reaches_floor(a, b):                                 # does the gap hold a real pause?
        if longq[idx(a):idx(b)].any():                       # a long run under the speech-relative band
            return True
        seg = fr[idx(a):idx(b)] <= band                      # or the original test: a short dip to the true floor
        best = run = 0
        for v in seg:
            run = run + 1 if v else 0
            best = max(best, run)
        return best * dt >= min_pause

    for n, t in enumerate(tiles):                            # 1) REAL-pause edges: walk to floor
        if t["kind"] != "word":
            continue
        prev = tiles[n - 1] if n > 0 else None
        nxt = tiles[n + 1] if n + 1 < len(tiles) else None
        if prev and prev["kind"] != "word" and (prev is tiles[0] or reaches_floor(prev["start"], prev["end"])):
            reach = idx(max(prev["start"], t["start"] - max_reach))   # walk START back through the
            i = idx(t["start"])                              # above-band attack to the floor, then pad.
            while i > reach and fr[max(0, i - 1)] > band and not longq[max(0, i - 1)]:    # the cap is generous (raw marks can land
                i -= 1                                       # a full vowel-initial onset late, e.g. the
            #   'ac' of 'actually'); it self-stops at the floor crossing & is clamped to the gap start
            t["start"] = prev["end"] = max(prev["start"], i * dt - start_pad)
        if nxt and nxt["kind"] != "word" and (nxt is tiles[-1] or reaches_floor(nxt["start"], nxt["end"])):
            reach = idx(min(nxt["end"], t["end"] + end_reach))        # walk END forward through the
            i = idx(t["end"])                                # release; for a FRICATIVE-final word
            last = i                                         # jump a short interior stop-closure to
            jump = _fricative_final(t["w"])                  # capture its trailing /s/,/z/…; else any
            while i < reach and i < nf:                      # floor dip is the word end (no tail)
                if longq[i]:
                    break                                    # a real pause starts here
                if fr[i] > band:
                    i += 1
                    last = i
                else:                                        # floor dip: closure or the real pause?
                    j = i
                    while j < reach and j < nf and fr[j] <= band:
                        j += 1
                    if not jump or j >= nf or (j - i) * dt >= min_pause:  # sustained floor / no tail expected
                        break                                # → real word end
                    i = j                                    # short closure (e.g. /k/ in "bucks") → jump
            t["end"] = nxt["start"] = min(nxt["end"], last * dt + end_pad)

    out = []                                                 # 2) run-together gaps: dissolve at valley
    for n, t in enumerate(tiles):
        prev = tiles[n - 1] if n > 0 else None
        nxt = tiles[n + 1] if n + 1 < len(tiles) else None
        if (t["kind"] == "word" or not prev or not nxt or prev["kind"] != "word"
                or nxt["kind"] != "word" or reaches_floor(t["start"], t["end"])):
            out.append(t)                                    # word, clip-edge, or real pause → keep
            continue
        a, b = idx(t["start"]), idx(t["end"])                # never reaches floor → not a pause:
        mid = a + int(0.45 * (b - a))                        # boundary = valley, biased to the next
        seg = fr[mid:max(b, mid + 1)]                        # word's onset (trailing consonant stays
        bnd = (mid + int(np.argmin(seg))) * dt if len(seg) else (t["start"] + t["end"]) / 2  # with prev)
        prev["end"] = nxt["start"] = bnd                     # drop the gap → word↔word boundary

    for n in range(len(out) - 1):                            # safety: no crossed edges
        if out[n]["end"] > out[n + 1]["start"]:
            m = (out[n]["end"] + out[n + 1]["start"]) / 2
            out[n]["end"] = out[n + 1]["start"] = m
    MIN_WORD = 0.03                                          # a word squeezed to nothing between two words
    for n, t in enumerate(out):                              # (valley dissolve / crossed-edge midpoint landed on
        if t["kind"] != "word" or t["end"] - t["start"] >= MIN_WORD:   # its other edge) takes a minimum share
            continue                                         # from its longer word neighbour — same floor as
        need = MIN_WORD - (t["end"] - t["start"])            # MIN SHARE in tile_full
        nb = [(m["end"] - m["start"], k) for k in (n - 1, n + 1)
              if 0 <= k < len(out) for m in [out[k]] if m["kind"] == "word"]
        if not nb:
            continue
        ln, k = max(nb)
        if ln - need < MIN_WORD:
            continue
        if k < n:
            out[k]["end"] = t["start"] = t["start"] - need
        else:
            out[k]["start"] = t["end"] = t["end"] + need
    return [t for t in out if t["kind"] == "word" or t["end"] - t["start"] > 1e-4]


def mark_noise(tiles, rms, vad, flat, hz=HZ):
    """Split 'noise' islands out of the silence tiles: content with no aligned word that a
    cut must NOT land in (a laugh, an untranscribed "mm", a breath, a dropped word).

    Runs AFTER refine_edges, on the final gaps, so a word's own attack/release has already
    been claimed by the word and a run-together gap has already been dissolved; marking
    islands earlier split those gaps and blocked both (it moved ~10% of word edges >30 ms).

    An island is a run >= MIN_NOISE long of non-silence frames whose level clears the gate.
    The gate has two conditions because floor and speech level move independently across
    audio chains (raw mic / gated / Adobe / Auphonic):
      * within NOISE_BELOW_SPEECH_DB of the track's speech level (p90 of its speech frames)
      * NOISE_OVER_FLOOR_DB clear of the silence floor, so a noisy raw bed never qualifies
    (through v13 the gate was "45 dB over floor" alone; once ABS_FLOOR clamped the floor to
    -60 dBFS that sat at -15 dBFS = speech peak, and nothing was ever noise.)"""
    n = len(rms)
    if not n or not tiles:
        return tiles
    r = np.asarray(rms, float)
    floor = max(float(np.percentile(r, 20)) * 1.5, ABS_FLOOR)
    lab = classify_frames(rms, vad, flat, floor)
    sp = r[lab == SPEECH]
    ref = float(np.percentile(sp, 90)) if len(sp) else float(r.max())
    gate = max(ref * 10.0 ** (-NOISE_BELOW_SPEECH_DB / 20.0), floor * 10.0 ** (NOISE_OVER_FLOOR_DB / 20.0))
    minf = max(1, int(round(MIN_NOISE * hz)))
    out = []
    for t in tiles:
        lo, hi = int(round(t["start"] * hz)), min(n, int(round(t["end"] * hz)))
        if t["kind"] != "silence" or hi - lo < minf:
            out.append(t)
            continue
        is_n = (lab[lo:hi] != SIL) & (r[lo:hi] >= gate)
        parts, i, m = [], 0, hi - lo
        while i < m:
            j = i
            while j < m and is_n[j] == is_n[i]:
                j += 1
            kind = "noise" if (is_n[i] and j - i >= minf) else "silence"
            s0 = t["start"] if i == 0 else (lo + i) / hz
            e0 = t["end"] if j == m else (lo + j) / hz
            if parts and parts[-1]["kind"] == kind:              # a sub-MIN_NOISE blip re-joins silence
                parts[-1]["end"] = e0
            else:
                parts.append({"kind": kind, "w": "", "start": s0, "end": e0})
            i = j
        out.extend(parts)
    return out


def tile_words(words, rms, vad, flat, hz=HZ):
    """word tiles only, (w, start, end) — the corrected anchors, no sil/noise."""
    return [(t["w"], t["start"], t["end"]) for t in tile_full(words, rms, vad, flat, hz)
            if t["kind"] == "word"]


import bisect
import json
import hashlib
import re
import time
import soundfile as sf

HERE = os.path.dirname(os.path.abspath(__file__))
CACHE = os.environ.get("STUDIO_TILE_CACHE") or os.path.join(HERE, ".cache", "tile")
CACHE_DAYS = 30                       # an entry nothing has read for this long goes
# Shared constants from labels-contract.json — same file the TS consumers read.
_CONTRACT = json.load(open(os.path.join(HERE, "..", "labels-contract.json")))
CONF_MIN_WORD_DUR = float(_CONTRACT["conf"]["minWordDur"])
CONF_STT_MIN_IOU = float(_CONTRACT["conf"]["sttMinIou"])
CONF_STT_MIN_OVERLAP = float(_CONTRACT["conf"]["sttMinOverlap"])
ALGO_VERSION = "tile-v15"                                 # bump to invalidate the cache when the algo/output changes (v15: refine_edges gives a word squeezed between two words a 30 ms minimum; v14: noise islands marked AFTER edge refinement, gate relative to speech level AND floor, not floor alone; v13: ORDER RECONCILE + MIN SHARE (words sharing a burst each keep ≥30 ms) — a word placed by a side path inside or ahead of the previous word's span now shares the union, split at the energy minimum, instead of being emitted out of transcript order or squeezed to zero length; v12: GAP-ISLAND dB GATE — the sub-segmentation island gate moved from 6 dB over floor (which caught all off-mic bleed + word-ramps → 100s of confetti islands) to NOISE_MARGIN_DB=45 dB over floor: separates ON-mic content (breath / voiced orphan, ~50 dB over floor) from OFF-mic bleed + decay-tails (~30-40 dB). Cuts one episode: host 839→~12, guest 305→~49 islands while keeping the two flagged voiced orphans (−28/−31 dB, ~50 dB over floor); v11: GAP SUB-SEGMENTATION — inter-word gaps are no longer collapsed to one silence/noise kind by majority vote; a gap is tiled into silence + 'noise' islands straight from the per-frame classifier: any supra-floor NON-silence run (NONSP breath/click/room OR SPEECH — a voiced sound the transcript never captured, e.g. bleed/dropped word), audible over floor and >= MIN_NOISE long, becomes a cut-UNSAFE 'noise' island; a real word's sub-floor VAD-tail stays 'silence'. Lets cut-placement (spread) snap to TRUE silence and expand past the content instead of splitting it; v9: per-word sttOk/sttWhy — the duration + STT 1-to-1 agreement verdict (lib/filler-detect.ts wordConfidence, single-word case) computed at label time against the input Descript marks, so downstream consumers read one field instead of re-deriving it; v8: DRAWN-OUT WORD swallow — orphan-burst owner = word whose MARK contains the burst centre (transcript evidence outranks centre distance) and a VAD-hot orphan inside the owner's mark merges in whatever the gap (o…pera…tionalized); v7: VAD RUN GATE — an energy run whose silero-VAD peak stays <0.20 is demoted to NONSP (thumps/rustle on gated audio can't become words) + isolated words with bloated marks fall back to a VAD-confirmed burst overlapping the mark; v6: WORD PRIOR — a word whose nearest burst doesn't contain its centre re-detects at its own mark (mark-local threshold, audible + mark-overlap gated) before snapping to a neighbour's burst; rescues soft words the segment-peak threshold buries (clipped 'like's); v5: per-word EDGE FREEDOM — startKind/endKind from tile adjacency [silence/noise/clip=free, word=embedded] + startDb/endDb floor-margin at each boundary; additive, anchors unchanged; v4: fricative-gated closure-jump in END walk captures trailing /s/,/z/… of sibilant-final words + widened START-walk reach recovers late-marked vowel-initial onsets; v3: refine_edges soft attack/release walk to floor; v2: kind 'sil'->'silence', 'tiles'->'labels')


def _norm(words):
    """Descript words → [(w, start, end)] (accepts t/e or start/end keys)."""
    return [(w["w"], float(w.get("t", w.get("start"))), float(w.get("e", w.get("end")))) for w in words]


def features(x, sr):
    """100Hz (rms, vad, flat) frame features for audio samples — what tile_full needs."""
    rms = frame_rms(x, sr)
    vad, _, _ = vad_probs(x, sr, len(rms))
    flat = frame_flatness(x, sr)
    return rms, vad, flat


def tile_audio(wav, words, **kw):
    """convenience for a SHORT clip: load all of `wav`, frame it, tile `words`."""
    x, sr = load_mono(wav)
    f = features(x, sr)
    return mark_noise(refine_edges(tile_full(_norm(words), *f, **kw), x, sr), *f)


def _stitch(tiles, dur):
    """sort per-chunk tiles into absolute time, fill any uncovered gap (inter-chunk /
    edges) with silence, and merge abutting non-word tiles — a seamless single cover."""
    out, prev = [], 0.0
    for t in sorted(tiles, key=lambda t: t["start"]):
        s = max(t["start"], prev)
        if s - prev > 1e-3:
            out.append({"kind": "silence", "w": "", "start": prev, "end": s})
        e = max(t["end"], s)
        out.append({**t, "start": s, "end": e})
        prev = e
    if dur - prev > 1e-3:
        out.append({"kind": "silence", "w": "", "start": prev, "end": dur})
    merged = []
    for t in out:
        if (merged and t["kind"] != "word" and merged[-1]["kind"] == t["kind"]
                and abs(merged[-1]["end"] - t["start"]) < 1e-6):
            merged[-1]["end"] = t["end"]
        else:
            merged.append(dict(t))
    return merged


def _touched(p):
    """is there an entry at `p`; if so it was used now (see _sweep)"""
    try:
        os.utime(p)
        return True
    except OSError:
        return False


def _keep(p, write):
    """write a cache entry whole or not at all: another run may be reading"""
    os.makedirs(CACHE, exist_ok=True)
    tmp = f"{p}.{os.getpid()}.tmp"
    with open(tmp, "wb") as fh:
        write(fh)
    os.replace(tmp, p)


def _sweep():
    """drop the entries nothing has read for CACHE_DAYS"""
    old = time.time() - CACHE_DAYS * 86400
    for n in os.listdir(CACHE) if os.path.isdir(CACHE) else ():
        p = os.path.join(CACHE, n)
        try:
            if os.stat(p).st_mtime < old:
                os.remove(p)
        except OSError:
            pass


def _span_key(wav, lo, hi, *more):
    """names what is worked out from samples lo..hi of a file by this version of the tiler"""
    st = os.stat(wav)
    h = hashlib.sha256(f"{ALGO_VERSION}|{PAUSE_BELOW_SPEECH_DB}|{os.path.abspath(wav)}|{st.st_size}|{st.st_mtime_ns}|{lo}|{hi}".encode())
    h.update(json.dumps(more).encode())
    return h.hexdigest()[:24]


def _features_of(x, sr, wav, lo, hi, use_cache):
    """features(x, sr), kept: they are most of a tiling's time and do not depend on the words"""
    p = os.path.join(CACHE, "sound-" + _span_key(wav, lo, hi) + ".npz")
    if use_cache and _touched(p):
        try:
            with np.load(p) as z:
                return z["rms"], z["vad"], z["flat"]
        except Exception:
            pass                                          # not whole: made again
    f = features(x, sr)
    if use_cache:
        _keep(p, lambda fh: np.savez(fh, rms=f[0], vad=f[1], flat=f[2]))
    return f


def _tile_chunk(wav, sr, grp, a, b, use_cache):
    """the tiles of one chunk: words `grp`, the file's seconds a..b. A chunk whose words and span are as
    they were comes from the cache, so an edit costs the chunk it is in and no other."""
    lo, hi = int(a * sr), int(b * sr)
    p = os.path.join(CACHE, "chunk-" + _span_key(wav, lo, hi, a, grp) + ".json")
    if use_cache and _touched(p):
        try:
            return json.load(open(p)), True
        except ValueError:
            pass
    x, _ = sf.read(wav, start=lo, stop=hi, dtype="float64")
    if x.ndim > 1:
        x = x.mean(axis=1)
    local = [(w, t - a, e - a) for (w, t, e) in grp]
    fr, floor, dt = _fine(x, sr)                                          # for edge-freedom depth
    f = _features_of(x, sr, wav, lo, hi, use_cache)
    tiles = []
    for t in mark_noise(refine_edges(tile_full(local, *f), x, sr), *f):    # soft attack/release → floor, then noise islands
        e = {"kind": t["kind"], "w": t["w"], "start": float(t["start"] + a), "end": float(t["end"] + a)}
        if t["kind"] == "word":                                           # floor-margin at each boundary
            e["startDb"] = _edge_db(fr, floor, t["start"], dt)
            e["endDb"] = _edge_db(fr, floor, t["end"], dt)
        tiles.append(e)
    if use_cache:
        _keep(p, lambda fh: fh.write(json.dumps(tiles).encode()))
    return tiles, False


class NewSound(Exception):
    """more chunks than the caller allows have sound that is not kept"""


def _sound_kept(wav, sr, grp, a, b):
    lo, hi = int(a * sr), int(b * sr)
    return any(os.path.exists(os.path.join(CACHE, n)) for n in
               ("chunk-" + _span_key(wav, lo, hi, a, grp) + ".json", "sound-" + _span_key(wav, lo, hi) + ".npz"))


def tile_file(wav, words, chunk_s=600, gap=0.8, margin=0.4, progress=False, use_cache=False, new_sound=None):
    """Tile a LONG file (an hour, three hours) without loading it whole. The word list is
    split at big transcript gaps (≥`gap`s, i.e. clear silence) into chunks of ≳`chunk_s`;
    each chunk reads ONLY its own audio span (+`margin` of context) via a partial decode,
    is framed and tiled, then offset back to absolute time. Because every cut lands in
    silence, no word straddles one. Each chunk has its own noise floor, so where the cuts are has a
    say in the tiles. With `use_cache`, a chunk that has not changed is not tiled again. `new_sound`: how many
    chunks may have their sound measured (about 20 s each); NewSound, before any work, when it takes more."""
    nw = _norm(words)
    if not nw:
        return []
    info = sf.info(wav)
    sr, dur = info.samplerate, info.frames / info.samplerate
    groups, cur = [], [0]                                # break a chunk only at a real gap once it's long enough
    for i in range(1, len(nw)):
        if nw[i][1] - nw[i - 1][2] > gap and nw[i - 1][2] - nw[cur[0]][1] > chunk_s:
            groups.append(cur); cur = [i]
        else:
            cur.append(i)
    groups.append(cur)
    chunks = [([nw[k] for k in grp], max(0.0, nw[grp[0]][1] - margin), min(dur, nw[grp[-1]][2] + margin)) for grp in groups]
    if new_sound is not None:
        n = sum(not _sound_kept(wav, sr, *c) for c in chunks)
        if n > new_sound:
            raise NewSound(f"{n} of {len(chunks)} chunks have sound that is not kept")
    tiles = []
    for gi, (grp, a, b) in enumerate(chunks):
        found, kept = _tile_chunk(wav, sr, grp, a, b, use_cache)
        tiles += found
        if progress:
            print(f"  chunk {gi + 1}/{len(groups)}  [{a:7.1f}-{b:7.1f}s]  {len(grp)} words{'  (kept)' if kept else ''}", flush=True)
    return _stitch(tiles, dur)


def _cache_key(wav, words):
    st = os.stat(wav)
    h = hashlib.sha256(ALGO_VERSION.encode())
    h.update(f"{os.path.abspath(wav)}|{st.st_size}|{int(st.st_mtime)}".encode())
    h.update(json.dumps(_norm(words), sort_keys=True).encode())
    return h.hexdigest()[:16]


_norm_w = lambda w: re.sub(r"[^a-z']", "", w.lower())


def _stt_ok(w, t0, t1, marks, starts, maxdur):
    """STT AGREEMENT for one word tile [t0,t1] against the input Descript marks —
    the single-word case of lib/filler-detect.ts wordConfidence, verbatim: long
    enough to be spoken, exactly ONE mark overlapping (>CONF_STT_MIN_OVERLAP),
    same normalized text, and that mark mostly inside the tile (IoU ≥ min).
    Returns (ok, why) — why only when not ok. `marks` sorted by start; `starts`
    is its start column (bisect) and `maxdur` the longest mark, so the candidate
    window is exact, not a scan."""
    if t1 - t0 < CONF_MIN_WORD_DUR:
        return False, f"tile {t1 - t0:.2f}s — too short to be spoken"
    lo = bisect.bisect_left(starts, t0 + CONF_STT_MIN_OVERLAP - maxdur)
    hi = bisect.bisect_right(starts, t1 - CONF_STT_MIN_OVERLAP)
    ov = [m for m in marks[lo:hi] if min(m[2], t1) - max(m[1], t0) > CONF_STT_MIN_OVERLAP]
    if len(ov) != 1:
        return False, f"spans {len(ov)} STT word{'' if len(ov) == 1 else 's'} (tile says 1)"
    mw, ms, me = ov[0]
    if _norm_w(mw) != _norm_w(w):
        return False, f'STT hears "{mw}" not "{_norm_w(w)}"'
    iou = (min(me, t1) - max(ms, t0)) / (me - ms)
    if iou < CONF_STT_MIN_IOU:
        return False, f"STT word only {round(iou * 100)}% inside the tile"
    return True, None


def enrich(wav, transcript, use_cache=True, progress=False, new_sound=None):
    """richer transcript dict from a Descript transcript dict (+ its audio). Scales to
    multi-hour audio (chunked) and caches by (audio, transcript, algo) hash — a re-run
    on unchanged inputs is instant."""
    words = transcript["words"]
    cp = os.path.join(CACHE, _cache_key(wav, words) + ".json")
    if use_cache and _touched(cp):
        out = json.load(open(cp)); out["_cached"] = True
        return out
    tiles = tile_file(wav, words, progress=progress, use_cache=use_cache, new_sound=new_sound)
    # EDGE FREEDOM (structural): each word's start/end kind is its neighbour tile's kind —
    # silence/noise/clip ⇒ that side is FREE (a real pause); `word` ⇒ EMBEDDED (abuts the
    # neighbour with no pause). Pairs with startDb/endDb (the depth of the dip) from tile_file.
    for i, t in enumerate(tiles):
        if t["kind"] != "word":
            continue
        t["startKind"] = tiles[i - 1]["kind"] if i > 0 else "clip"
        t["endKind"] = tiles[i + 1]["kind"] if i + 1 < len(tiles) else "clip"
    # STT AGREEMENT (per word): does the INPUT mark structure corroborate this tile
    # 1-to-1? The marks are the independent opinion (Descript's own STT alignment);
    # the tile is our re-anchoring of it. Computed here so read-time consumers get
    # a verdict instead of re-deriving one (single-word case of TS wordConfidence).
    marks = sorted(_norm(words), key=lambda m: m[1])
    starts = [m[1] for m in marks]
    maxdur = max((m[2] - m[1] for m in marks), default=0.0)
    for t in tiles:
        if t["kind"] != "word":
            continue
        ok, why = _stt_ok(t["w"], t["start"], t["end"], marks, starts, maxdur)
        t["sttOk"] = ok
        if why:
            t["sttWhy"] = why
    rnd = lambda t: round(float(t), 3)
    _free = ("startKind", "endKind", "startDb", "endDb", "sttOk", "sttWhy")
    word = lambda t: {"w": t["w"], "start": rnd(t["start"]), "end": rnd(t["end"]),
                      **{f: t[f] for f in _free if f in t}}
    label = lambda t: {"kind": t["kind"], "w": t["w"], "start": rnd(t["start"]), "end": rnd(t["end"]),
                       **({f: t[f] for f in _free if f in t} if t["kind"] == "word" else {})}
    out = {
        "windowStart": transcript.get("windowStart", 0.0),
        "words": [word(t) for t in tiles if t["kind"] == "word"],
        "silences": [[rnd(t["start"]), rnd(t["end"])] for t in tiles if t["kind"] == "silence"],
        "noise": [[rnd(t["start"]), rnd(t["end"])] for t in tiles if t["kind"] == "noise"],
        "labels": [label(t) for t in tiles],
    }
    if use_cache:
        _keep(cp, lambda fh: fh.write(json.dumps(out).encode()))
        _sweep()
    return out


def main():
    import argparse
    ap = argparse.ArgumentParser(description="Descript transcript → anchor-corrected richer transcript (words + silences)")
    ap.add_argument("wav", help="source audio (clip or multi-hour track)")
    ap.add_argument("transcript", help="Descript transcript json ({words:[{w,t,e}]})")
    ap.add_argument("-o", "--out", help="output path (default: <transcript>.labels.json)")
    ap.add_argument("--no-cache", action="store_true", help="recompute even if cached")
    ap.add_argument("--new-sound", type=int, help="exit 3, doing nothing, if more chunks than this need their sound measured")
    args = ap.parse_args()
    transcript = json.load(open(args.transcript))
    try:
        out = enrich(args.wav, transcript, use_cache=not args.no_cache, progress=True, new_sound=args.new_sound)
    except NewSound as e:
        print(e, file=sys.stderr)
        sys.exit(3)
    cached = out.pop("_cached", False)
    # what made this file, for its readers (LabelOrigin in lib/labels.ts); the words' hash is the caller's
    out = {"tiler": ALGO_VERSION, "contract": _CONTRACT["version"], "wordsHash": transcript.get("wordsHash"), **out}
    dst = args.out or os.path.splitext(args.transcript)[0] + ".labels.json"
    json.dump(out, open(dst, "w"), indent=2)
    tag = " (cached)" if cached else ""
    print(f"wrote {dst}{tag}  ({len(out['words'])} words, {len(out['silences'])} silences, {len(out['noise'])} noise)")


if __name__ == "__main__":
    main()
