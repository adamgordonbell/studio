#!/usr/bin/env python3
"""Logical-segment tooling: export a dots-transcript, and check a /-segmented
version of it. Sibling to paragraph_stats.py — same "run stats, loop to ✓"
contract, but for audio thought-segments instead of prose paragraphs.

A dots-transcript renders each inter-word silence as a run of dots (length ∝
pause), so an LLM can see *where* the pauses are and *how long*:

    So I open the laptop .. and I check the logs ......... turns out it was DNS ...

The LLM inserts boundaries at end-of-thought points, committing to what it
hears — TWO kinds:

  /  BREATH boundary   — a thought-end that lands on real silence. A safe audio
                         cut point (you can splice here).
  |  ZERO-PAUSE marker — a thought-end with no silence behind it (speaker ran
                         straight on). A semantic boundary the audio-gate must
                         NOT cut at — it marks the thought without a seam.

This script is the mechanical gate that keeps it honest. Four checks:

  1. WORD INTEGRITY  — strip `/`, `|`, dots; the remaining words must equal the
     source word-for-word. No dropped words, no added words, no reordering,
     no paraphrase. Hard fail.
  2. BOUNDARY↔TAPE   — cross-validate each marker against the actual gap, BOTH
     ways: a `/` on a sub-FLOOR gap is MISPLACED (claimed a pause that isn't
     there — make it `|` or move it); a `|` on a >= HIGH gap SHOULD BE `/`
     (there's a clear breath — use the breath marker). This is the "only a
     pause at the end of a thought" discipline: the LLM judges the thought, the
     tape judges the pause, and the two must agree on the marker.
  3. SEGMENT SANITY  — flag over-long segments (a missed boundary) and runs of
     tiny segments (over-split), so the agent has a convergence signal.
  4. ZERO-PAUSE RATIO — soft-flag if `|` markers dominate; the tape should carry
     most boundaries, semantic-only ones are the exception.

Each emitted segment records how it ENDS: {start, end, n, endGap, endKind}
where endKind is "breath" | "zero" | null (last segment). The audio-gate reads
endKind to decide whether a boundary is a reachable seam.

Usage:
  segment_stats.py export <clip.json>                 # print dots-transcript
  segment_stats.py check  <clip.json> <segmented.txt> # gate + ranges
"""
import json, re, sys, difflib

FLOOR = 0.25        # s — a `/` (breath) boundary needs at least this gap
HIGH = 0.50         # s — a `|` (zero-pause) marker on a gap this big is really a breath
ZERO_RATIO = 0.40   # soft-flag if > this fraction of boundaries are zero-pause
DOT_UNIT = 0.12     # s per dot when rendering
DOT_MIN = 0.18      # s — gaps shorter than this render as a plain space
MAX_WORDS = 60      # segment longer than this => likely a missed boundary
MIN_WORDS = 4       # segments shorter than this, in a run, => over-split
SHORT_RUN = 3       # this many consecutive sub-MIN segments => flag


def load(path):
    """Accept either a Descript transcript ({words:[{w,t,e}]}) or a tile
    labels file ({words:[{w,start,end}]}) — normalize both to w/t/e so the
    segmenter runs directly off whichever the pipeline has on hand."""
    words = json.load(open(path))["words"]
    return [{"w": x["w"],
             "t": x["t"] if "t" in x else x["start"],
             "e": x["e"] if "e" in x else x["end"]}
            for x in words]


def gap(words, i):
    """Silence (s) between word i and word i+1."""
    return words[i + 1]["t"] - words[i]["e"]


def dots(g):
    if g < DOT_MIN:
        return " "
    return " " + ("." * max(1, round(g / DOT_UNIT))) + " "


def export(words, wrap=14):
    """Dots-transcript, wrapped one phrase per line so an agent can chunk-walk a
    long track with line-based Read/Edit (like sentence-fix). Newlines are just
    whitespace to the checker's tokenizer, so wrapping never changes content.
    A line breaks after >= `wrap` words, but only at a real pause (a dot-run), so
    lines stay phrase-aligned and no line ever splits a dot-run."""
    line, lines = [], []
    for i, x in enumerate(words):
        line.append(x["w"])
        g = gap(words, i) if i < len(words) - 1 else 9
        d = dots(g)
        if len(line) >= wrap and d != " ":     # long enough AND sitting on a pause
            lines.append(" ".join(line) + " " + d.strip())
            line = []
        elif i < len(words) - 1:
            line.append(d.strip() or "")
    if line:
        lines.append(" ".join(w for w in line if w))
    return re.sub(r"[ ]+", " ", "\n".join(lines)).strip()


def tokenize(s):
    """Words only: drop both boundary markers and dot-runs, split on space."""
    s = re.sub(r"[/|]", " ", s)
    s = re.sub(r"\.{2,}", " ", s)
    return re.sub(r"\s+", " ", s).strip().split()


