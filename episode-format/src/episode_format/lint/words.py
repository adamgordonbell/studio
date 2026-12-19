"""Word preservation between two versions of a transcript.

Cleaning a transcript may change punctuation, case, labels and line breaks,
and no word. This compares a before and an after at the word level and reports
every word removed, added, replaced or moved.

Exit code 0 when the words are the same in the same order, 1 otherwise.
"""

import re
import sys
import difflib
from episode_format.word_key import word_keys
from dataclasses import dataclass
from typing import List, Optional, Set, Tuple

from episode_format.token import TokenType, tokenize


@dataclass
class WordToken:
    word: str
    line_no: int


def extract_words(content: str) -> List[WordToken]:
    tokens = tokenize(content, clean=False)
    words: List[WordToken] = []
    for token in tokens:
        if token.token_type in {
            TokenType.LINEBREAK_LINE,
            TokenType.HEADING,
            TokenType.SUBHEADING,
            TokenType.HTMLCOMMENT_LINE,
        }:
            continue
        text = token.value
        text = re.sub(r"\[\d{2}:\d{2}:\d{2}\]", "", text)
        text = re.sub(r"\b\d{2}:\d{2}:\d{2}\b", "", text)
        if token.token_type == TokenType.QUOTE_LINE:
            text = re.sub(r"^\w+:\s+", "", text)
        elif token.token_type == TokenType.NARRATION_LINE:
            text = re.sub(r"^\*\*\w[\w\s]*:\*\*\s*", "", text)
        text = re.sub(r"\*\*", "", text)
        for word in word_keys(text):  # the one comparison rule (word_key.py)
            words.append(WordToken(word=word, line_no=token.line_no))
    return words


def build_speaker_map(content: str) -> dict[int, str]:
    """Return a mapping of line_no -> speaker name from quote and narration lines."""
    speaker_map: dict[int, str] = {}
    for line_no, line in enumerate(content.splitlines(), start=1):
        stripped = line.strip()
        if stripped.startswith(">"):
            # Quote line: > Speaker: text
            inner = stripped.lstrip(">").strip()
            m = re.match(r"^(\w[\w\s]*):\s", inner)
        else:
            # Narration line: **Speaker:** text
            m = re.match(r"^\*\*(\w[\w\s]*):\*\*\s", stripped)
        if m:
            speaker_map[line_no] = m.group(1).strip()
    return speaker_map


def find_moves(
    opcodes: List[Tuple[str, int, int, int, int]],
    before_tokens: List[WordToken],
    after_tokens: List[WordToken],
) -> Set[int]:
    deletes: List[Tuple[int, List[str]]] = []
    inserts: List[Tuple[int, List[str]]] = []

    for n, (opcode, i1, i2, j1, j2) in enumerate(opcodes):
        if opcode == "delete":
            words = [t.word for t in before_tokens[i1:i2]]
            deletes.append((n, words))
        elif opcode == "insert":
            words = [t.word for t in after_tokens[j1:j2]]
            inserts.append((n, words))

    used_inserts: set[int] = set()
    move_opcodes: set[int] = set()

    for dn, bw in deletes:
        for in_n, aw in inserts:
            if in_n in used_inserts:
                continue
            if bw == aw:
                move_opcodes.add(dn)
                move_opcodes.add(in_n)
                used_inserts.add(in_n)
                break

    return move_opcodes


def pair_moves(
    opcodes: List[Tuple[str, int, int, int, int]],
    move_opcodes: Set[int],
    before_tokens: List[WordToken],
    after_tokens: List[WordToken],
) -> list[tuple[int, int]]:
    deletes: list[tuple[int, list[str]]] = []
    inserts: list[tuple[int, list[str]]] = []

    for n, (opcode, i1, i2, j1, j2) in enumerate(opcodes):
        if n not in move_opcodes:
            continue
        if opcode == "delete":
            deletes.append((n, [t.word for t in before_tokens[i1:i2]]))
        elif opcode == "insert":
            inserts.append((n, [t.word for t in after_tokens[j1:j2]]))

    used: set[int] = set()
    pairs: list[tuple[int, int]] = []

    for dn, bw in deletes:
        for in_n, aw in inserts:
            if in_n in used:
                continue
            if bw == aw:
                pairs.append((dn, in_n))
                used.add(in_n)
                break

    return pairs


