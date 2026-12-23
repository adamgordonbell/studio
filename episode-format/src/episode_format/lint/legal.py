"""Check that every tape line of a draft is a legal cut of the recording.

A legal cut drops whole lines, deletes a span inside a line (`~~struck~~`, or
just taken out), splits a line, joins kept pieces with ` ... `, or reorders
lines. It never rewords, smooths or
adds text, punctuation included. So every kept piece has to be an exact
substring of a spoken line in the tape transcript, which is the anchor every
draft is held to however many passes deep it is.

Past that hard rule it reports:

- ILLEGAL, out of order: the pieces of a ` ... ` join must run forward in the
  recording. Fails.
- WARN: a join piece under MIN_ELLIPSIS_PIECE_WORDS words, which can match the
  wrong audio. Does not fail.
- WARN: a piece that is out of place. It is in the transcript, but not near
  the pieces around it, or it is there under another speaker. A short piece
  ("Yeah,", "different,") is byte-legal wherever those words occur, so this is
  how a line the recording does not have at that spot gets through. The build
  cannot place it there. Does not fail.
- WARN: a piece that matches the transcript except for letter case. The build
  lowercases every word before matching, so the audio still lands. Does not
  fail.

The draft's tape is what the build matches: the grammar reads the draft, and
each `>` line's kept pieces (pieces.kept_pieces) are checked, as the build
matches them. So a `~~struck~~` span is a cut and each side of it is a piece,
as with a ` ... ` join; a comment inside a line is dropped; a tape line inside
a multi-line comment is not tape and is not checked; a leading `...` is off; a
trailing `{@t}` take anchor is a pin for the build, not tape. A label the
grammar does not read as one (`> Hans (in an email): ...`) leaves the line a
quote with no speaker, its label part of its text, so it fails. The pieces
are cut from the line's own bytes (the tokenizer's text of it, comments out,
the anchor and the grammar's label off; pieces.cut_pieces with no collapsing),
so the comparison stays byte for byte: a doubled space still fails.

The transcript's lines are found with the package's line tokenizer, and the
label taken off with this module's own SPEAKER pattern, which is looser than
the grammar's: real transcripts carry `**Sam:**` and `Sam :`.

Exit code 0 when every edit is legal, 1 on any violation, 2 when a file is
missing.
"""
import os
import re
import sys
from typing import List, Optional, Tuple

from episode_format.episode_dir import default_episode_dir, highest_draft
from episode_format.paragraph_parser import document_from_str
from episode_format.pieces import cut_pieces
from episode_format.token import TokenType, split_anchor, tokenize

BEAT = re.compile(r"\(([A-Z]{1,3})\)")
SPEAKER = re.compile(r"^[A-Za-z][\w .-]*:\s*")
ELLIPSIS_SPLIT = re.compile(r"\s+\.{3,}\s+|\s+…\s+")
MIN_ELLIPSIS_PIECE_WORDS = 3  # the build matcher's own minimum; shorter pieces mis-anchor


def spoken_lines(path: str) -> List[Tuple[int, str]]:
    """Every `>` line of the file as (line number, text after the `>`).

    The tokenizer also reads an indented ` > Sam: text` as a quote line. This
    check never has: such a line is left out here, as it always was."""
    with open(path, encoding="utf-8") as fh:
        text = fh.read()
    at_margin = {n for n, line in enumerate(text.split("\n"), 1) if line.startswith(">")}
    return [(t.line_no, t.value) for t in tokenize(text, clean=False)
            if t.token_type == TokenType.QUOTE_LINE and t.value and t.line_no in at_margin]


