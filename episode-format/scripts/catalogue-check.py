#!/usr/bin/env python3
"""Parse a back catalogue of episodes and check that writing it back is stable.

    uv run python scripts/catalogue-check.py EPISODES_DIR
    uv run python scripts/catalogue-check.py EPISODES_DIR --first 10 --last 20

EPISODES_DIR holds one directory per episode, named by number (`012/`). For
every episode directory in the range it takes transcript.md,
transcript_with_times.md and the highest-numbered draftN.md, and checks:

  parse    the document parser reads the file
  stable   write -> re-read -> write gives the same text as the first write

Exit status is 1 if any file fails to parse or is not stable.
"""

import argparse
import logging
import re
import sys
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import List, Optional, Tuple

from episode_format import paragraph_parser as pp

DRAFT_RE = re.compile(r"^draft(\d+)\.md$")


def catalogue_files(writing: Path, first: int, last: Optional[int]) -> List[Path]:
    files: List[Path] = []
    numbered = sorted(d for d in writing.iterdir() if d.is_dir() and d.name.isdigit())
    for d in numbered:
        if int(d.name) < first or (last is not None and int(d.name) > last):
            continue
        for name in ("transcript.md", "transcript_with_times.md"):
            if (d / name).is_file():
                files.append(d / name)
        drafts = [(int(m.group(1)), p) for p in d.iterdir() if (m := DRAFT_RE.match(p.name))]
        if drafts:
            files.append(max(drafts)[1])
    return files


def first_difference(a: str, b: str) -> str:
    la, lb = a.split("\n"), b.split("\n")
    for i, (x, y) in enumerate(zip(la, lb), 1):
        if x != y:
            return f"output line {i}: {x[:70]!r} -> {y[:70]!r}"
    return f"line count {len(la)} -> {len(lb)}"


def check(path: Path) -> Tuple[Path, str, Optional[str]]:
    """Returns (path, status, detail); status is ok, unstable or parse-error."""
    logging.disable(logging.CRITICAL)  # a failed parse logs the whole input
    try:
        once = pp.document_from_str(path.read_text()).raw_string()
    except Exception as e:  # lark raises several types
        return path, "parse-error", " ".join(str(e).split())[:200]
    try:
        twice = pp.document_from_str(once).raw_string()
    except Exception as e:
        return path, "unstable", "written text does not re-parse: " + " ".join(str(e).split())[:160]
    if once != twice:
        return path, "unstable", first_difference(once, twice)
    return path, "ok", None


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("writing_dir", type=Path)
    ap.add_argument("--first", type=int, default=0, help="lowest episode number (default: all)")
    ap.add_argument("--last", type=int, default=None, help="highest episode number (default: all)")
    args = ap.parse_args()

    files = catalogue_files(args.writing_dir, args.first, args.last)
    if not files:
        print(f"no episode files under {args.writing_dir}", file=sys.stderr)
        return 1
    with ProcessPoolExecutor() as pool:
        results = list(pool.map(check, files))

    bad = [r for r in results if r[1] != "ok"]
    for path, status, detail in results:
        rel = path.relative_to(args.writing_dir)
        print(f"{status:12} {rel}" + (f"  {detail}" if detail else ""))
    parsed = sum(1 for r in results if r[1] != "parse-error")
    stable = sum(1 for r in results if r[1] == "ok")
    print(f"\n{len(results)} files: {parsed} parse, {len(results) - parsed} do not; "
          f"{stable} stable, {parsed - stable} parse but are not stable")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