CONTEXT_WINDOW = 6
TRUNCATE_THRESHOLD = 10


def format_inline(
    opcodes: List[Tuple[str, int, int, int, int]],
    before_tokens: List[WordToken],
    after_tokens: List[WordToken],
    move_opcodes: Set[int],
    before_speaker_map: dict[int, str] | None = None,
    after_speaker_map: dict[int, str] | None = None,
) -> str:
    before_words = [t.word for t in before_tokens]
    after_words = [t.word for t in after_tokens]

    changes: list[tuple[str, str, str]] = []

    for n, (opcode, i1, i2, j1, j2) in enumerate(opcodes):
        if opcode == "equal" or n in move_opcodes:
            continue

        # A pure deletion has no after side: it is reported at its before-side line
        if j1 < j2:
            after_line = after_tokens[j1].line_no
            speaker = (after_speaker_map or {}).get(after_line, "")
        elif i1 < i2:
            after_line = before_tokens[i1].line_no
            speaker = (before_speaker_map or {}).get(after_line, "")
        else:
            after_line = 0
            speaker = ""

        label = f"L{after_line} ({speaker}):" if speaker else f"L{after_line}:"

        before_ctx = _inline_before_summary(before_words, i1, i2)
        after_ctx = _inline_after_summary(after_words, j1, j2)
        changes.append((label, before_ctx, after_ctx))

    moves = pair_moves(opcodes, move_opcodes, before_tokens, after_tokens)

    out: list[str] = []

    if changes:
        out.append(f"{len(changes)} word changes:\n")
        for label, before_ctx, after_ctx in changes:
            out.append(f"  {label} {before_ctx}")
            if after_ctx != before_ctx:
                out.append(f"  {label} {after_ctx}")
            out.append("")

    if moves:
        out.append(f"{len(moves)} word moves:\n")
        for del_n, ins_n in moves:
            _, di1, di2, _, _ = opcodes[del_n]
            _, _, _, ai1, ai2 = opcodes[ins_n]
            after_line = after_tokens[ai1].line_no
            moved_words = [t.word for t in before_tokens[di1:di2]]
            preview = " ".join(moved_words[:6])
            if len(moved_words) > 6:
                preview += "..."
            speaker = (after_speaker_map or {}).get(after_line, "")
            label = f"L{after_line} ({speaker}):" if speaker else f"L{after_line}:"
            before_ctx = _context_with_speakers(
                before_words, before_tokens, before_speaker_map,
                max(0, di1 - CONTEXT_WINDOW), min(len(before_words), di2 + CONTEXT_WINDOW),
                di1, di2, "{-", "-}",
            )
            after_ctx = _context_with_speakers(
                after_words, after_tokens, after_speaker_map,
                max(0, ai1 - CONTEXT_WINDOW), min(len(after_words), ai2 + CONTEXT_WINDOW),
                ai1, ai2, "{+", "+}",
            )
            out.append(f"  {label} {preview} ({len(moved_words)}w)")
            out.append(f"    {before_ctx}")
            out.append(f"    {after_ctx}")
            out.append("")

    return "\n".join(out)


def _context_with_speakers(
    words: List[str],
    tokens: List[WordToken],
    speaker_map: dict[int, str] | None,
    range_start: int,
    range_end: int,
    change_start: int,
    change_end: int,
    open_mark: str,
    close_mark: str,
) -> str:
    """Render context words with change markers and [Speaker] on speaker transitions."""
    parts: list[str] = []
    current_speaker: str | None = None
    change_count = change_end - change_start
    summarize = change_count > TRUNCATE_THRESHOLD

    k = range_start
    while k < range_end:
        token_speaker = (speaker_map or {}).get(tokens[k].line_no) if k < len(tokens) else None
        if token_speaker and token_speaker != current_speaker:
            parts.append(f"[{token_speaker}]")
            current_speaker = token_speaker

        if k == change_start and summarize:
            preview = " ".join(words[change_start:min(change_end, change_start + 4)])
            parts.append(f'[{change_count}w: "{preview}..."]')
            k = change_end
            continue

        if change_start <= k < change_end:
            parts.append(f"{open_mark}{words[k]}{close_mark}")
        else:
            parts.append(words[k])
        k += 1

    return " ".join(parts)


