"""Golden tests: fixture files in each format, parsed and re-serialised.

The fixtures under tests/fixtures/ are lines from published episode transcripts
arranged into each file shape (draft, tape transcript, layout, published
transcript), plus a little synthetic text. The golden files under tests/golden/
are what the parser produces for them; a diff here means its behaviour changed.
"""

import functools

import pytest
from conftest import check_golden, check_golden_json, fixture_text

from episode_format import json_io
from episode_format.paragraph_parser import document_from_file, document_from_str

DOCUMENTS = [
    "draft.md",                # `# Arc` + `## Title (KEY)` draft with an anchor and a ` ... ` join
    "draft-lists.md",          # list lines
    "draft-struck.md",         # struck-out (~~) draft
    "transcript.md",           # lettered tape transcript with `## End`
    "published-labelled.md",   # published form: **Name:** labels, timestamps
    "published-narrated.md",   # narrated published form: > **Name:** labels
]

# None of these fixtures has an unlabelled quote (see test_pinned_quirks), so
# for all of them the serialised text parses back to the same text.
IDEMPOTENT = DOCUMENTS


@functools.lru_cache(maxsize=None)
def parsed(name):
    """Parse once per run (the Earley parser is slow). Tests here only read."""
    return document_from_str(fixture_text(name))


@functools.lru_cache(maxsize=None)
def reparsed(name):
    return document_from_str(parsed(name).raw_string())


def _strip_line_numbers(node):
    if isinstance(node, dict):
        return {k: _strip_line_numbers(v) for k, v in node.items() if k != "line_no"}
    if isinstance(node, list):
        return [_strip_line_numbers(v) for v in node]
    return node


@pytest.mark.parametrize("name", DOCUMENTS)
def test_document_json(name):
    check_golden_json(f"{name}.document.json", json_io.document_to_dict(parsed(name)))


@pytest.mark.parametrize("name", DOCUMENTS)
def test_raw_string(name):
    check_golden(f"{name}.raw.md", parsed(name).raw_string())


@pytest.mark.parametrize("name", ["draft.md", "transcript.md", "draft-struck.md"])
def test_numbered_views(name):
    doc = parsed(name)
    check_golden(f"{name}.line-no.md", doc.line_no_string())
    check_golden(f"{name}.sentence-no.md", doc.sentence_no_string())


@pytest.mark.parametrize("name", IDEMPOTENT)
def test_serialise_is_a_fixed_point(name):
    """parse -> raw_string -> parse -> raw_string gives the same text twice.

    A tool that loads a file, rewrites it and loads it again relies on this.
    """
    once = parsed(name).raw_string()
    assert reparsed(name).raw_string() == once


@pytest.mark.parametrize("name", IDEMPOTENT)
def test_reparse_keeps_structure(name):
    """Re-parsing the serialised text changes line numbers and nothing else."""
    first, second = parsed(name), reparsed(name)
    assert (_strip_line_numbers(json_io.document_to_dict(second))
            == _strip_line_numbers(json_io.document_to_dict(first)))


@pytest.mark.parametrize("name", DOCUMENTS)
def test_source_is_never_reproduced_byte_for_byte(name):
    """No file survives parse -> raw_string unchanged: the serialiser
    always rewrites the header, drops comments and the final newline."""
    src = fixture_text(name)
    out = parsed(name).raw_string()
    assert out != src
    assert out.startswith("<!-- markdownlint-disable -->\n\n")
    assert not out.endswith("\n")
    assert "vale off" not in out


@pytest.mark.parametrize("name", DOCUMENTS)
def test_json_round_trip(name):
    data = json_io.document_to_dict(parsed(name))
    doc = json_io.document_from_dict(data)
    assert json_io.document_to_dict(doc) == data
    assert json_io.to_markdown(data) == parsed(name).raw_string()


def test_document_from_file_matches_from_str():
    from conftest import FIXTURES
    path = FIXTURES / "draft.md"
    assert (json_io.document_to_dict(document_from_file(str(path)))
            == json_io.document_to_dict(parsed("draft.md")))


@pytest.mark.parametrize("name,kind", [
    ("draft.md", "tokens"),
    ("draft.md", "raw-tokens"),
    ("transcript.md", "tokens"),
])
def test_tokens_json(name, kind):
    data = json_io.to_dict(fixture_text(name), kind)
    check_golden_json(f"{name}.{kind}.json", data)
    assert [(t.token_type, t.value, t.line_no) for t in json_io.tokens_from_dict(data)] \
        == [(t["type"], t["value"], t["line_no"]) for t in data["tokens"]]


def test_structure_of_a_draft():
    """The shape importers walk: sections -> subsections -> paragraphs -> sentences."""
    doc = parsed("draft.md")
    assert [(s.heading, s.subheading) for s in doc.sections] == [
        ("Intro", "Cold Open"),
        ("Intro", "Real Intro"),            # the `# Intro` heading carries forward
        ("The Job She Didn't Believe In", "Coasting (D)"),
    ]
    assert [[(ss.type, len(ss.paragraphs)) for ss in s.subsections] for s in doc.sections] == [
        [("QUOTE", 3)],
        [("NARRATION", 3)],
        [("NARRATION", 1), ("QUOTE", 2), ("NARRATION", 1), ("QUOTE", 2)],
    ]
    second = doc.sections[0].subsections[0].paragraphs[1]
    assert (second.type, second.speaker, second.line_no) == ("QUOTE", "Guest", 9)
    assert [s.text for s in second.sentences] == [
        "Right.", "Yeah.",
        "Well, it turns out that the things that you're working with are actually people, "
        "and the computers are just the tool that you all use.",
    ]
    last = doc.sections[2].subsections[3].paragraphs[1]
    assert last.raw_string() == "> Adam: What did that feel like?"
    assert last.line_no_string() == "> Adam: What did that feel like? (34)"
    assert last.sentence_no_string() == "> Adam: What did that feel like? (34.1)"


def test_anchor_and_ellipsis_join_of_a_draft():
    """A `{@t}` take anchor is kept apart from the text; a ` ... ` join stays in it."""
    pinned, joined = parsed("draft.md").sections[2].subsections[1].paragraphs
    assert pinned.anchor == "2243.39"
    assert pinned.raw_string().endswith("I had just had enough of him. {@2243.39}")
    assert "treating me. ... I got angry" in joined.raw_string()


def test_transitions_of_a_draft():
    doc = parsed("draft.md")
    assert len(doc.subsections()) == 5
    assert len(doc.transitions()) == 4
    assert len(doc.transitions_in()) == 2     # narration -> tape
    assert len(doc.transitions_out()) == 2    # tape -> narration
    assert doc.bare_splices() == []
    # the last three sentences of the narration, then the first 25 words of the tape
    assert doc.transitions_in()[0].context() == (
        "I don't always ask for help when I need some because I wanna figure it out on my own. "
        "It turns out that, yeah, we work best when we work with people, when we talk together, "
        "when we have shared priorities and shared goals. "
        "The problem is she's coasting and somebody has noticed.\n"
        "<>\n"
        "> Guest: I simply had had enough. I'd had enough of this guy. I had just had enough of him."
    )


def test_bare_splices_of_a_transcript():
    """A transcript is all tape, so every heading is a bare splice."""
    doc = parsed("transcript.md")
    splices = doc.bare_splices()
    assert [s.heading for s in splices] == [
        "A Early Life and Self-Description *", "End",
        "B1 First Trouble **", "End",
        "B2 First Trouble **", "C Stress and Anxiety **",
    ]
