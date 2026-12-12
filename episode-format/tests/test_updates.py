"""The edit operations a tool performs on a parsed document.

Replace one paragraph and write Document.raw_string() to the next draft;
replace a speaker block's subsection; rebuild a section from text.
"""

from conftest import fixture_text

from episode_format import paragraph_parser as pp
from episode_format.classes import Document, Paragraph
from episode_format.token import TokenType


def test_replace_paragraph_and_write_back():
    doc = pp.document_from_str(fixture_text("draft.md"))
    before = doc.raw_string()
    sub = doc.sections[1].subsections[0]
    old = sub.paragraphs[1]
    assert old.raw_string() == "I don't always ask for help when I need some because I wanna figure it out on my own."

    new = pp.convert_to_paragraph(TokenType.NARRATION_LINE, old.line_no,
                                  sentences="I rarely ask for help. I like to figure it out alone")
    sub.replace_paragraph(1, new)

    assert [s.text for s in new.sentences] == ["I rarely ask for help.", "I like to figure it out alone."]
    assert new.line_no == old.line_no
    after = doc.raw_string()
    assert after == before.replace(old.raw_string(), "I rarely ask for help. I like to figure it out alone.")
    # the edited document is still a fixed point of parse -> serialise
    assert pp.document_from_str(after).raw_string() == after


def test_replace_quote_paragraph_keeps_speaker():
    doc = pp.document_from_str(fixture_text("draft.md"))
    sub = doc.sections[0].subsections[0]
    old = sub.paragraphs[1]
    new = pp.convert_to_paragraph(TokenType.QUOTE_LINE, old.line_no, old.speaker, "Right. Yeah.")
    sub.replace_paragraph(1, new)
    assert new.raw_string() == "> Guest: Right. Yeah."
    assert "> Guest: Right. Yeah.\n\n> Guest: If you're not building relationships" in doc.raw_string()


def test_replace_paragraph_out_of_range_is_silent():
    doc = pp.document_from_str(fixture_text("draft.md"))
    before = doc.raw_string()
    doc.sections[0].subsections[0].replace_paragraph(99, Paragraph(TokenType.NARRATION_LINE, 1))
    assert doc.raw_string() == before


def test_speaker_blocks_and_replace_subsection():
    doc = pp.document_from_str(fixture_text("draft.md"))
    section = doc.sections[0]
    blocks = section.subsections[0].speaker_blocks()
    assert [(b.speaker, len(b.paragraphs)) for b in blocks] == [("Adam", 1), ("Guest", 2)]

    merged = pp.to_subsection("> Adam: I found computers easier than people.\n\n"
                              "> Guest: The things you work with are people.")
    section.replace_subsection(0, merged)
    assert doc.raw_string().startswith(
        "<!-- markdownlint-disable -->\n\n# Intro\n## Cold Open\n\n"
        "> Adam: I found computers easier than people.\n\n"
        "> Guest: The things you work with are people.\n\n"
        "## Real Intro\n\n"
        "But she's right, you know?")


def test_to_section_and_new_document():
    body = pp.document_from_str(fixture_text("draft.md")).sections[2].body()
    section = pp.to_section("The Job", "Coasting (D)", body)
    assert [ss.type for ss in section.subsections] == ["NARRATION", "QUOTE", "NARRATION", "QUOTE"]
    assert section.body() == body
    out = Document([section]).raw_string()
    assert out.startswith("<!-- markdownlint-disable -->\n\n# The Job\n## Coasting (D)\n\nThe problem is")
    assert section.string_with_headings().startswith("# The Job\n\n## Coasting (D)\n\nThe problem is")


def test_strikeouts_are_removed_on_request_with_nested_markers_left_behind():
    doc = pp.document_from_str(fixture_text("draft-struck.md"))
    paragraphs = doc.sections[0].subsections[0].paragraphs
    assert paragraphs[1].raw_string().startswith("~~If you build software,")
    assert paragraphs[1].raw_string().endswith("~~(reworded)~~.~~")
    # nested strike markers pair up from the left, so the note between them survives
    assert paragraphs[1].raw_string_without_strikeouts() == "(reworded)"
    assert paragraphs[1].text_without_strikeouts() == "(reworded)"
    assert paragraphs[1].word_count() == 18
    # a partly struck line keeps the rest
    kept = doc.sections[1].subsections[1].paragraphs[0].text_without_strikeouts()
    assert kept == "Uh, so I had to pay it.  I've just got to pay that. You know?"


def test_narrative_chunks_split_on_subheadings():
    doc = pp.document_from_str(fixture_text("transcript.md"))
    chunks = doc.get_narrative_chunks(chunk_lines=10)
    assert [c.splitlines()[0] for c in chunks] == [
        "## A Early Life and Self-Description * (8.1)",
        "## B1 First Trouble ** (18.1)",
        "## B2 First Trouble ** (28.1)",
    ]
    # everything before the first `## ` (the `# Heading` warm-up) is not in any chunk
    assert "to the auditor" not in "\n".join(chunks)
