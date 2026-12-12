from pathlib import Path

import pytest

from episode_format import paragraph_parser, token, util
from episode_format.paragraph_parser import document_from_file
from episode_format.token import TokenType


DATA = Path(__file__).parent / 'data'


class TestDocument:

    @pytest.mark.parametrize("test_md_file", [str(DATA / 'test4.md'), str(DATA / 'test6.md')])
    # 
    def test_document_round_trip_integrity(self, test_md_file : str) -> None:
        """
        Verify document parsing and reconstruction by round-tripping the content
        and comparing the result with the original.
        """

        def match(orginal : str, generated : str) -> bool:
            if orginal.strip() != generated.strip():
                return token.add_period(orginal.strip()) == generated.strip()
            return True

        print(f"Testing input:{test_md_file}")
        generated_lines = document_from_file(test_md_file).raw_string().split("\n")

        with open(test_md_file, 'r') as original_file:
            original_lines = original_file.readlines()
        # Compare each line and report the first non-matching line
        for line_number, (original_line, generated_line) in enumerate(zip(original_lines, generated_lines), start=1):
            if not match(original_line,generated_line):
                pytest.fail(f"Line {line_number} doesn't match:\nOriginal: {original_line.strip()}\nGenerated: {generated_line}")

    # 
    def test_parse_bullet_point_feedback_document(self) -> None:
        """
        Test the parser's ability to handle a document with bullet-pointed feedback or editing suggestions.
        """
        doc = util.trim_indent("""

        - Sentence 367.1 "> Adam: here you go." should be dropped.

        - Sentence 39.2 "It was a long walk." should be removed.

        - Sentence 39.4 "Nobody had a map." should be removed.

        - Sentence 45.2 "And there's that moment." should be removed.

        - Sentence 47.2 "3." should be removed.

        - Sentence 53.2 "But yeah." should be removed.

        - Sentence 61.3 "It was the usual way for a while, I guess, 25 or 30 years ago." should be removed.
        None to remove
        - Sentence 73.2 "That was the thing!" should be dropped.

        - Sentence 77.1 "And." should be dropped.

        - Sentence 81.2 "And it took longer than it should." should be dropped as it's redundant with 81.1.

        - Sentences 87.1 to 87.8 are a series of fragments that add no value and should be dropped.

        - Sentence 91.1 "Right?" should be dropped.
        - Sentence 101.2 "Everything is." should be removed.

        - Sentence 103.2 "And." should be removed.

        - Sentence 109.3 "Right?" should be removed.

        - Sentence 121.2 "~~including the first one,~~ right?" should be dropped as it's crossed out.

        - Sentence 129.2 "Like what." should be dropped.

        """)
        paragraph_parser.to_sections(doc)

    # 
    def test_document_structure_and_transitions(self) -> None:
        doc = util.trim_indent("""
        ## Introduction

        Welcome to the podcast. Today we have a special guest.

        ## Interview

        > Guest: Hello, can you hear me?

        > Adam: I can hear you. How are you?

        That's guest. And he started in School.

        > Guest: It's true I was in school

        > Guest: Well, it's a complex field with many challenges.

        ## Outro

        That was Guest. Thanks for sharing with us.

        And thanks to you for listening.
        """)

        sections = paragraph_parser.to_sections(doc)
        document = paragraph_parser.Document(sections)

        # Test document structure
        assert len(document.sections) == 3
        assert document.sections[0].subheading == "Introduction"
        assert document.sections[1].subheading == "Interview"
        assert document.sections[2].subheading == "Outro"

        # Test subsections
        subsections = document.subsections()
        assert len(subsections) == 5

        # Test transitions
        transitions = document.transitions()
        assert len(transitions) == 4
        assert len(document.transitions_in()) == 2
        assert len(document.transitions_out()) == 2

        # Test first transition
        first_transition = transitions[0]
        assert first_transition.prev.type == TokenType.NARRATION_LINE
        assert first_transition.next.type == TokenType.QUOTE_LINE
        assert "Welcome to the podcast" in first_transition.context()
        assert "Hello, can you hear me?" in first_transition.context()
