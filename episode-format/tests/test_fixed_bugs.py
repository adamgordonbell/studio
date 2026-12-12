"""Bugs that were pinned in test_pinned_quirks.py and are now fixed.

Each test states the wanted behaviour.
"""

import pytest

from episode_format import paragraph_parser as pp
from episode_format import token
from episode_format.classes import Document, Paragraph
from episode_format.token import TokenType


def paragraphs(src):
    doc = pp.document_from_str(src)
    return [p for sec in doc.sections for ss in sec.subsections for p in ss.paragraphs]


def sentences(src):
    return [(p.speaker, [s.text for s in p.sentences]) for p in paragraphs(src)]


def stable(src):
    """The written form, after checking that re-reading and writing it again changes nothing."""
    once = pp.document_from_str(src).raw_string()
    assert pp.document_from_str(once).raw_string() == once
    return once


# --- 1. speakerless quotes -----------------------------------------------

def test_speakerless_quote_round_trips_without_a_label():
    """`> text` is a quoted document or unlabelled tape (published transcripts have them)."""
    once = stable("# H\n\n> Adam: One:\n>\n> two.\n\n> Losslessly compress the file.\n")
    assert once.endswith("> Adam: One:\n\n> two.\n\n> Losslessly compress the file.")


def test_speakerless_quote_is_a_quote_paragraph_with_an_empty_speaker():
    (p,) = paragraphs("# H\n\n> Read aloud. Twice.\n")
    assert (p.type, p.speaker) == (TokenType.QUOTE_LINE, "")
    assert p.raw_string() == "> Read aloud. Twice."
    assert p.line_no_string() == "> Read aloud. Twice. (3)"
    assert p.sentence_no_string() == "> Read aloud. (3.1) Twice. (3.2)"


def test_convert_to_paragraph_builds_a_speakerless_quote():
    p = pp.convert_to_paragraph(TokenType.QUOTE_LINE, 7, "", "Read aloud.")
    assert (p.type, p.speaker, p.raw_string()) == (TokenType.QUOTE_LINE, "", "> Read aloud.")
    labelled = pp.convert_to_paragraph(TokenType.QUOTE_LINE, 7, "Sam", "Read aloud.")
    assert (labelled.speaker, labelled.raw_string()) == ("Sam", "> Sam: Read aloud.")


# --- 2. empty sections ---------------------------------------------------

def test_heading_with_nothing_under_it_is_an_empty_section():
    doc = pp.document_from_str("# H\n\nOne.\n\n## Tail\n")
    assert [(s.heading, s.subheading, len(s.subsections)) for s in doc.sections] == [
        ("H", None, 1), ("H", "Tail", 0)]
    assert stable("# H\n\nOne.\n\n## Tail\n").endswith("# H\n\nOne.\n\n## Tail")


def test_document_that_is_only_a_heading():
    doc = pp.document_from_str("# H\n")
    assert [(s.heading, s.subheading, s.subsections) for s in doc.sections] == [("H", None, [])]
    assert stable("# H\n").endswith("# H")


def test_heading_directly_after_a_heading_leaves_an_empty_section():
    doc = pp.document_from_str("# A\n# B\n\nOne.\n")
    assert [(s.heading, s.subheading, len(s.subsections)) for s in doc.sections] == [
        ("A", None, 0), ("B", None, 1)]
    assert stable("# A\n# B\n\nOne.\n").endswith("# A\n\n# B\n\nOne.")


def test_subheading_then_heading():
    src = "# clean export\n\n> Adam: Bye.\n\n## Follow up\n\n# audio sequence\n\n> Adam: Hey.\n"
    doc = pp.document_from_str(src)
    assert [(s.heading, s.subheading, len(s.subsections)) for s in doc.sections] == [
        ("clean export", None, 1), ("clean export", "Follow up", 0), ("audio sequence", None, 1)]
    assert stable(src).endswith("> Adam: Bye.\n\n## Follow up\n\n# audio sequence\n\n> Adam: Hey.")


def test_empty_subsections_in_a_row():
    doc = pp.document_from_str("# A\n\n## One\n## Two\n\nText.\n\n## Three\n\n## End\n")
    assert [(s.heading, s.subheading, len(s.subsections)) for s in doc.sections] == [
        ("A", "One", 0), ("A", "Two", 1), ("A", "Three", 0), ("A", "End", 0)]
    stable("# A\n\n## One\n## Two\n\nText.\n\n## Three\n\n## End\n")


def test_heading_with_its_subheading_is_still_one_section():
    doc = pp.document_from_str("# A\n## One\n\nText.\n")
    assert [(s.heading, s.subheading, len(s.subsections)) for s in doc.sections] == [("A", "One", 1)]