def _inline_before(words: List[str], i1: int, i2: int) -> str:
    start = max(0, i1 - CONTEXT_WINDOW)
    end = min(len(words), i2 + CONTEXT_WINDOW)
    parts: list[str] = []
    for k in range(start, end):
        if i1 <= k < i2:
            parts.append(f"{{-{words[k]}-}}")
        else:
            parts.append(words[k])
    return " ".join(parts)


def _inline_after(words: List[str], j1: int, j2: int) -> str:
    start = max(0, j1 - CONTEXT_WINDOW)
    end = min(len(words), j2 + CONTEXT_WINDOW)
    parts: list[str] = []
    for k in range(start, end):
        if j1 <= k < j2:
            parts.append(f"{{+{words[k]}+}}")
        else:
            parts.append(words[k])
    return " ".join(parts)


def _inline_before_summary(words: List[str], i1: int, i2: int) -> str:
    changed = words[i1:i2]
    if len(changed) <= TRUNCATE_THRESHOLD:
        return _inline_before(words, i1, i2)
    preview = " ".join(changed[:4])
    summary = f'[{len(changed)}w: "{preview}..."]'
    start = max(0, i1 - CONTEXT_WINDOW)
    end = min(len(words), i2 + CONTEXT_WINDOW)
    parts: list[str] = []
    for k in range(start, end):
        if k == i1:
            parts.append(summary)
        elif i1 < k < i2:
            continue
        else:
            parts.append(words[k])
    return " ".join(parts)


def _inline_after_summary(words: List[str], j1: int, j2: int) -> str:
    changed = words[j1:j2]
    if len(changed) <= TRUNCATE_THRESHOLD:
        return _inline_after(words, j1, j2)
    preview = " ".join(changed[:4])
    summary = f'[{len(changed)}w: "{preview}..."]'
    start = max(0, j1 - CONTEXT_WINDOW)
    end = min(len(words), j2 + CONTEXT_WINDOW)
    parts: list[str] = []
    for k in range(start, end):
        if k == j1:
            parts.append(summary)
        elif j1 < k < j2:
            continue
        else:
            parts.append(words[k])
    return " ".join(parts)


def git_show(path: str) -> str:
    """Return HEAD version of a file from git."""
    import subprocess
    result = subprocess.run(
        ["git", "show", f"HEAD:{path}"],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        print(f"Error: could not read HEAD:{path} from git\n{result.stderr.strip()}", file=sys.stderr)
        sys.exit(1)
    return result.stdout


def git_relative_path(path: str) -> str:
    """Convert an absolute or relative path to a git-relative path."""
    import subprocess
    from pathlib import Path
    abs_path = Path(path).resolve()
    result = subprocess.run(
        ["git", "rev-parse", "--show-toplevel"],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        print("Error: not inside a git repository", file=sys.stderr)
        sys.exit(1)
    repo_root = Path(result.stdout.strip())
    return str(abs_path.relative_to(repo_root))


def run(after: str, before: Optional[str] = None, git: bool = False) -> int:
    """Compare after with before, or with its last committed version (git)."""
    with open(after, "r") as f:
        after_content = f.read()
    if git:
        before_content = git_show(git_relative_path(after))
    else:
        if before is None:
            raise ValueError("the word check needs a before file or git")
        with open(before, "r") as f:
            before_content = f.read()

    before_tokens = extract_words(before_content)
    after_tokens = extract_words(after_content)

    matcher = difflib.SequenceMatcher(
        None,
        [t.word for t in before_tokens],
        [t.word for t in after_tokens],
        autojunk=False,
    )
    opcodes = list(matcher.get_opcodes())

    move_opcodes = find_moves(opcodes, before_tokens, after_tokens)

    before_speaker_map = build_speaker_map(before_content)
    after_speaker_map = build_speaker_map(after_content)

    report = format_inline(
        opcodes, before_tokens, after_tokens, move_opcodes,
        before_speaker_map=before_speaker_map,
        after_speaker_map=after_speaker_map,
    )
    if report:
        print(report)

    has_changes = any(
        op != "equal" and n not in move_opcodes for n, (op, *_) in enumerate(opcodes)
    )

    if not has_changes and not move_opcodes:
        print("✓ No changes detected")
        return 0
    return 1
