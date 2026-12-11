#!/usr/bin/env python3
"""segment_fill.py — the headless, productized logical-segment step.

Runs the logical-segment agent over a track and merges the coarse thought-group
ranges into a tile labels file as `logicalSegments`. This is the `claude -p`
version of the logical-segment SKILL: it exports the dots-transcript, shells a
headless agent (tools locked to Read/Edit/Bash — so it can't delegate) to
chunk-walk and insert markers, loops segment_stats.py to ✓, then finalizes.

  segment_fill.py <labels.json>                 # segment; merge into the same file
  segment_fill.py <labels.json> --words <t.json># take word times from a separate json

Checkpoint/resume: the `.segments.dots` work file is colocated next to the
labels file and IS the checkpoint. If the agent dies mid-run, just re-invoke —
the partially-marked file persists and the agent resumes from it.
"""
import argparse, json, os, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
STATS = os.path.join(HERE, "segment_stats.py")
SKILL = os.path.abspath(os.path.join(HERE, "..", "..", ".claude", "skills",
                                     "logical-segment", "SKILL.md"))
MAX_ATTEMPTS = 4


def sh(*a):
    return subprocess.run(a, capture_output=True, text=True)


def check(words_json, work):
    r = sh("python3", STATS, "check", words_json, work)
    return r.returncode == 0, r.stdout


def agent_prompt(words_json, work):
    return f"""Insert logical-thought boundary markers into a transcript file. \
Do ALL the work yourself with only Read/Edit/Bash. Do NOT use the Agent tool; \
do NOT delegate — you do every edit yourself.

Read the skill first, and follow it exactly (mechanic, markers, and the \
Coarse-vs-over-split rule): {SKILL}

Working file (edit in place): {work}
Checker (run from {HERE}):
  python3 {STATS} check {words_json} {work}

Process: walk the file in ~100-line chunks (Read 1-100, insert `/`/`|` with \
Edit, then 101-200, ... to the end). Some of the file may ALREADY have markers \
from a previous run — that's a resume; continue from the first unmarked chunk. \
Then run the checker; apply every `[!...]` fix it names and re-run; loop until \
it prints `✓`. Every edit is a pure insertion of one marker — never change, \
add, drop, or reorder a word, never remove a dot. Do not stop before `✓`."""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("labels", help="tile labels json to merge logicalSegments into")
    ap.add_argument("--words", help="json to read word times from (default: labels itself)")
    ap.add_argument("--fresh", action="store_true", help="ignore any existing .dots work file")
    ap.add_argument("--version", help="stamp labels.logicalSegmentsVersion for the freshness guard")
    ap.add_argument("--model", default="sonnet",
                    help="model for the agent pass (default: sonnet — proven adequate; "
                         "opus is overkill for this mechanical, checker-gated walk)")
    args = ap.parse_args()

    words_json = args.words or args.labels
    stem = os.path.splitext(args.labels)[0]
    work = stem + ".segments.dots"
    segout = stem + ".segments.json"

    if args.fresh and os.path.exists(work):
        os.remove(work)
    if not os.path.exists(work):
        r = sh("python3", STATS, "export", words_json, work)
        print(r.stdout.strip())

    ok, out = check(words_json, work)
    for attempt in range(1, MAX_ATTEMPTS + 1):
        if ok:
            break
        print(f"[segment_fill] agent pass {attempt}/{MAX_ATTEMPTS} …", flush=True)
        subprocess.run(["claude", "-p", agent_prompt(words_json, work),
                        "--model", args.model,
                        "--allowedTools", "Read", "Edit", "Bash",
                        "--dangerously-skip-permissions"])
        ok, out = check(words_json, work)

    if not ok:
        print(out)
        print(f"[segment_fill] did NOT converge after {MAX_ATTEMPTS} passes — "
              f"work file left at {work} for resume/inspection", file=sys.stderr)
        sys.exit(1)

    sh("python3", STATS, "finalize", words_json, work, segout)
    ranges = json.load(open(segout))
    labels = json.load(open(args.labels))
    labels["logicalSegments"] = ranges
    if args.version:
        labels["logicalSegmentsVersion"] = args.version
    json.dump(labels, open(args.labels, "w"), indent=2)
    b = sum(1 for r in ranges if r["endKind"] == "breath")
    z = sum(1 for r in ranges if r["endKind"] == "zero")
    print(f"[segment_fill] ✓ merged {len(ranges)} logicalSegments "
          f"({b} breath, {z} zero) into {args.labels}")


if __name__ == "__main__":
    main()
