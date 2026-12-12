"""The parse check on the narrated published transcript format.

A narrated published transcript carries tape as
`> **Guest:** text`, read-aloud passages as bare `> text`, multi-paragraph quotes
joined by a lone `>`, and quotes that end on a colon. All are valid; they used to
fail the parse check. Real breakage must still fail.
"""
from pathlib import Path

import pytest

from episode_format.paragraph_parser import document_from_str
from episode_format.token import TokenType
from episode_format.paragraph_parser import document_from_file


def parse_check(file_path: str) -> int:
    """0 if the file parses, else 1."""
    try:
        document_from_file(file_path)
    except Exception:
        return 1
    return 0

NARRATED = """\
## Intro

Narration paragraph, no label. Second sentence.

> **Guest:** Right. Yeah. You get one shot.

> **Adam:** If you were always generous:
>
> you get more generous.

**Lee:**

> Computers cannot generate random numbers.

> Sam: The plain label still works.
"""


def _paragraphs(text):
    doc = document_from_str(text)
    return [p for s in doc.sections for ss in s.subsections for p in ss.paragraphs]


def test_narrated_labels_parse_with_speaker():
    paras = _paragraphs(NARRATED)
    quotes = [(p.speaker, [s.text for s in p.sentences])
              for p in paras if p.type == TokenType.QUOTE_LINE]
    assert quotes == [
        ("Guest", ["Right.", "Yeah.", "You get one shot."]),
        ("Adam", ["If you were always generous:"]),
        ("", ["you get more generous."]),
        ("", ["Computers cannot generate random numbers."]),
        ("Sam", ["The plain label still works."]),
    ]


def test_colon_mid_line_does_not_split():
    (para,) = [p for p in _paragraphs("# H\n\n> Sam: a: b. c.\n") if p.type == TokenType.QUOTE_LINE]
    assert para.speaker == "Sam"
    assert [s.text for s in para.sentences] == ["a: b.", "c."]


@pytest.mark.parametrize("broken", [
    "> **Guest: half-bolded label. Then text.",            # bold never closed
    "> Guest:** text after a stray close.",                # bold never opened
    "> ?!",                                               # no sentence to find
])
def test_real_breakage_still_fails(tmp_path, broken):
    f = tmp_path / "t.md"
    f.write_text(f"## Intro\n\nFine narration.\n\n{broken}\n")
    assert parse_check(str(f)) == 1


def test_narrated_sample_passes_check(tmp_path):
    f = tmp_path / "t.md"
    f.write_text(NARRATED)
    assert parse_check(str(f)) == 0
