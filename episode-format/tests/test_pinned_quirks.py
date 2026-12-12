"""Behaviour that looks wrong, pinned as it is.

Nothing here is endorsed. Each test records what the parser does today, so a
later fix shows up as a deliberate test change and importers can be checked
against it.

The ones that have since been fixed moved to tests/test_fixed_bugs.py and
tests/test_write_back.py, which pin the wanted behaviour.
"""

import logging

import pytest

from episode_format import paragraph_parser as pp
from episode_format import token
from episode_format.classes import Document, Paragraph
from episode_format.token import TokenType


@pytest.fixture(autouse=True)
def quiet_parser_logging():
    # a failed parse logs the whole input at ERROR
    logging.disable(logging.CRITICAL)
    yield
    logging.disable(logging.NOTSET)


def sentences(src):
    doc = pp.document_from_str(src)
    return [(p.speaker, [s.text for s in p.sentences])
            for sec in doc.sections for ss in sec.subsections for p in ss.paragraphs]


# --- serialising ---------------------------------------------------------

def test_struck_out_heading_is_narration():
    """A draft whose first arc was cut opens with `~~# Intro~~`. The grammar
    reads the line as struck narration; `episode-format lint` and the Descript
    build's draft check report it."""
    doc = pp.document_from_str("~~# Intro~~\n\n~~Hello there.~~\n")
    assert doc.sections[0].heading is None
    assert sentences("~~# Intro~~\n\n~~Hello there.~~\n")[0] == ("", ["~~# Intro~~"])


def test_heading_sentence_numbers_are_guessed_from_the_first_paragraph():
    """sentence_no_string labels a heading (first paragraph line - 3).1, whatever
    line the heading is on. Here the heading is on line 1."""
    out = pp.document_from_str("# H\n\n\n\n\n\n\nOne.\n").sentence_no_string()
    assert "# H (5.1)" in out and "One. (8.1)" in out


# --- tokenising ----------------------------------------------------------

def test_every_heading_deeper_than_one_is_a_subheading():
    assert token.tokenize_line("#### Deep", 1).token_type == TokenType.SUBHEADING
    assert pp.document_from_str("#### Deep\n\nOne.\n").raw_string().endswith("## Deep\n\nOne.")


def test_add_period_rewrites_line_endings():
    """What the grammar is given, not what is written back (test_write_back.py)."""
    assert token.add_period("well...") == "well."        # ellipsis removed
    assert token.add_period("well, um,") == "well, um."  # comma replaced
    assert token.add_period("well—") == "well—."         # em dash kept, period added
    assert token.add_period("well --") == "well -."      # one hyphen of two removed


# --- sentence grammar ----------------------------------------------------

def test_abbreviations_split_sentences():
    assert sentences("# H\n\nDr. Smith went to St. Louis.\n") == [
        ("", ["Dr.", "Smith went to St.", "Louis."])]


def test_end_marker_is_a_section_named_end():
    doc = pp.document_from_str("# H\n\n## A One\n\n> Adam: a.\n\n## End\n\n> Adam: b.\n")
    assert [s.subheading for s in doc.sections] == ["A One", "End"]


# --- classes -------------------------------------------------------------

def test_subsections_of_an_empty_document_raises():
    assert pp.document_from_str("").sections == []
    with pytest.raises(IndexError):
        Document([]).subsections()


# --- found by the catalogue check ----------------------------------------

def test_period_inside_a_strikeout_does_not_split():
    """The grammar can read `.~~` either way; which it picks depends on the line."""
    assert sentences("# H\n\n~~Gone.~~ Yes.\n") == [("", ["~~Gone.~~ Yes."])]
