"""The conformance fixtures: `conformance/<name>.md`, the paragraphs this
parser reads from it, `conformance/<name>.json`, and what the build matches of
each of its lines, `conformance/<name>.pieces.json` (pieces.py).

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
    jsons = sorted(p.name for p in CONFORMANCE.glob("*.json"))
    assert jsons == sorted([f"{n}.json" for n in NAMES] + [f"{n}.pieces.json" for n in NAMES])


def _golden(name: str, suffix: str, kind: str) -> None:
    actual = json_io.dumps(json_io.to_dict((CONFORMANCE / f"{name}.md").read_text(), kind))
    expected = CONFORMANCE / f"{name}{suffix}"
    if os.environ.get("UPDATE_GOLDEN") == "1":
        expected.write_text(actual)
    assert actual == expected.read_text()


@pytest.mark.parametrize("name", NAMES)
def test_paragraphs(name):
    _golden(name, ".json", "paragraphs")


@pytest.mark.parametrize("name", NAMES)
def test_pieces(name):
    _golden(name, ".pieces.json", "pieces")


@pytest.mark.parametrize("name", NAMES)
def test_fixtures_are_tape_format(name):
    """A shared fixture has nothing `episode-format lint` reports (a `> text`
    with no label, `~~# Heading~~`, a list, ...): those are mistakes in a draft,
    held to the fixtures in conformance/lint/, not something for a parser to
    agree on."""
    from episode_format.paragraph_parser import lint_errors
    assert lint_errors((CONFORMANCE / f"{name}.md").read_text()) == []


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


def test_pieces_fields():
    data = json_io.to_dict("# Arc\n\n> Sam: ... Kept ~~cut~~ kept ... joined. {@1:02.5}\n\n"
                           "~~All cut.~~\n\n... Narration keeps its dots.\n", "pieces")
    assert data == {"format": "episode-format.pieces", "version": 1, "lines": [
        {"line": 3, "speaker": "Sam", "pieces": ["Kept", "kept", "joined."], "anchor": 62.5},
        {"line": 5, "speaker": None, "pieces": [], "anchor": None},
        {"line": 7, "speaker": None, "pieces": ["... Narration keeps its dots."], "anchor": None},
    ]}


@pytest.mark.parametrize("text, pieces", [
    ("> Sam: Kept ~~ and kept.", ["Kept and kept."]),              # a lone `~~` cuts nothing
    ("> Sam: One ~~two~~ ... three.", ["One", "three."]),          # a cut beside a join is one cut
    ("> Sam: One two. ~~three~~ ~~four~~ Five.", ["One two.", "Five."]),
    ("> Sam: Ends here, ~~cut~~ .", ["Ends here,"]),               # a side with no word is dropped
    ("Narration ... with a join.", ["Narration", "with a join."]),
])
def test_kept_pieces(text, pieces):
    assert json_io.to_dict(text, "pieces")["lines"][0]["pieces"] == pieces


# ---------------------------------------------------------------- lint
# `conformance/lint/<name>.md` is a draft with mistakes in it, and
# `<name>.json` the mistakes: each line and the rule it breaks (`errors`), and
# what is probably a slip (`warnings`, which never fail a check). The Descript
# build's draft check (validateDraft) is held to the same files.

LINT = CONFORMANCE / "lint"
LINT_NAMES = sorted(p.stem for p in LINT.glob("*.md"))


def test_every_lint_fixture_has_its_json():
    assert LINT_NAMES
    assert sorted(p.stem for p in LINT.glob("*.json")) == LINT_NAMES


@pytest.mark.parametrize("name", LINT_NAMES)
def test_lint(name):
    from episode_format.paragraph_parser import lint_errors, lint_warnings
    source = (LINT / f"{name}.md").read_text()
    errors = [{"line": n, "rule": rule} for n, rule in lint_errors(source)]
    warnings = [{"line": n, "rule": rule} for n, rule in lint_warnings(source)]
    actual = json_io.dumps({"format": "episode-format.lint", "version": 1, "errors": errors, "warnings": warnings})
    expected = LINT / f"{name}.json"
    if os.environ.get("UPDATE_GOLDEN") == "1":
        expected.write_text(actual)
    assert actual == expected.read_text()


def test_not_headings_read_as_narration():
    """`#Title` and seven `#` are not headings (CommonMark): narration, reported."""
    data = json_io.to_dict("# Arc\n\n#Title\n\n####### Deep\n", "paragraphs")
    assert [(p["type"], p["heading"], p["text"]) for p in data["paragraphs"]] == [
        ("narration", "Arc", "#Title"), ("narration", "Arc", "####### Deep")]


def test_a_warning_does_not_fail_lint(tmp_path, capsys):
    path = tmp_path / "draft2.md"
    path.write_text("# Intro\n\n~~> Sam: Read out already.~~\n\n> Sam: Kept.\n")
    assert cli.main(["lint", str(path)]) == 0
    out = capsys.readouterr().out
    assert "warning: line struck out whole" in out and "draft unstrike" in out
