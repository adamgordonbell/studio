"""What a build plays of each line: its kept pieces.

The grammar reads a draft as written: struck text is in a paragraph's text,
`~~` and all, and a ` ... ` join is part of a sentence. The Descript build does
not match the line as written. It matches the pieces that are kept:

- On a labelled quote line, a leading `...` (the turn starts mid-sentence) is
  taken off. Narration keeps it.
- `~~text~~` inside a line is a trim: those words are cut, and what is left on
  each side of the cut is a piece of its own, the way the two sides of a
  ` ... ` join are. A cut next to a join the draft already wrote is one cut.
  A `~~` with no partner cuts nothing, and is dropped.
- ` ... ` (or ` … `) between two pieces of text splits them.
- On a line with a `~~`, a piece with no letter or digit in it is dropped, so
  a line struck out whole has no pieces, and the build makes nothing of it.

The grammar has no token for a strike or a join (both are text inside its
sentences), so this is a function over the paragraphs the grammar reads, not
part of the grammar: the comments are already gone, the take anchor is already
apart from the text, and wrapped narration is already one paragraph. It mirrors
`buildSegments` in descript/lib/build/build-composition.ts; the conformance
fixtures (`conformance/<name>.pieces.json`) hold both to the same answers.
"""

import re
from typing import List

from episode_format.classes import Paragraph
from episode_format.token import TokenType

# A trim: the shortest run from one `~~` to the next, across lines.
_TRIM_RE = re.compile(r"~~.*?~~", re.DOTALL)
# A `~~` left over once the trims are out, and the spaces beside it.
_LONE_STRIKE_RE = re.compile(r"[ \t]*~~[ \t]*")
# A join: an ellipsis with space on both sides.
_JOIN_RE = re.compile(r"\s+(?:\.{3,}|…)\s+")
_LEADING_JOIN_RE = re.compile(r"^(?:\.{3,}|…)\s+")
_TRAILING_JOIN_RE = re.compile(r"\s+(?:\.{3,}|…)$")
# What the build strips from the start of a labelled quote: exactly three dots.
_LEADING_ELLIPSIS_RE = re.compile(r"^\.{3}\s*")
# A letter or a digit, in any script.
_WORD_CHAR_RE = re.compile(r"[^\W_]")


def kept_pieces(paragraph: Paragraph) -> List[str]:
    """The pieces of a paragraph the build matches, in order, each with its
    runs of white space collapsed to one space. Empty when nothing is kept."""
    return cut_pieces(paragraph.text(), paragraph.type == TokenType.QUOTE_LINE and bool(paragraph.speaker))


def cut_pieces(text: str, labelled: bool, collapse: bool = True) -> List[str]:
    """The kept pieces of a line's text (no label, no anchor, no comments):
    the rules above. `labelled`: the text is a labelled quote's, so a leading
    `...` comes off. With `collapse` off, each piece is the bytes of the text
    as written (only trimmed): what the legal check compares, byte for byte;
    a lone `~~` then stays in its piece."""
    if labelled:
        text = _LEADING_ELLIPSIS_RE.sub("", text, count=1)
    if "~~" in text:
        tidy = (lambda side: " ".join(_LONE_STRIKE_RE.sub(" ", side).split())) if collapse else str.strip
        cut = [tidy(side) for side in _TRIM_RE.split(text)]
        cut = [side for side in cut if _WORD_CHAR_RE.search(side)]
    else:
        # nothing struck: the line is matched as it is, wordless or not
        cut = [" ".join(text.split()) if collapse else text.strip()]
    for i in range(len(cut)):
        if i > 0:
            cut[i] = _LEADING_JOIN_RE.sub("", cut[i], count=1)
        if i < len(cut) - 1:
            cut[i] = _TRAILING_JOIN_RE.sub("", cut[i], count=1)
    pieces: List[str] = []
    for side in cut:
        pieces.extend(p for p in (part.strip() for part in _JOIN_RE.split(side)) if p)
    return pieces
