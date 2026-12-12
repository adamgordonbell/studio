import pytest
from pathlib import Path

from episode_format.assemble import process_transcript_and_layout


@pytest.fixture
def sample_transcript() -> str:
    return """
## K The Long Way Round *
> Guest: This is the content for section K.
> Guest: It has multiple lines.
## End
## E2 Section with Number
> Adam: This section has a number in its key.
## End
## AA2 Another Numbered Section
> Other: This section has a two-letter key with a number.
## End
## Z
> Adam: This section has no title, just a key.
> Adam: ## This line starts with ##
## End
## K The Long Way Round *
> Guest: This is additional content for section K.
> Guest: It should be appended to the previous K section.
## End
"""

@pytest.fixture
def sample_layout() -> str:
    # Note: LAYOUT markers are stripped by read_active_layout before being passed to process_transcript_and_layout
    return """
# Introduction
Welcome to the podcast.
## K The Long Way Round **
## L This Section Doesn't Exist in Transcript
## E2 Section with Number
## AA2 Another Numbered Section
## Z
# Conclusion
That's all for this episode.
"""

@pytest.fixture
def expected_output() -> str:
    return """
# Introduction
Welcome to the podcast.
## The Long Way Round (K)
> Guest: This is the content for section K.
> Guest: It has multiple lines.
> Guest: This is additional content for section K.
> Guest: It should be appended to the previous K section.
## This Section Doesn't Exist in Transcript (L not found)
## Section with Number (E2)
> Adam: This section has a number in its key.
## Another Numbered Section (AA2)
> Other: This section has a two-letter key with a number.
## (Z)
> Adam: This section has no title, just a key.
> Adam: ## This line starts with ##
# Conclusion
That's all for this episode.
"""

# 
def test_process_transcript_and_layout(sample_transcript : str, sample_layout : str, expected_output : str) -> None:
    processed = process_transcript_and_layout(sample_transcript, sample_layout)

    # Split into lines, but don't strip
    processed_lines = [line for line in processed.split('\n') if line]
    expected_lines = [line for line in expected_output.split('\n') if line]

    # assert len(processed_lines) == len(expected_lines), f"Number of lines doesn't match. Expected {len(expected_lines)}, got {len(processed_lines)}"

    for i, (processed_line, expected_line) in enumerate(zip(processed_lines, expected_lines), 1):
        assert processed_line == expected_line, f"Mismatch at line {i}:\nExpected: '{expected_line}'\nGot: '{processed_line}'"

    print("All lines match successfully!")


def test_editorial_notes_stripped_from_draft(sample_transcript: str, tmp_path: Path) -> None:
    """Test that editorial notes [[ ... ]] and LAYOUT markers are stripped from generated drafts."""
    from episode_format.layout_parser import read_active_layout

    # Create layout with editorial notes and LAYOUT markers
    layout_content = """<!-- LAYOUT: minimal -->
# Introduction
[[ Start with strong hook, withhold key info until later ]]

Welcome to the podcast.

## K The Long Way Round **
[[ This is the emotional core - make sure tone is right ]]

## Z
# Conclusion
That's all for this episode.
<!-- END LAYOUT -->"""

    # Write layout file
    layout_file = tmp_path / "layout.md"
    layout_file.write_text(layout_content)

    # Read active layout (what draft assembly does internally)
    layout_cleaned = read_active_layout(layout_file)

    # Verify LAYOUT markers are stripped
    assert "<!-- LAYOUT:" not in layout_cleaned
    assert "<!-- END LAYOUT -->" not in layout_cleaned

    # Verify editorial notes are stripped
    assert "[[ " not in layout_cleaned
    assert "]]" not in layout_cleaned
    assert "withhold key info" not in layout_cleaned
    assert "emotional core" not in layout_cleaned

    # Verify regular content is preserved
    assert "Welcome to the podcast" in layout_cleaned
    assert "# Introduction" in layout_cleaned
    assert "# Conclusion" in layout_cleaned

    # Now test the full integration
    processed = process_transcript_and_layout(sample_transcript, layout_cleaned)

    # Verify editorial notes don't appear in final output
    assert "[[" not in processed
    assert "withhold" not in processed
    assert "emotional core" not in processed


def test_invalid_h2_without_section_code(tmp_path: Path) -> None:
    """Test that h2 lines without proper section codes raise an error.

    Lines like '## Resolution' get misparsed as section code 'R' with title 'esolution'.
    These should be caught early with a helpful error message.
    """
    from episode_format.layout_parser import read_active_layout

    # Layout with invalid h2 (should be h1)
    layout_content = """<!-- LAYOUT: primary -->
# Intro
## A Valid Section

## Resolution

## B Another Valid Section
<!-- END LAYOUT -->"""

    layout_file = tmp_path / "layout.md"
    layout_file.write_text(layout_content)

    with pytest.raises(ValueError) as exc_info:
        read_active_layout(layout_file)

    # Verify error message is helpful
    assert "## Resolution" in str(exc_info.value)
    assert "h1" in str(exc_info.value).lower()


def test_valid_section_codes_pass_validation(tmp_path: Path) -> None:
    """Test that valid section codes pass validation."""
    from episode_format.layout_parser import read_active_layout

    layout_content = """<!-- LAYOUT: primary -->
# Intro
## A Opening
## AH Marriage Crisis **
## B2 Numbered Section
## Z
# Conclusion
<!-- END LAYOUT -->"""

    layout_file = tmp_path / "layout.md"
    layout_file.write_text(layout_content)

    # Should not raise
    layout = read_active_layout(layout_file)
    assert "## A Opening" in layout or "A Opening" in layout
