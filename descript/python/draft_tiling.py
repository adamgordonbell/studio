"""Draft valley-tilings for the golden clips — a starting point to hand-tune in the labeler.

Takes each golden clip's Descript marks + audio, runs the base tiler (tile_full), then
applies the refinement we agreed on:

  * A `silence` span is only REAL silence if its energy actually reaches the floor for a
    sustained stretch (relative silence — speech has huge dynamic range, so "below the
    floor-relative free line", not an absolute level). Tighten it to that quiet stretch;
    the on/off slopes belong to the neighbouring words.
  * A `silence` (or noise) span that never reaches the floor is NOT a pause — it's
    run-together speech (e.g. the trailing /s/ of "It's" running into "uh"). DISSOLVE it
    into a single word->word boundary at the valley, biased toward the next word's onset
    so trailing consonants stay with the word that owns them.

Output per clip -> golden/.drafts/<clip>.json in the golden schema (words[], silences[]),
plus a `freedom` list (per interior boundary: time + depth dB above floor + free flag),
so the labeler can load it, show the dB readout, and you fine-tune against ground truth.

The eval set is not in the repo: --dir <clips dir> or SNAP_EVAL_DIR (python/README.md).

  python/.venv/bin/python python/draft_tiling.py --dir <clips>            # all golden clips
  python/.venv/bin/python python/draft_tiling.py --dir <clips> <clip-name>
"""
import argparse, os, sys, glob, json
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))

sys.path.insert(0, HERE)
import snap_eval

# Set by main() from --dir / SNAP_EVAL_DIR (snap_eval.resolve).
FIX = GOLD = DRAFTS = None
from label import frame_rms, load_mono, HZ
from tile import tile_full, features, refine_edges

THR = 6.0            # free line: dB above floor at/under which an edge is "free" (a real pause)
MIN_PAUSE = 0.06     # a floor-touching stretch must last this long to count as a real pause


def _db(rms, floor):
    return 20.0 * np.log10(np.maximum(rms, 1e-6) / floor)


def _longest_below(db_span, thr):
    """longest contiguous run of frames <= thr in db_span -> (lo_idx, hi_idx) or None."""
    best = None; run_start = None
    for i, v in enumerate(list(db_span) + [thr + 1e9]):     # sentinel flushes a trailing run
        if v <= thr:
            if run_start is None:
                run_start = i
        else:
            if run_start is not None:
                if best is None or (i - run_start) > (best[1] - best[0]):
                    best = (run_start, i)
                run_start = None
    return best


def draft_clip(stem):
    wav = os.path.join(FIX, stem + ".wav")
    sp = os.path.join(FIX, stem + ".json")
    if not (os.path.isfile(wav) and os.path.isfile(sp)):
        return None
    marks = json.load(open(sp))["words"]
    words_in = [(w["w"], w["t"], w["e"]) for w in marks]
    x, sr = load_mono(wav)
    rms, vad, flat = features(x, sr)
    floor = max(float(np.percentile(rms, 20)) * 1.5, 1e-4)
    db = _db(rms, floor)
    dur = len(x) / sr
    segs = tile_full(words_in, rms, vad, flat)               # ordered, continuous word|silence|noise

    def depth(t, left_kind="word", right_kind="word"):
        # measure the cut level on the QUIET side, so a word's own onset/offset doesn't
        # inflate it: into the silence for word<->silence edges, at the valley for word<->word.
        if left_kind == "silence" and right_kind == "word":      # entering a word: look back into the gap
            lo, hi = int((t - 0.045) * HZ), int(t * HZ)
        elif left_kind == "word" and right_kind == "silence":    # leaving a word: look forward into the gap
            lo, hi = int(t * HZ), int((t + 0.045) * HZ)
        else:                                                    # word<->word: the valley itself
            lo, hi = int((t - 0.025) * HZ), int((t + 0.025) * HZ)
        seg = db[max(0, lo):max(hi, lo + 1)]
        return float(seg.min()) if len(seg) else float(db[min(len(db) - 1, max(0, int(t * HZ)))])

    # refine_edges owns the whole refinement now: run-together "silence" → word↔word
    # boundary at the valley, and real-pause edges walked out to the floor (soft
    # attack/release). Same call the producer makes, so draft == producer == golden.
    tiles = refine_edges([dict(kind=s["kind"], w=s.get("w", ""), start=s["start"], end=s["end"])
                          for s in segs], x, sr)
    words = [{"w": s["w"], "start": round(s["start"], 3), "end": round(s["end"], 3), "status": "ok"}
             for s in tiles if s["kind"] == "word"]
    silences = [[round(s["start"], 3), round(s["end"], 3)] for s in tiles if s["kind"] == "silence"]

    # per interior boundary: depth + free flag (the freedom readout for the labeler)
    freedom = []
    for j in range(len(tiles) - 1):
        t = round(tiles[j]["end"], 3)
        kinds = (tiles[j]["kind"], tiles[j + 1]["kind"])
        d = round(depth(t, kinds[0], kinds[1]), 1)
        freedom.append({"t": t, "depth": d, "free": d <= THR, "between": kinds})

    return {"audio": stem, "labeled_by": "draft:valley", "words": words,
            "silences": silences, "phrases": [], "freedom": freedom, "floor": floor}


def main():
    global FIX, GOLD, DRAFTS
    ap = argparse.ArgumentParser(description="Draft valley-tilings for the golden clips.")
    snap_eval.add_dir_arg(ap)
    ap.add_argument("clips", nargs="*", help="clip names (default: every golden clip)")
    args = ap.parse_args()
    FIX, GOLD = snap_eval.resolve(args.dir)
    DRAFTS = os.path.join(GOLD, ".drafts")
    os.makedirs(DRAFTS, exist_ok=True)
    if args.clips:
        stems = args.clips
    else:
        stems = sorted(os.path.basename(p)[:-5] for p in glob.glob(os.path.join(GOLD, "*.json"))
                       if not os.path.basename(p).startswith("."))
    n = 0
    for stem in stems:
        d = draft_clip(stem)
        if d is None:
            print(f"  skip {stem} (missing wav/marks)")
            continue
        json.dump(d, open(os.path.join(DRAFTS, stem + ".json"), "w"), indent=2)
        nfree = sum(1 for f in d["freedom"] if f["free"])
        print(f"  {stem:22s} {len(d['words'])}w {len(d['silences'])}sil  "
              f"{nfree}/{len(d['freedom'])} boundaries free")
        n += 1
    print(f"\nwrote {n} draft(s) to {DRAFTS}")


if __name__ == "__main__":
    main()
