"""Tests for layout_parser.py - multi-layout support and editorial notes."""

import pytest
from pathlib import Path
from episode_format.layout_parser import (
    strip_editorial_notes,
    extract_layout_sections,
    read_active_layout,
    read_all_layouts,
    combine_layouts,
)


class TestStripEditorialNotes:
    """Test editorial note stripping."""

    def test_simple_editorial_note(self):
        content = "Some text [[ This is a note ]] more text"
        result = strip_editorial_notes(content)
        assert result == "Some text  more text"

    def test_multiline_editorial_note(self):
        content = """# Heading
[[ This is a
multi-line
note ]]
## Section"""
        result = strip_editorial_notes(content)
        assert "This is a" not in result
        assert "# Heading" in result
        assert "## Section" in result

    def test_multiple_editorial_notes(self):
        content = "[[ Note 1 ]] text [[ Note 2 ]] more [[ Note 3 ]]"
        result = strip_editorial_notes(content)
        assert "Note" not in result
        assert "text" in result
        assert "more" in result

    def test_empty_editorial_note(self):
        content = "Text [[ ]] more"
        result = strip_editorial_notes(content)
        assert result == "Text  more"

    def test_no_editorial_notes(self):
        content = "Just regular text"
        result = strip_editorial_notes(content)
        assert result == content


class TestExtractLayoutSections:
    """Test layout section extraction."""

    def test_legacy_file_no_markers(self):
        content = "# Layout\n## A Section"
        result = extract_layout_sections(content)
        assert result == content

    def test_extract_first_layout(self):
        content = """<!-- LAYOUT: minimal -->
# Intro
## A Section
<!-- END LAYOUT -->

<!-- LAYOUT: full -->
# Full Intro
## B Section
<!-- END LAYOUT -->"""
        result = extract_layout_sections(content, name=None)
        assert "# Intro" in result
        assert "## A Section" in result
        assert "# Full Intro" not in result

    def test_extract_named_layout(self):
        content = """<!-- LAYOUT: minimal -->
# Intro
## A Section
<!-- END LAYOUT -->

<!-- LAYOUT: full -->
# Full Intro
## B Section
<!-- END LAYOUT -->"""
        result = extract_layout_sections(content, name='full')
        assert "# Full Intro" in result
        assert "## B Section" in result
        assert "# Intro" not in result

    def test_extract_nonexistent_layout(self):
        content = """<!-- LAYOUT: minimal -->
# Intro
<!-- END LAYOUT -->"""
        with pytest.raises(ValueError, match="Layout 'missing' not found"):
            extract_layout_sections(content, name='missing')

    def test_extract_with_spaces_in_marker(self):
        content = """<!-- LAYOUT:  minimal  -->
# Intro
<!-- END LAYOUT -->"""
        result = extract_layout_sections(content, name='minimal')
        assert "# Intro" in result


class TestReadActiveLayout:
    """Test reading active layout with editorial notes stripped."""

    def test_read_with_editorial_notes(self, tmp_path):
        layout_file = tmp_path / "layout.md"
        layout_file.write_text("""<!-- LAYOUT: minimal -->
# Intro
[[ Start strong, withhold diagnosis ]]

## A Section **
<!-- END LAYOUT -->""")

        result = read_active_layout(layout_file)
        assert "# Intro" in result
        assert "## A Section **" in result
        assert "withhold diagnosis" not in result
        assert "[[" not in result

    def test_read_strips_html_comments(self, tmp_path):
        layout_file = tmp_path / "layout.md"
        layout_file.write_text("""<!-- LAYOUT: minimal -->
# Intro
<!-- This is an HTML comment -->
## A Section
<!-- END LAYOUT -->""")

        result = read_active_layout(layout_file)
        assert "# Intro" in result
        assert "## A Section" in result
        assert "This is an HTML comment" not in result

    def test_read_legacy_file(self, tmp_path):
        layout_file = tmp_path / "layout.md"
        layout_file.write_text("""# Intro
<!-- Old style comment -->
## A Section""")

        result = read_active_layout(layout_file)
        assert "# Intro" in result
        assert "## A Section" in result
        assert "Old style comment" not in result

    def test_read_first_layout_only(self, tmp_path):
        layout_file = tmp_path / "layout.md"
        layout_file.write_text("""<!-- LAYOUT: minimal -->
# Intro
## A Section
<!-- END LAYOUT -->

<!-- LAYOUT: full -->
# Full Version
## B Section
<!-- END LAYOUT -->""")

        result = read_active_layout(layout_file)
        assert "# Intro" in result
        assert "## A Section" in result
        assert "# Full Version" not in result
        assert "## B Section" not in result


