"""layout.md handling and draft assembly."""

from pathlib import Path

import pytest
from conftest import FIXTURES, check_golden, check_golden_json, fixture_text

from episode_format import assemble, json_io, layout_parser


def test_multi_layout_json():
    check_golden_json("layout.md.layout.json",
                      json_io.to_dict(fixture_text("layout.md"), "layout"))


def test_legacy_layout_json():
    check_golden_json("layout-legacy.md.layout.json",
                      json_io.to_dict(fixture_text("layout-legacy.md"), "layout"))


def test_multi_layout_structure():
    data = json_io.layout_to_dict(fixture_text("layout.md"))
    assert data["legacy"] is False
    assert data["active"] == "primary"
    assert [l["name"] for l in data["layouts"]] == ["primary", "minimal"]
    primary = data["layouts"][0]
    assert len(primary["notes"]) == 2
    assert [e["kind"] for e in primary["entries"]].count("arc") == 2
    assert [(e["key"], e["stars"]) for e in primary["entries"] if e["kind"] == "section"] == [
        ("W", 0), ("A", 1), ("B1", 2), ("C", 2)]
    assert "[[" not in "".join(e.get("text", "") for e in primary["entries"])


def test_read_all_layouts_and_active_layout():
    path = FIXTURES / "layout.md"
    layouts = layout_parser.read_all_layouts(path)
    assert list(layouts) == ["primary", "minimal"]
    assert "[[ Scene:" in layouts["primary"]          # notes kept
    active = layout_parser.read_active_layout(path)
    assert "[[" not in active and "<!--" not in active  # notes and markers stripped
    assert active.startswith("# Intro\nHi, this is CoRecursive")
    assert layout_parser.extract_layout_sections(path.read_text(), "minimal").startswith("# Trouble")
    with pytest.raises(ValueError, match="not found"):
        layout_parser.extract_layout_sections(path.read_text(), "nope")


def test_legacy_layout_reads_as_default():
    path = FIXTURES / "layout-legacy.md"
    assert list(layout_parser.read_all_layouts(path)) == ["default"]
    assert layout_parser.read_all_layouts(path)["default"] == path.read_text()
    # the markdownlint comment is stripped from the active layout; the text is not trimmed
    assert layout_parser.read_active_layout(path).startswith("\n# Intro\n")


def test_layout_json_round_trip(tmp_path: Path):
    """to-json -> from-json keeps every layout's text; block spacing is normalised
    to what combine_layouts writes."""
    src = fixture_text("layout.md")
    data = json_io.layout_to_dict(src)
    out = json_io.to_markdown(data)
    assert json_io.layout_to_dict(out) == data
    path = tmp_path / "layout.md"
    path.write_text(out)
    assert layout_parser.read_all_layouts(path) == layout_parser.read_all_layouts(FIXTURES / "layout.md")
    # a legacy layout comes back byte for byte
    legacy = fixture_text("layout-legacy.md")
    assert json_io.to_markdown(json_io.layout_to_dict(legacy)) == legacy


def test_combine_layouts_updates_active_and_keeps_the_rest(tmp_path: Path):
    """Rewriting the active layout leaves the others as they were."""
    path = tmp_path / "layout.md"
    path.write_text(fixture_text("layout.md"))
    layouts = layout_parser.read_all_layouts(path)
    layout_parser.combine_layouts("# Intro\n\nNew prose.\n\n## C Stress and Anxiety **", layouts, path)
    after = layout_parser.read_all_layouts(path)
    assert after["primary"] == "# Intro\n\nNew prose.\n\n## C Stress and Anxiety **"
    assert after["minimal"] == layouts["minimal"]
    json_out = json_io.layout_from_dict(json_io.layout_to_dict(path.read_text()))
    assert json_out == path.read_text()   # from-json writes combine_layouts' format


def test_combine_layouts_wraps_a_legacy_file_in_markers(tmp_path: Path):
    path = tmp_path / "layout.md"
    path.write_text(fixture_text("layout-legacy.md"))
    layouts = layout_parser.read_all_layouts(path)
    layout_parser.combine_layouts("# Intro\n\nNew.", layouts, path)
    assert path.read_text() == "<!-- LAYOUT: default -->\n# Intro\n\nNew.\n<!-- END LAYOUT -->\n"


def test_duplicate_layout_names_are_refused(tmp_path: Path):
    path = tmp_path / "layout.md"
    path.write_text("<!-- LAYOUT: a -->\n# X\n<!-- END LAYOUT -->\n<!-- LAYOUT: a -->\n# Y\n<!-- END LAYOUT -->\n")
    with pytest.raises(ValueError, match="Duplicate layout names"):
        layout_parser.read_all_layouts(path)


def test_section_heading_without_a_key_is_refused(tmp_path: Path):
    path = tmp_path / "layout.md"
    path.write_text("# Intro\n\n## Resolution\n")
    with pytest.raises(ValueError, match="Invalid h2 section references"):
        layout_parser.read_active_layout(path)
    # the JSON view reports it instead of raising
    assert {"kind": "invalid_section", "text": "## Resolution"} in \
        json_io.layout_to_dict(path.read_text())["layouts"][0]["entries"]


@pytest.mark.parametrize("layout", ["layout.md", "layout-legacy.md"])
def test_assembled_draft(layout):
    """Transcript sections dropped into the active layout."""
    draft = assemble.draft_from_files(FIXTURES / "transcript.md", FIXTURES / layout)
    check_golden(f"assembled-draft-from-{layout}", draft)


def test_assembled_draft_shape():
    draft = assemble.draft_from_files(FIXTURES / "transcript.md", FIXTURES / "layout.md")
    assert draft.startswith("<!-- markdownlint-disable -->\n<!-- vale off -->\n# Intro\nHi, this is CoRecursive")
    assert "## Stress and Anxiety (C)" in draft       # key moves to the end, stars dropped
    assert "## A Section The Transcript Lacks (W not found)" in draft
    assert "[[" not in draft and "LAYOUT" not in draft


def test_transcript_sections():
    sections = assemble.parse_transcript(fixture_text("transcript.md"))
    assert list(sections) == ["A", "B1", "B2", "C"]
    assert sections["A"]["title"] == "Early Life and Self-Description"
    # text between `## End` and the next `## KEY` belongs to no section
    assert not any("was this hard for you" in line for s in sections.values() for line in s["content"])


def test_continuers_are_dropped_for_one_hardcoded_host():
    lines = ["> Adam: Mm-hmm.", "", "> Guest: Mm-hmm.", "", "> Adam: Yeah, so.", ""]
    assert assemble.drop_continuers(lines) == ["> Guest: Mm-hmm.", "", "> Adam: Yeah, so.", ""]