def check(words, segmented):
    src = [w["w"] for w in words]
    got = tokenize(segmented)
    issues = []

    # ---- Check 1: word integrity (no drops, no adds, no reorder) ----
    if got != src:
        sm = difflib.SequenceMatcher(a=src, b=got, autojunk=False)
        dropped, added = [], []
        for tag, i1, i2, j1, j2 in sm.get_opcodes():
            if tag in ("delete", "replace"):
                dropped += [(i1 + k, src[i1 + k]) for k in range(i2 - i1)]
            if tag in ("insert", "replace"):
                added += [got[j1 + k] for k in range(j2 - j1)]
        issues.append(
            f"[!WORD INTEGRITY] src={len(src)} out={len(got)} "
            f"dropped={len(dropped)} added={len(added)}"
        )
        for idx, w in dropped[:8]:
            issues.append(f"    dropped @src#{idx}: {w!r}")
        for w in added[:8]:
            issues.append(f"    added: {w!r}")
        # can't align boundaries when integrity is broken — stop here
        return issues, None

    # integrity OK => output tokens map 1:1 to source words. A marker between
    # output token k and k+1 sits in the gap after source word k.
    bounds = []            # (source word index, glyph)
    tok = 0
    for piece in re.split(r"([/|])", segmented):
        if piece in ("/", "|"):
            bounds.append((tok - 1, piece))
        else:
            tok += len(tokenize(piece))
    bounds = [(b, g) for (b, g) in bounds if 0 <= b < len(src) - 1]

    # ---- Check 2: boundary <-> tape, cross-validated both ways ----
    kind_of = {}           # source word index -> "breath" | "zero"
    for b, glyph in bounds:
        g = gap(words, b)
        if glyph == "/":
            kind_of[b] = "breath"
            if g < FLOOR:
                issues.append(
                    f"[!MISPLACED /] breath boundary after {src[b]!r} "
                    f"(word#{b}) sits on {g:.2f}s < {FLOOR}s — no pause here. "
                    f"Make it `|` (zero-pause) or move it to a real breath."
                )
        else:  # "|"
            kind_of[b] = "zero"
            if g >= HIGH:
                issues.append(
                    f"[!SHOULD BE /] zero-pause marker after {src[b]!r} "
                    f"(word#{b}) sits on {g:.2f}s >= {HIGH}s — that's a real "
                    f"breath. Use `/`."
                )

    # ---- Check 4: zero-pause ratio (soft) ----
    if bounds:
        zeros = sum(1 for _, g in bounds if g == "|")
        if zeros / len(bounds) > ZERO_RATIO:
            issues.append(
                f"[!ZERO-PAUSE RATIO] {zeros}/{len(bounds)} boundaries are "
                f"zero-pause (> {ZERO_RATIO:.0%}) — the tape should carry most "
                f"segment ends; are some of these really breaths?"
            )

    # ---- build segments ----
    cuts = sorted(kind_of)
    segs, start = [], 0
    for b in cuts:
        segs.append((start, b, kind_of[b]))
        start = b + 1
    segs.append((start, len(src) - 1, None))   # last segment: track end

    # ---- Check 3: segment sanity ----
    run = 0
    for (s, e, _k) in segs:
        n = e - s + 1
        if n > MAX_WORDS:
            issues.append(
                f"[!OVER-LONG] {n}w segment @{words[s]['t']:.1f}s "
                f"({' '.join(src[s:s+6])} …) — missed boundary?"
            )
        run = run + 1 if n < MIN_WORDS else 0
        if run >= SHORT_RUN:
            issues.append(
                f"[!OVER-SPLIT] {run} tiny segments in a row near "
                f"{words[s]['t']:.1f}s"
            )

    ranges = [
        {"start": round(words[s]["t"], 3), "end": round(words[e]["e"], 3),
         "n": e - s + 1,
         "endGap": (round(gap(words, e), 3) if k else None),
         "endKind": k}
        for (s, e, k) in segs
    ]
    return issues, ranges


def main():
    if len(sys.argv) < 3:
        print(__doc__)
        sys.exit(2)
    cmd, clip = sys.argv[1], sys.argv[2]
    words = load(clip)
    if cmd == "export":
        # export <clip.json> [out.dots] — write to file if given, else stdout
        text = export(words)
        if len(sys.argv) > 3:
            open(sys.argv[3], "w").write(text + "\n")
            print(f"wrote {sys.argv[3]} ({text.count(chr(10)) + 1} lines)")
        else:
            print(text)
    elif cmd == "check":
        issues, ranges = check(words, open(sys.argv[3]).read())
        if issues:
            print("\n".join(issues))
            print(f"\n✗ {len(issues)} issue(s)")
            sys.exit(1)
        print(f"✓ {len(ranges)} logical segments, all checks pass")
        print(json.dumps(ranges, indent=1))
    elif cmd == "finalize":
        # finalize <clip.json> <work.dots> <out.segments.json>
        # gate, then on ✓ write the ranges as the deliverable. Non-zero exit if
        # the work file isn't clean yet (so a pipeline won't finalize a bad run).
        issues, ranges = check(words, open(sys.argv[3]).read())
        if issues:
            print("\n".join(issues))
            print(f"\n✗ not final — {len(issues)} issue(s) remain")
            sys.exit(1)
        json.dump(ranges, open(sys.argv[4], "w"), indent=1)
        b = sum(1 for r in ranges if r["endKind"] == "breath")
        z = sum(1 for r in ranges if r["endKind"] == "zero")
        print(f"✓ wrote {sys.argv[4]}: {len(ranges)} segments ({b} breath, {z} zero)")
    else:
        print(__doc__)
        sys.exit(2)


if __name__ == "__main__":
    main()
