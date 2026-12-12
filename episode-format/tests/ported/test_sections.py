from pathlib import Path
import pytest

from episode_format import paragraph_parser
from episode_format.token import Token, TokenType

_ = pytest

def test_convert_to_sections1() -> None:
    tokens = [
        Token(TokenType.HEADING, 'Heading 1', 1),
        Token(TokenType.SUBHEADING, 'Subheading 1.1', 2),
        Token(TokenType.QUOTE_LINE, 'Adam: This is the first section.', 3),
        Token(TokenType.QUOTE_LINE, 'Adam: This is the first section.', 4),
    ]

    sections = paragraph_parser.convert_to_document(tokens)

    assert len(sections) == 1
    assert sections[0].heading == 'Heading 1'
    assert sections[0].subheading == 'Subheading 1.1'
    assert len(sections[0].subsections) == 1
    assert len(sections[0].subsections[0].paragraphs) == 2
    assert sections[0].subsections[0].paragraphs[0].raw_string() == '> Adam: This is the first section.'

def test_convert_to_sections2() -> None:
    tokens = [
        Token(TokenType.HEADING, 'Heading 1', 1),
        Token(TokenType.SUBHEADING, 'Subheading 1.1', 2),
        Token(TokenType.NARRATION_LINE, 'This is the first section. 1', 3),
        Token(TokenType.NARRATION_LINE, 'This is the first section. 2', 3),
        Token(TokenType.QUOTE_LINE, 'Adam: This is the first section.', 3),
        Token(TokenType.SUBHEADING, 'Subheading 1.2', 2),
        Token(TokenType.QUOTE_LINE, 'Adam: This is the second section.', 3),
        Token(TokenType.NARRATION_LINE, 'This is the second section.', 3),
        Token(TokenType.QUOTE_LINE, 'Adam: This is the second section.', 3),
        Token(TokenType.QUOTE_LINE, 'NotAdam: This is the second section.', 3),
        Token(TokenType.HEADING, 'Heading 3', 1),
        Token(TokenType.NARRATION_LINE, 'This is the third section.', 3),
        Token(TokenType.NARRATION_LINE, 'This is the third section.', 3),
        Token(TokenType.NARRATION_LINE, 'This is the third section.', 3),
    ]

    sections = paragraph_parser.convert_to_document(tokens)

    assert len(sections) == 3
    assert sections[0].heading == 'Heading 1'
    assert sections[0].subheading == 'Subheading 1.1'
    assert len(sections[0].subsections) == 2

    assert sections[1].heading == 'Heading 1'
    assert sections[1].subheading == 'Subheading 1.2'
    assert len(sections[1].subsections) == 3
    assert len(sections[1].subsections[2].paragraphs) == 2

    assert sections[2].heading == 'Heading 3'
    assert sections[2].subheading is None
    assert len(sections[2].subsections) == 1

# 
def test_sections_from_file() -> None:
    file_path = str(Path(__file__).parent / "data" / "test1_head.md")
    sections = paragraph_parser.document_from_file(file_path).sections
    # for each section, validate head, subheading, first 4 and last 4 words
    expected_sections = [
        ("Intro", None, "Hi, this is CoRecursive,", "five six seven eight."),
        ("Setup", "Intro", "But these things happen,", "know that bugs happen."),
    ]
    for section, (expected_heading, expected_subheading, expected_start, expected_end) in zip(sections, expected_sections):
        assert section.heading == expected_heading, f"Section heading does not match. Section: {section.heading}, Expected: {expected_heading}."
        assert section.subheading == expected_subheading, f"Section subheading does not match. Section: {section.subheading}, Expected: {expected_subheading}."
        body_words = section.body().split()
        expected_start_words = expected_start.split()
        expected_end_words = expected_end.split()
        assert ' '.join(body_words[:4]) == ' '.join(expected_start_words), f"Section body start does not match. Start: {' '.join(body_words[:4])}, Expected: {expected_start}."
        assert ' '.join(body_words[-4:]) == ' '.join(expected_end_words), f"Section body end does not match. End: {' '.join(body_words[-4:])}, Expected: {expected_end}."
