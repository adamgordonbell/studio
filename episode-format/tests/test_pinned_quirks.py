"""Behaviour that looks wrong, pinned as it is.

Nothing here is endorsed. Each test records what the parser does today, so a
later fix shows up as a deliberate test change and importers can be checked
against it.

The ones that have since been fixed moved to tests/test_fixed_bugs.py, which
pins the wanted behaviour.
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

def test_repeated_subheading_is_dropped_on_output():
    out = pp.document_from_str("## A\n\nOne.\n\n## A\n\nTwo.\n").raw_string()
    assert out == "<!-- markdownlint-disable -->\n\n## A\n\nOne.\n\n\nTwo."


def test_bold_label_line_gets_a_period():
    assert "**Sam:**." in pp.document_from_str("# H\n\n**Sam:**\n\n> Read aloud.\n").raw_string()


def test_struck_out_heading_becomes_narration_with_a_period():
    """A draft whose first arc was cut opens with `~~# Intro~~`."""
    doc = pp.document_from_str("~~# Intro~~\n\n~~Hello there.~~\n")
    assert doc.sections[0].heading == "Heading"
    assert sentences("~~# Intro~~\n\n~~Hello there.~~\n")[0] == ("", ["~~# Intro~~."])


def test_hard_wrapped_paragraph_becomes_one_paragraph_per_line():
    assert pp.document_from_str("# H\n\nLine one\nline two.\n").raw_string().endswith(
        "Line one.\n\nline two.")


def test_heading_sentence_numbers_are_guessed_from_the_first_paragraph():
    """sentence_no_string labels a heading (first paragraph line - 3).1, whatever
    line the heading is on. Here the heading is on line 1."""
    out = pp.document_from_str("# H\n\n\n\n\n\n\nOne.\n").sentence_no_string()
    assert "# H (5.1)" in out and "One. (8.1)" in out


# --- tokenising ----------------------------------------------------------

def test_heading_loses_trailing_hash():
    assert token.tokenize_line("## Learning C#", 1).value == "Learning C"


def test_quote_loses_trailing_angle_bracket_and_list_trailing_dash():
    assert token.tokenize_line("> Adam: a -> b >", 1).value == "Adam: a -> b."
    assert token.tokenize_line("- well--", 1).value == "well."


def test_every_heading_deeper_than_one_is_a_subheading():
    assert token.tokenize_line("#### Deep", 1).token_type == TokenType.SUBHEADING
    assert pp.document_from_str("#### Deep\n\nOne.\n").raw_string().endswith("## Deep\n\nOne.")


def test_add_period_rewrites_line_endings():
    assert token.add_period("well...") == "well."        # ellipsis removed
    assert token.add_period("well, um,") == "well, um."  # comma replaced
    assert token.add_period("well—") == "well—."         # em dash kept, period added
    assert token.add_period("well --") == "well -."      # one hyphen of two removed


# --- sentence grammar ----------------------------------------------------

def test_abbreviations_split_sentences():
    assert sentences("# H\n\nDr. Smith went to St. Louis.\n") == [
        ("", ["Dr.", "Smith went to St.", "Louis."])]


def test_two_word_speaker_is_not_a_speaker():
    assert sentences("# H\n\n> Adam Bell: Hi there.\n") == [("", ["Adam Bell: Hi there."])]


def test_text_before_the_first_heading_gets_a_heading_called_heading():
    assert pp.document_from_str("One.\n").sections[0].heading == "Heading"
    # but a document that opens with `##` gets no heading at all
    assert pp.document_from_str("## Sub\n\nOne.\n").sections[0].heading is None


def test_end_marker_is_a_section_named_end():
    doc = pp.document_from_str("# H\n\n## A One\n\n> Adam: a.\n\n## End\n\n> Adam: b.\n")
    assert [s.subheading for s in doc.sections] == ["A One", "End"]


# --- classes -------------------------------------------------------------

def test_subsections_of_an_empty_document_raises():
    assert pp.document_from_str("").sections == []
    with pytest.raises(IndexError):
        Document([]).subsections()


# --- found by the catalogue check ----------------------------------------

def test_untitled_subheading_is_not_written_back():
    """A bare `##`: the section break is lost on the next read."""
    once = pp.document_from_str("# H\n\nOne.\n\n##\n\nTwo.\n").raw_string()
    assert once.endswith("One.\n\n\nTwo.")
    assert len(pp.document_from_str("# H\n\nOne.\n\n##\n\nTwo.\n").sections) == 2
    assert len(pp.document_from_str(once).sections) == 1


def test_period_inside_a_strikeout_does_not_split():
    """The grammar can read `.~~` either way; which it picks depends on the line."""
    assert sentences("# H\n\n~~Gone.~~ Yes.\n") == [("", ["~~Gone.~~ Yes."])]