class TestReadAllLayouts:
    """Test reading all layouts from a file."""

    def test_read_multiple_layouts(self, tmp_path):
        layout_file = tmp_path / "layout.md"
        layout_file.write_text("""<!-- LAYOUT: minimal -->
# Intro
[[ Editorial note ]]
## A Section
<!-- END LAYOUT -->

<!-- LAYOUT: full -->
# Full Intro
[[ Another note ]]
## B Section
<!-- END LAYOUT -->""")

        layouts = read_all_layouts(layout_file)
        assert len(layouts) == 2
        assert 'minimal' in layouts
        assert 'full' in layouts
        assert '[[ Editorial note ]]' in layouts['minimal']
        assert '[[ Another note ]]' in layouts['full']

    def test_read_legacy_file_as_default(self, tmp_path):
        layout_file = tmp_path / "layout.md"
        layout_file.write_text("""# Intro
## A Section""")

        layouts = read_all_layouts(layout_file)
        assert len(layouts) == 1
        assert 'default' in layouts
        assert '# Intro' in layouts['default']


class TestCombineLayouts:
    """Test combining layouts when writing back."""

    def test_update_active_preserve_others(self, tmp_path):
        layout_file = tmp_path / "layout.md"

        # Simulate existing layouts
        all_layouts = {
            'minimal': '# Intro\n## A Section',
            'full': '# Full Intro\n## B Section\n## C Section'
        }

        new_active = '# Updated Intro\n[[ New note ]]\n## A1 Section'

        combine_layouts(new_active, all_layouts, layout_file)

        # Read back and verify
        content = layout_file.read_text()

        # Should have both layouts
        assert '<!-- LAYOUT: minimal -->' in content
        assert '<!-- LAYOUT: full -->' in content

        # First layout should be updated
        assert '# Updated Intro' in content
        assert '[[ New note ]]' in content
        assert '## A1 Section' in content

        # Second layout should be preserved
        assert '# Full Intro' in content
        assert '## B Section' in content
        assert '## C Section' in content

    def test_write_legacy_as_new_format(self, tmp_path):
        layout_file = tmp_path / "layout.md"

        all_layouts = {'default': '# Old Format\n## A Section'}
        new_active = '# Updated Format\n## A1 Section'

        combine_layouts(new_active, all_layouts, layout_file)

        content = layout_file.read_text()
        assert '<!-- LAYOUT: default -->' in content
        assert '# Updated Format' in content
        assert '## A1 Section' in content

    def test_preserve_layout_order(self, tmp_path):
        layout_file = tmp_path / "layout.md"

        all_layouts = {
            'first': '# First',
            'second': '# Second',
            'third': '# Third'
        }

        new_active = '# Updated First'

        combine_layouts(new_active, all_layouts, layout_file)

        content = layout_file.read_text()

        # Find positions
        first_pos = content.find('<!-- LAYOUT: first -->')
        second_pos = content.find('<!-- LAYOUT: second -->')
        third_pos = content.find('<!-- LAYOUT: third -->')

        assert first_pos < second_pos < third_pos
        assert '# Updated First' in content
        assert '# Second' in content
        assert '# Third' in content


class TestEdgeCases:
    """Test edge cases and error handling."""

    def test_nested_brackets_in_editorial_notes(self):
        content = "Text [[ Note with [nested] brackets ]] more"
        result = strip_editorial_notes(content)
        # This should only remove the outer brackets
        assert "[nested]" not in result or "Note with" not in result

    def test_editorial_notes_with_special_chars(self):
        content = "Text [[ Note with $pecial &*() chars! ]] more"
        result = strip_editorial_notes(content)
        assert "$pecial" not in result
        assert "chars!" not in result

    def test_whitespace_preservation(self):
        content = """# Heading

[[ Note ]]

## Section"""
        result = strip_editorial_notes(content)
        # Should preserve blank lines
        assert "\n\n" in result