def draft_tape(text: str) -> List[Tuple[int, str, str, List[str]]]:
    """Every tape line of a draft as the build matches it: (line number, the
    line as written, the speaker lowercased or '', its kept pieces). A quote
    struck out whole has no pieces. A line not at the margin is left out, as
    it always was here (`episode-format lint` reports it)."""
    lines = text.split("\n")
    tokens = {t.line_no: t for t in tokenize(text) if t.token_type in (TokenType.QUOTE_LINE, TokenType.STRUCK_QUOTE_LINE)}
    out = []
    for sec in document_from_str(text).sections:
        for ss in sec.subsections:
            for p in ss.paragraphs:
                tok = tokens.get(p.line_no)
                if p.type != TokenType.QUOTE_LINE or tok is None or lines[p.line_no - 1][:1].isspace():
                    continue
                body = split_anchor(tok.value)[0]
                if p.speaker:
                    name = re.escape(p.speaker)
                    body = re.sub(rf"^(?:\*\*{name}[ \t]*:\*\*|{name}[ \t]*:)[ \t]*", "", body, count=1)
                if tok.token_type == TokenType.STRUCK_QUOTE_LINE:
                    body = "~~" + body  # its opening `~~` was before the `>`
                out.append((p.line_no, lines[p.line_no - 1], (p.speaker or "").lower(),
                            cut_pieces(body, bool(p.speaker), collapse=False)))
    return out


def beat_of(line_text):
    m = BEAT.search(line_text)
    return m.group(1) if m else None


def pieces(text):  # the transcript side
    """The substrings of a candidate line that must each match the transcript:
    drop a trailing `{@t}` take anchor (a pin for the build, not tape), drop
    the 'speaker:' label (not spoken audio; a head-trim starts mid-line),
    drop a leading '... ', split on ' ... ' (the one-paragraph join form)."""
    t = SPEAKER.sub("", split_anchor(text)[0])
    t = re.sub(r"^\.{3,}\s+|^…\s+", "", t)
    return [p.strip() for p in ELLIPSIS_SPLIT.split(t) if p.strip()]


def first_pos(piece, bodies, start_li, start_off):
    """Earliest (line_idx, char_offset) at or after (start_li, start_off) where
    `piece` occurs as a substring, or None if it only occurs before that point.
    Mirrors how the build matcher consumes a ' ... '-join left to right."""
    if start_li < len(bodies):
        i = bodies[start_li].find(piece, start_off)
        if i != -1:
            return (start_li, i)
    for li in range(start_li + 1, len(bodies)):
        i = bodies[li].find(piece)
        if i != -1:
            return (li, i)
    return None


NEAR_WORDS = 60   # how far past the neighbouring piece a piece may sit and still be "there"
NEAR_SLACK = 5    # words of overlap allowed with the neighbour


def _label(text: str) -> str:
    """The speaker label of a line, lowercased; '' when it has none."""
    m = SPEAKER.match(split_anchor(text)[0])
    return m.group(0).rstrip().rstrip(":").strip().lower() if m else ""


def out_of_place(cand, src_texts, src_lower, pinned=frozenset()):
    """Pieces that are in the transcript but not where the draft has them.

    cand: [(lineno, speaker, [pieces])] in draft order. A piece found exactly
    once in the transcript is an anchor: its place is known, and a draft may
    move it anywhere (reordering lines is legal). Every other piece must occur
    within NEAR_WORDS words after the anchor before it or before the anchor
    after it, on a line of its own speaker. An anchor is reported only when its
    one place is another speaker's line.

    pinned: the numbers of the lines that end in a `{@t}`. The pin names the
    place such a line means, wherever its neighbours are, so its pieces are not
    asked to be near them. (The transcript file has no times: whether the pin
    is a place the words are said is the build's and `descript check`'s to say.)

    Returns [(lineno, piece, reason)]."""
    # word index of the start of each transcript line, for distances in words
    starts, n = [], 0
    for body in src_lower:
        starts.append(n)
        n += len(body.split())
    speakers = [_label(t) for t in src_texts]

    def occurrences(piece):
        found = []
        for li, body in enumerate(src_lower):
            i = body.find(piece)
            while i != -1:
                found.append((li, starts[li] + len(body[:i].split())))
                i = body.find(piece, i + 1)
        return found

    flat = []  # (lineno, speaker, piece, occurrences)
    for lineno, who, ps in cand:
        for p in ps:
            occ = occurrences(p.lower())
            if occ:  # a piece that is nowhere is the legal check's to report
                flat.append((lineno, who, p, occ))
    anchor = [o[0] if len(o) == 1 else None for _, _, _, o in flat]

    reports = []
    for k, (lineno, who, p, occ) in enumerate(flat):
        same = lambda li: not who or not speakers[li] or speakers[li] == who  # noqa: E731
        if anchor[k] is not None:
            if not same(anchor[k][0]):
                reports.append((lineno, p, f"the transcript has it as {speakers[anchor[k][0]]}"))
            continue
        if lineno in pinned:
            continue
        width = len(p.split())
        before = next((anchor[j][1] + len(flat[j][2].split()) for j in range(k - 1, -1, -1) if anchor[j]), None)
        after = next((anchor[j][1] for j in range(k + 1, len(flat)) if anchor[j]), None)
        if before is None and after is None:
            continue  # nothing to place it against

        def near(w):
            return ((before is not None and -NEAR_SLACK <= w - before <= NEAR_WORDS)
                    or (after is not None and -NEAR_SLACK <= after - (w + width) <= NEAR_WORDS))

        here = [(li, w) for li, w in occ if near(w)]
        if any(same(li) for li, _ in here):
            continue
        if here:
            reports.append((lineno, p, f"at this spot the transcript has it as {speakers[here[0][0]]}"))
        else:
            reports.append((lineno, p, "the transcript has it only elsewhere"))
    return reports


