"""The conformance fixtures: `conformance/<name>.md` and the paragraphs this
parser reads from it, `conformance/<name>.json`.

The JSON is this package's answer and the reference for any other parser of
the draft format. Studio's TypeScript draft parser is held to the same files
(descript/test/episode-format-conformance.test.ts). UPDATE_GOLDEN=1 rewrites
the JSON after a deliberate change to the grammar.
"""

import json
import os
from pathlib import Path

import pytest

from episode_format import cli, json_io

CONFORMANCE = Path(__file__).parent.parent / "conformance"
NAMES = sorted(p.stem for p in CONFORMANCE.glob("*.md") if p.name != "README.md")


def test_every_fixture_has_its_json_and_nothing_is_left_over():
    assert NAMES
    assert sorted(p.stem for p in CONFORMANCE.glob("*.json")) == NAMES


@pytest.mark.parametrize("name", NAMES)
def test_paragraphs(name):
    actual = json_io.dumps(json_io.to_dict((CONFORMANCE / f"{name}.md").read_text(), "paragraphs"))
    expected = CONFORMANCE / f"{name}.json"
    if os.environ.get("UPDATE_GOLDEN") == "1":
        expected.write_text(actual)
    assert actual == expected.read_text()


@pytest.mark.parametrize("name", NAMES)
def test_fixtures_are_tape_format(name):
    """Every quote in a shared fixture has a speaker and no heading is struck:
    `> text` with no label and `~~# Heading~~` are lint errors in a draft, not
    something for a parser to agree on."""
    from episode_format.paragraph_parser import document_from_str
    from episode_format.paragraph_parser import struck_headings
    source = (CONFORMANCE / f"{name}.md").read_text()
    assert document_from_str(source).unlabelled_quotes() == []
    assert struck_headings(source) == []


def test_paragraph_fields():
    data = json_io.to_dict("# Arc\n## Part (A)\n\n> Sam: Kept ~~cut~~ kept. {@1:02.5}\n\n~~All cut.~~\n",
                           "paragraphs")
    assert data == {"format": "episode-format.paragraphs", "version": 1, "paragraphs": [
        {"heading": "Arc", "subheading": "Part (A)", "type": "quote", "speaker": "Sam",
         "text": "Kept cut kept.", "struck": "part", "anchor": 62.5},
        {"heading": "Arc", "subheading": "Part (A)", "type": "narration", "speaker": None,
         "text": "All cut.", "struck": "all", "anchor": None},
    ]}


def test_cli_writes_paragraphs(capsys):
    assert cli.main(["to-json", "--as", "paragraphs", str(CONFORMANCE / "anchors.md")]) == 0
    assert json.loads(capsys.readouterr().out) == json.loads((CONFORMANCE / "anchors.json").read_text())
