"""find_tile_misses.py — tile-vs-STT conflicts (candidate golden cases).

Two modes, both cross-checking the label tiling against Descript's STT words.

Coverage (default): any transcript word whose interval is mostly NOT covered
by word tiles is a word the tiler classified as silence/noise.
Quiet fillers ("like", "yeah", soft sentence leads) are the known weak class —
On one episode: two ear-confirmed cases where the build's start-snap trusted the tile
and cut over a real (soft) "like" (played 16%/5%).

These mislabels are latent until a cut or the silence pass lands on them, so
run this after tiling a new project to (a) triage the worst cases by ear in
FST and (b) harvest clips for the golden set ($SNAP_EVAL_DIR +
golden/*.json — see eval_bounds.py; label with label_ui.py).

Disagreement (--disagree): for words BOTH systems place, rank by how far the
covering word-tile's run-edge boundary sits from Descript's mark. Where the
two refiners agree, a golden label mostly confirms; where they diverge one is
provably wrong and the label adjudicates — the highest-information spots to
hand-label (rule adopted 2026-07-06). Only run-outer edges are scored: an
STT word whose start abuts the previous word inside one tile has no tile
boundary of its own to disagree with.

Usage:
  python/.venv/bin/python python/find_tile_misses.py [--labels-dir .labels]
      [--min-cov 0.5] [--min-dur 0.0] [--track host]
      [--disagree] [--min-shift 0.12] [--top 40]

Caveat (coverage mode): low coverage conflates (1) tile boundaries offset from STT times
(often the STT being early — benign) and (2) genuinely swallowed words.
cov≈0 with dur>0.15s is the interesting bucket; confirm by ear before
promoting to golden.
"""
import argparse, bisect, glob, json, os

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_LABELS = os.path.join(os.path.dirname(HERE), ".labels")


def coverage_fn(tiles):
    wtiles = sorted((t["start"], t["end"]) for t in tiles if t["kind"] == "word")
    starts = [s for s, _ in wtiles]

    def coverage(t0, t1):
        cov = 0.0
        j = max(0, bisect.bisect_left(starts, t0) - 2)
        i = bisect.bisect_right(starts, t1) - 1
        for s, e in wtiles[j : i + 2]:
            lo, hi = max(s, t0), min(e, t1)
            if hi > lo:
                cov += hi - lo
        return cov / max(1e-9, t1 - t0)

    return coverage


def disagreements(tiles, words, min_shift):
    """Run-edge tile boundary vs Descript mark, for words both systems place.

    A word whose STT interval starts a tile-run scores start disagreement
    (tile.start - w.t); one that ends a run scores end disagreement. Words
    interior to a multi-word tile have no boundary of their own — skipped."""
    wtiles = sorted(((t["start"], t["end"]) for t in tiles if t["kind"] == "word"))
    out = []
    for k, w in enumerate(words):
        c = (w["t"] + w["e"]) / 2
        tile = next(((s, e) for s, e in wtiles if s <= c <= e), None)
        if tile is None:
            continue  # coverage mode's territory
        s, e = tile
        prev_in = k > 0 and s <= (words[k - 1]["t"] + words[k - 1]["e"]) / 2 <= e
        next_in = k + 1 < len(words) and s <= (words[k + 1]["t"] + words[k + 1]["e"]) / 2 <= e
        for side, edge, mark, interior in (("start", s, w["t"], prev_in), ("end", e, w["e"], next_in)):
            d = edge - mark
            if not interior and abs(d) >= min_shift:
                ctx = " ".join(x["w"] for x in words[max(0, k - 4) : k + 5])
                out.append({"w": w["w"], "side": side, "shift": round(d, 3),
                            "t0": w["t"], "t1": w["e"], "tile": [s, e], "ctx": ctx})
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--labels-dir", default=DEFAULT_LABELS)
    ap.add_argument("--min-cov", type=float, default=0.5, help="flag words below this word-tile coverage")
    ap.add_argument("--min-dur", type=float, default=0.0, help="ignore words shorter than this (s)")
    ap.add_argument("--track", default=None, help="only this track slug")
    ap.add_argument("--json", default=None, help="also write results here")
    ap.add_argument("--disagree", action="store_true", help="rank tile-vs-Descript boundary disagreements instead")
    ap.add_argument("--min-shift", type=float, default=0.12, help="disagree mode: min |tile edge - mark| (s)")
    ap.add_argument("--top", type=int, default=40, help="disagree mode: show the worst N per track")
    args = ap.parse_args()

    out = []
    for lf in sorted(glob.glob(os.path.join(args.labels_dir, "*.labels.json"))):
        slug = os.path.basename(lf).replace(".labels.json", "")
        if args.track and slug != args.track:
            continue
        tf = os.path.join(args.labels_dir, f"{slug}.transcript.json")
        if not os.path.exists(tf):
            print(f"-- {slug}: no transcript file, skipped")
            continue
        tiles = json.load(open(lf))
        tiles = tiles if isinstance(tiles, list) else tiles.get("labels") or tiles.get("tiles")
        words = json.load(open(tf))["words"]
        if args.disagree:
            dis = sorted(disagreements(tiles, words, args.min_shift), key=lambda d: -abs(d["shift"]))[: args.top]
            print(f"== {slug}: worst {len(dis)} run-edge disagreements ≥{args.min_shift}s")
            for d in dis:
                print(f"   {d['w']!r:14s} {d['side']:5s} {d['shift']:+6.3f}s  stt {d['t0']:9.2f}-{d['t1']:9.2f}"
                      f"  tile {d['tile'][0]:9.2f}-{d['tile'][1]:9.2f}  …{d['ctx']}…")
            out.extend(dict(d, track=slug) for d in dis)
            continue
        coverage = coverage_fn(tiles)
        flagged = []
        for k, w in enumerate(words):
            dur = w["e"] - w["t"]
            if dur < args.min_dur:
                continue
            c = coverage(w["t"], w["e"])
            if c < args.min_cov:
                ctx = " ".join(x["w"] for x in words[max(0, k - 4) : k + 5])
                flagged.append({"track": slug, "w": w["w"], "t0": w["t"], "t1": w["e"], "cov": round(c, 2), "ctx": ctx})
        print(f"== {slug}: {len(flagged)}/{len(words)} words below cov {args.min_cov}")
        for f in flagged:
            print(f"   {f['w']!r:14s} {f['t0']:9.2f}-{f['t1']:9.2f} cov={f['cov']:4.0%}  …{f['ctx']}…")
        out.extend(flagged)
    if args.json:
        json.dump(out, open(args.json, "w"), indent=1)
        print(f"wrote {len(out)} → {args.json}")


if __name__ == "__main__":
    main()
