"""The formatter for a draft or tape transcript: a gofmt for drafts.

A draft is a flat run of blocks: headings (`# Arc`, `## Section (E)`), speaker
turns one to a line (`> sam: ...`), HTML comments, and narration lines. The
canonical form has every block on its own line, exactly one blank line between
blocks, no blank lines at the start or end, and no trailing whitespace.

What it guarantees:

  1. Only whitespace changes. The whitespace-separated tokens of the file are
     the same before and after; a mismatch aborts with nothing written. The one
     structural change is a split: a physical line holding several `> speaker:`
     turns, or a heading run together with turns, is cut back apart at the
     block starts.
  2. It is idempotent: formatting the result changes nothing. Checked on every
     run.
  3. It fails loudly. Bytes that do not decode, a collapsed line with a `>`
     that is not a well-formed turn, a broken token invariant or a result that
     is not stable: it says why and exits non-zero without writing.

It works on physical lines and does not go through the document grammar. The
grammar reads a file for its meaning: it drops comments and joins a wrapped
paragraph, so writing a parsed document back is not a whitespace-only change.
And the split it has to make is inside one physical line, which the line
tokenizer reads as a single block. The turn shape here (a space after `>` and
after the colon) is the one the Descript build reads, so a line is cut only
where the build sees a new turn.

Exit codes: 0 already canonical, or formatted; 1 `--check` found changes;
2 file not found; 3 and up, a normalization failure (see above).
"""
import os
import re
import sys
from typing import List, Optional

from episode_format.episode_dir import WRITING_ROOT, active_writing_dir, highest_draft

# A block start at the beginning of a line or after whitespace: a heading
# (`#` to `######`, then a space) or a speaker turn (`> Speaker: `, with a
# space after the `>` and after the colon, as the build reads it).
HEADING_MARK = r"#{1,6}\s"
SPEAKER_MARK = r">\s+\w[\w '\-]*?:\s"
BLOCK_START = re.compile(r"(?:(?<=\s)|^)(" + HEADING_MARK + "|" + SPEAKER_MARK + ")")
# Any `>` at the beginning of a line or after whitespace: a possible turn. A
# collapsed line with one that is not a well-formed turn cannot be split with
# confidence, so it is refused.
BOUNDARY_GT = re.compile(r"(?:(?<=\s)|^)>")


class NormalizeError(Exception):
    """Raised when a line can't be confidently normalized. Carries an exit code."""

    def __init__(self, message, code):
        super().__init__(message)
        self.code = code


def split_physical_line(line):
    """Split one physical line into its constituent block strings.

    A canonical line is a single block and comes back unchanged (just stripped of
    surrounding whitespace). A collapsed line — multiple `> speaker:` turns, or a
    heading jammed in front of turns — is cut at each block-start boundary. Any
    text before the first block-start (orphaned narration) becomes its own block.

    Raises NormalizeError if the line is a collapsed multi-block line that also
    holds a boundary `>` which is NOT a well-formed turn: we then cannot tell
    where that turn's text begins or ends, so normalization is not confident.
    """
    starts = [m.start() for m in BLOCK_START.finditer(line)]
    if len(starts) <= 1:
        return [line.strip()]

    blocks = []
    if starts[0] > 0:
        lead = line[:starts[0]].strip()
        if lead:
            blocks.append(lead)
    for i, s in enumerate(starts):
        end = starts[i + 1] if i + 1 < len(starts) else len(line)
        piece = line[s:end].strip()
        if piece:
            blocks.append(piece)

    # Ambiguity guard: every boundary `>` in a multi-block line must correspond to
    # a turn we actually split on. A leftover means a malformed turn (e.g. a `>`
    # with no `speaker:`), and we can't safely place the cut.
    n_boundary_gt = len(BOUNDARY_GT.findall(line))
    n_turn_starts = sum(1 for m in BLOCK_START.finditer(line) if m.group(1).lstrip().startswith(">"))
    if n_boundary_gt > n_turn_starts:
        raise NormalizeError(
            f"ambiguous collapsed line: {n_boundary_gt} '>' turn markers but only "
            f"{n_turn_starts} well-formed `>␣Speaker:␣` turns — cannot place the split "
            f"confidently:\n    {line.strip()[:200]}",
            code=6,
        )
    return blocks


