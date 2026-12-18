"""Take the strike marks out of a draft and keep the words.

Striking lines out (`~~> Sam: text~~`, `~~Narration.~~`, `~~## Section~~`) is
a way to track what has been narrated or read; this resets it. Every `~~` goes,
on tape lines, narration and headings, and the words stay where they are. A
trim inside a line (`I went ~~to the store~~ home`) is unstruck too: the words
come back into the line. Comments and CriticMarkup (`{~~old~>new~~}`) are left
as they are.

A line that changed and now starts or ends with white space it did not have
loses it, so `~~ > Sam: text~~` becomes `> Sam: text`, not an indented line.

Exit codes: 0 nothing to change, or changed; 1 `--check` found changes;
2 file not found.
"""
import os
import re
import sys
from typing import List, Optional, Tuple

from episode_format.episode_dir import default_episode_dir, highest_draft

# What is not the draft's text: a comment, a CriticMarkup substitution.
_PROTECTED = re.compile(r"<!--.*?-->|\{~~.*?~~\}", re.DOTALL)


def unstrike(text: str) -> str:
    """The text with every `~~` outside comments and CriticMarkup removed."""
    out: List[str] = []
    last = 0
    for m in _PROTECTED.finditer(text):
        out.append(text[last:m.start()].replace("~~", ""))
        out.append(m.group(0))
        last = m.end()
    out.append(text[last:].replace("~~", ""))
    new_lines = "".join(out).split("\n")
    old_lines = text.split("\n")
    for i, (old, new) in enumerate(zip(old_lines, new_lines)):
        if old == new:
            continue
        if not old[:1].isspace():
            new = new.lstrip()
        if not old[-1:].isspace():
            new = new.rstrip()
        new_lines[i] = new
    return "\n".join(new_lines)


def changes(text: str) -> List[Tuple[int, str, str]]:
    """(line number, before, after) of every line unstrike changes."""
    return [(n, old, new) for n, (old, new) in enumerate(zip(text.split("\n"), unstrike(text).split("\n")), 1)
            if old != new]


def run(file: Optional[str] = None, check: bool = False, to_stdout: bool = False, quiet: bool = False,
        prog: str = "episode-format draft") -> int:
    if file is None:
        d = default_episode_dir()
        if not d:
            return 2
        file = highest_draft(d)
    if not os.path.isfile(file):
        print(f"file not found: {file}", file=sys.stderr)
        return 2
    with open(file, encoding="utf-8") as fh:
        text = fh.read()
    result = unstrike(text)
    if to_stdout:
        sys.stdout.write(result)
        return 0
    found = changes(text)
    if not found:
        print(f"{file}: nothing struck")
        return 0
    if check:
        print(f"{file}: {len(found)} line(s) would be unstruck")
        if not quiet:
            for n, old, new in found:
                print(f"  line {n}: {old.strip()[:80]}")
                print(f"       → {new.strip()[:80]}")
        print(f"run `{prog} unstrike {file}` to take the marks out")
        return 1
    with open(file, "w", encoding="utf-8") as fh:
        fh.write(result)
    print(f"{file}: unstruck {len(found)} line(s)")
    return 0