def run(file: Optional[str] = None, anchor: Optional[str] = None, quiet: bool = False) -> int:
    """Check file against anchor (default: the transcript.md beside it). With
    no file: the highest draft of the folder in EPISODE_FORMAT_EPISODE_DIR."""
    if file:
        candidate = file
        if anchor is None:
            anchor = os.path.join(os.path.dirname(candidate) or ".", "transcript.md")
    else:
        d = default_episode_dir()
        if not d:
            return 2
        candidate = highest_draft(d)
        if anchor is None:
            anchor = os.path.join(d, "transcript.md")

    if not os.path.isfile(candidate):
        print(f"candidate not found: {candidate}", file=sys.stderr)
        return 2
    if not os.path.isfile(anchor):
        print(f"transcript not found: {anchor}", file=sys.stderr)
        return 2

    src_texts = [t for _, t in spoken_lines(anchor)]
    # Pre-strip speaker labels from source once; match against the spoken body.
    src_bodies = [SPEAKER.sub("", t) for t in src_texts]
    # Case-folded mirror, used for the ordering cursor (position is case-independent)
    # and to tell a case-only deviation from a real paraphrase. Guard the rare Unicode
    # char whose lower() changes length, which would desync the offsets.
    src_lower = [s.lower() if len(s.lower()) == len(s) else s for s in src_bodies]

    violations = []
    case_warnings = []
    warnings = []
    reorder_violations = []

    n_lines = 0
    cand = []
    with open(candidate, encoding="utf-8") as fh:
        tape = draft_tape(fh.read())
    for lineno, text, who, ps in tape:
        n_lines += 1
        cand.append((lineno, who, ps))
        for p in ps:
            if not any(p in s for s in src_bodies):
                # Case-only deviation: the matcher lowercases, so this still lands the
                # right audio. Advisory, not a build gate.
                if any(p.lower() in s for s in src_lower):
                    case_warnings.append((lineno, beat_of(text), p))
                else:
                    violations.append((lineno, beat_of(text), p))
        # Multi-piece (' ... '-join) rules:
        if len(ps) > 1:
            cur_li, cur_off = 0, 0
            for p in ps:
                # (a) advisory: a piece under 3 words can anchor to the wrong audio.
                if len(p.split()) < MIN_ELLIPSIS_PIECE_WORDS:
                    warnings.append((lineno, beat_of(text), p))
                # (b) hard: pieces must stay in *recording order*. A ' ... '-join means
                # "kept piece, tape removed, next piece" — forward. If a piece only
                # occurs *before* the running cursor, it's a backward reorder packed
                # into one line, which the matcher can assemble wrong. Reorders must be
                # separate `> Speaker:` blocks. (Plain substring misses are caught above.)
                # Ordering is case-independent (and so is the matcher), so run the
                # cursor case-folded — otherwise a case-only piece finds no position,
                # desyncs the cursor, and mis-reports the pieces after it.
                pos = first_pos(p.lower(), src_lower, cur_li, cur_off)
                if pos is None:
                    if any(p.lower() in s for s in src_lower):
                        reorder_violations.append((lineno, beat_of(text), p))
                    g = first_pos(p.lower(), src_lower, 0, 0)  # advance past its earliest spot
                    if g:
                        cur_li, cur_off = g[0], g[1] + len(p)
                else:
                    cur_li, cur_off = pos[0], pos[1] + len(p)

    pinned = frozenset(lineno for lineno, text, _, _ in tape if split_anchor(text)[1])
    misplaced = out_of_place(cand, src_texts, src_lower, pinned)

    rel = os.path.relpath(candidate)
    anc = os.path.relpath(anchor)

    def print_misplaced():
        if not misplaced or quiet:
            return
        print(f"\nWARN — {len(misplaced)} piece(s) out of place (in the transcript, but not "
              f"near the pieces around them or not under this speaker; the build cannot "
              f"place them here):")
        for lineno, snippet, reason in misplaced:
            short = snippet if len(snippet) <= 70 else snippet[:67] + "..."
            print(f"  line {lineno} {short!r} — {reason}")

    def print_warnings():
        if warnings and not quiet:
            print(f"\nWARN — {len(warnings)} ' ... '-join piece(s) under "
                  f"{MIN_ELLIPSIS_PIECE_WORDS} words (byte-legal, but the matcher may "
                  f"anchor a short piece to the wrong audio):")
            for lineno, beat, snippet in warnings:
                tag = f"[{beat}] " if beat else ""
                short = snippet if len(snippet) <= 90 else snippet[:87] + "..."
                print(f"  line {lineno} {tag}{short!r}")

    def print_case_warnings():
        if not case_warnings or quiet:
            return
        print(f"\nWARN — {len(case_warnings)} piece(s) differ from the transcript only in "
              f"letter case (the build matcher lowercases, so the audio still lands):")
        for lineno, beat, snippet in case_warnings:
            tag = f"[{beat}] " if beat else ""
            short = snippet if len(snippet) <= 90 else snippet[:87] + "..."
            print(f"  line {lineno} {tag}{short!r}")
        print("Not a build hazard. But the convention is to keep a lift in the tape's own "
              "case — a sentence-initial capital on a mid-sentence lift is usually "
              "unintended. Match the transcript's case unless you meant to change it.")

    def print_reorder():
        if not reorder_violations:
            return
        print(f"\nILLEGAL — {len(reorder_violations)} ' ... '-join piece(s) in {rel} out of "
              f"recording order (a backward reorder packed into one line):")
        if not quiet:
            for lineno, beat, snippet in reorder_violations:
                tag = f"[{beat}] " if beat else ""
                short = snippet if len(snippet) <= 90 else snippet[:87] + "..."
                print(f"  line {lineno} {tag}{short!r}")
            print("A ' ... '-join is 'kept piece, tape removed, next piece' — forward in the "
                  "recording. To change the order of what's said, split into separate "
                  "`> Speaker:` blocks (cross-block reorder is legal); don't reverse pieces "
                  "inside one line, or the matcher can land the wrong audio.")

    if violations or reorder_violations:
        if violations:
            print(f"ILLEGAL — {len(violations)} edit(s) in {rel} not byte-derivable from {anc}")
            if not quiet:
                for lineno, beat, snippet in violations:
                    tag = f"[{beat}] " if beat else ""
                    short = snippet if len(snippet) <= 90 else snippet[:87] + "..."
                    print(f"  line {lineno} {tag}{short!r}")
                print("\nEach line above is not an exact substring of any transcript line — "
                      "it was paraphrased, smoothed, or had punctuation invented "
                      "(e.g. a comma turned into a sentence-final period). Fix to a verbatim "
                      "substring (drop / trim / split / reorder only).")
        print_reorder()
        print_misplaced()
        print_case_warnings()
        print_warnings()
        return 1

    print(f"LEGAL — all {n_lines} kept lines in {rel} are byte-derivable from {anc}"
          + (" (modulo case — see WARN)" if case_warnings else ""))
    print_misplaced()
    print_case_warnings()
    print_warnings()
    return 0