def tokens(text):
    """The whitespace-delimited tokens of a string — the content invariant."""
    return text.split()


def normalize(text):
    """Return the canonical form of the draft text. Pure; raises NormalizeError."""
    blocks = []
    for raw in text.split("\n"):
        line = raw.rstrip()
        if not line.strip():
            continue  # blank lines are re-derived between blocks
        blocks.extend(split_physical_line(line))
    result = "\n\n".join(blocks)
    return result + "\n" if result else ""


def format_text(text):
    """Normalize with the gofmt guards: token invariant + idempotency. Raises on failure."""
    out = normalize(text)
    if tokens(out) != tokens(text):
        raise NormalizeError(
            "token invariant violated — the non-whitespace content changed during "
            "formatting (this is a bug or genuinely un-normalizable input); refusing to write.",
            code=4,
        )
    if normalize(out) != out:
        raise NormalizeError(
            "result is not idempotent — formatting it again would change it; refusing to write.",
            code=5,
        )
    return out


def read_draft(path):
    try:
        with open(path, "rb") as fh:
            raw = fh.read()
    except OSError as e:
        raise NormalizeError(f"cannot read {path}: {e}", code=2)
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError as e:
        raise NormalizeError(f"{path} is not valid UTF-8, cannot normalize confidently: {e}", code=3)


def run(file: Optional[str] = None, check: bool = False, to_stdout: bool = False,
        quiet: bool = False, prog: str = "episode-format draft") -> int:
    """Format file in place (or report, or print), with the exit codes above.
    With no file: the highest draft of the newest episode under ./writing."""
    if file:
        candidate = file
    else:
        d = active_writing_dir()
        if not d:
            print(f"No transcript.md found under {WRITING_ROOT}", file=sys.stderr)
            return 2
        candidate = highest_draft(d)

    if not os.path.isfile(candidate):
        print(f"draft not found: {candidate}", file=sys.stderr)
        return 2

    rel = os.path.relpath(candidate)

    try:
        original = read_draft(candidate)
        formatted = format_text(original)
    except NormalizeError as e:
        print(f"FAILED — {rel} could not be formatted:\n  {e}", file=sys.stderr)
        return e.code

    changed = formatted != original

    if to_stdout:
        sys.stdout.write(formatted)
        return 0

    if check:
        if changed:
            _report_change(original, formatted, rel, quiet, verb="would reformat")
            return 1
        if not quiet:
            print(f"already canonical — {rel}")
        return 0

    if changed:
        with open(candidate, "w", encoding="utf-8") as fh:
            fh.write(formatted)
        _report_change(original, formatted, rel, quiet, verb="formatted")
        if not quiet:
            print(f"  now run: {prog} lint --check legal {rel}")
        return 0

    if not quiet:
        print(f"already canonical — {rel}")
    return 0


def _report_change(original, formatted, rel, quiet, verb):
    o_lines = original.split("\n")
    f_lines = formatted.split("\n")
    o_blank = sum(1 for l in o_lines if not l.strip())
    f_blank = sum(1 for l in f_lines if not l.strip())
    o_trail = sum(1 for l in o_lines if l != l.rstrip() and l.strip())
    o_blocks = sum(1 for l in original.split("\n") if l.strip())
    f_blocks = len([b for b in formatted.split("\n\n") if b.strip()])
    print(f"{verb} — {rel}")
    if not quiet:
        print(f"  blank lines: {o_blank} -> {f_blank} ({f_blank - o_blank:+d})")
        if o_trail:
            print(f"  trailing-whitespace lines cleaned: {o_trail}")
        if f_blocks != o_blocks:
            print(f"  physical lines split into blocks: {o_blocks} -> {f_blocks} "
                  f"({f_blocks - o_blocks:+d})")
