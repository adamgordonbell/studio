"""The one rule two words are compared by.

The same rule as the Descript toolkit's `descript/lib/word-key.ts`, held to the
same table (`conformance/words/word-keys.json`): case folded, a curly apostrophe is
the straight one, an apostrophe at the start or end of a word is not part of
it (one inside is), a hyphen or dash splits a word, any other character but
a-z and 0-9 is dropped, and a word with nothing left is no word. The text is
never changed; a key is only what two words are compared by.
"""
import re
from typing import List

_DASHES = re.compile(r"[-–—]+")
_NOT_KEPT = re.compile(r"[^a-z0-9']")
_EDGE_APOSTROPHES = re.compile(r"^'+|'+$")


def word_key(word: str) -> str:
    """The key of one word (no white space or dash in it): '' when it is no word."""
    w = word.lower().replace("‘", "'").replace("’", "'")
    return _EDGE_APOSTROPHES.sub("", _NOT_KEPT.sub("", w))


def word_keys(text: str) -> List[str]:
    """The keys of the words of a text, in order: split on white space and
    dashes, no-words dropped."""
    return [k for k in (word_key(w) for w in _DASHES.sub(" ", text).split()) if k]