def test_the_same_heading_twice_in_a_row_is_still_read_once():
    doc = pp.document_from_str("# A\n# A\n## One\n## One\n\nText.\n")
    assert [(s.heading, s.subheading, len(s.subsections)) for s in doc.sections] == [("A", "One", 1)]


def test_views_and_walks_cope_with_empty_sections():
    doc = pp.document_from_str("# A\n\n> Adam: a.\n\n## Empty\n\n## B\n\n> Adam: b.\n")
    assert len(doc.subsections()) == 1          # the two quote blocks still merge
    assert "## Empty" in doc.line_no_string() and "## Empty" in doc.sentence_no_string()
    assert doc.transitions() == []
    assert len(doc.bare_splices()) == 1         # same as without the empty heading


# --- 3. sentence endings -------------------------------------------------

@pytest.mark.parametrize("text, expected", [
    ("Really?! Yes.", ["Really?!", "Yes."]),
    ("Really!? Yes.", ["Really!?", "Yes."]),
    ("(Really?) Yes.", ["(Really?)", "Yes."]),
    ("(Really!) Yes.", ["(Really!)", "Yes."]),
    ("(Really.) Yes.", ["(Really.)", "Yes."]),
    ("He said (really?!) and left.", ["He said (really?!)", "and left."]),
    ('"Why?" she asked. "No!"', ['"Why?"', "she asked.", '"No!"']),
])
def test_sentence_endings_split_in_quotes_and_narration(text, expected):
    assert sentences(f"# H\n\n> Adam: {text}\n") == [("Adam", expected)]
    assert sentences(f"# H\n\n{text}\n") == [("", expected)]
    assert stable(f"# H\n\n> Adam: {text}\n\n{text}\n").endswith(f"> Adam: {text}\n\n{text}")


@pytest.mark.parametrize("ending", ["?!", "!?", "?)", "!)", ".)", "?!)", ".'\"", '?"', ".]", ".)~~"])
def test_line_ending_in_closing_punctuation_gets_no_extra_period(ending):
    """A line ending `good.'"` used to gain a period the grammar then rejected."""
    assert token.add_period(f"so it was{ending}") == f"so it was{ending}"
    assert stable(f"# H\n\n> Adam: so it was{ending}\n").endswith(f"> Adam: so it was{ending}")


def test_line_ending_in_a_bare_closer_still_gets_a_period():
    assert token.add_period("(an aside)") == "(an aside)."
    assert token.add_period('he said "no"') == 'he said "no".'


def test_fallback_for_unsplittable_narration_keeps_the_line_whole():
    """Narration with no word before its punctuation has no sentence the grammar
    can find. It is kept as one sentence: no leading space, nothing cut off the
    end, whatever the width of the line number."""
    assert sentences("?!") == [("", ["?!"])]                       # line 1
    far = "# H\n" + "\n" * 118 + "?!\n"                            # line 120
    (p,) = paragraphs(far)
    assert (p.line_no, [s.text for s in p.sentences]) == (120, ["?!"])
    assert stable(far).endswith("?!")


# --- parentheses in headings ---------------------------------------------

@pytest.mark.parametrize("heading", [
    "Atmosphere (H)",
    "Atmosphere (H) more",
    "Heading with a stray (paren",
    "ABAX The job I didn't believe in - the one I did (parked; AE says it)",
    "(Aside) opening paren",
    "B1 First Trouble **",
    "Year (2024)",
])
def test_parentheses_inside_a_heading(heading):
    assert pp.document_from_str(f"## {heading}\n\nOne.\n").sections[0].subheading == heading
    assert pp.document_from_str(f"# {heading}\n\nOne.\n").sections[0].heading == heading
    assert stable(f"# Arc\n## {heading}\n\nOne.\n").endswith(f"## {heading}\n\nOne.")


# --- 13. shared default lists --------------------------------------------

def test_default_lists_are_not_shared_between_instances():
    a, b = Paragraph("NARRATION", 1), Paragraph("NARRATION", 2)
    assert a.sentences == [] and a.sentences is not b.sentences
    assert Document().sections == [] and Document().sections is not Document().sections


def test_bare_splice_seen_across_an_empty_section():
    # An empty heading between two tape blocks must not hide the splice.
    doc = pp.document_from_str(
        "# Arc\n\n## One\n\n> Adam: First bit.\n\n## Empty\n\n## Two\n\n> Adam: Second bit.\n"
    )
    splices = doc.bare_splices()
    assert len(splices) == 1
    assert splices[0].heading == "Two"
