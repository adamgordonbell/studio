"""The draft formatter (episode_format.fmt): whitespace only, stable, loud when unsure."""

import pytest
from conftest import check_golden, fixture_text

from episode_format import draft_cli, fmt
from episode_format.paragraph_parser import document_from_str

CANONICAL = "# Arc\n\n## Section (A)\n\nNarration here.\n\n> sam: One.\n\n> lee: Two.\n"


def test_canonical_text_is_left_alone():
    assert fmt.format_text(CANONICAL) == CANONICAL


def test_blank_runs_and_trailing_space_go():
    messy = "\n\n# Arc\n## Section (A)   \n\n\n\nNarration here.\n> sam: One.\t\n\n> lee: Two.\n\n\n"
    assert fmt.format_text(messy) == CANONICAL


def test_empty_file_stays_empty():
    assert fmt.format_text("") == ""
    assert fmt.format_text("\n \n") == ""


def test_collapsed_turns_are_split():
    assert fmt.split_physical_line("> sam: One. > lee: Two. > sam: Three.") == [
        "> sam: One.", "> lee: Two.", "> sam: Three."]


def test_heading_run_into_turns_is_split():
    assert fmt.format_text("## Section (A) > sam: One. > lee: Two.\n") == (
        "## Section (A)\n\n> sam: One.\n\n> lee: Two.\n")


def test_narration_before_a_collapsed_turn_is_its_own_block():
    assert fmt.split_physical_line("Narration here. > sam: One. > lee: Two.") == [
        "Narration here.", "> sam: One.", "> lee: Two."]


def test_one_turn_that_mentions_a_label_shape_is_not_split():
    line = "> sam: He wrote a > b and moved on."
    assert fmt.split_physical_line(line) == [line]


def test_hyphenated_and_spaced_names_split():
    assert fmt.split_physical_line("> Jean-Luc: One. > Mary Jo: Two.") == [
        "> Jean-Luc: One.", "> Mary Jo: Two."]


def test_collapsed_line_with_a_stray_quote_mark_is_refused():
    with pytest.raises(fmt.NormalizeError) as e:
        fmt.split_physical_line("> sam: One. > lee: Two. > and then some")
    assert e.value.code == 6


def test_no_token_changes(tmp_path):
    """Every whitespace-separated token survives, in order."""
    for name in ["draft.md", "transcript.md", "draft-struck.md", "published-narrated.md"]:
        src = fixture_text(name)
        assert fmt.format_text(src).split() == src.split()


def test_formatting_twice_changes_nothing():
    for name in ["draft.md", "transcript.md", "draft-lists.md"]:
        once = fmt.format_text(fixture_text(name))
        assert fmt.format_text(once) == once


def test_golden_formatted_draft():
    check_golden("draft.md.fmt.md", fmt.format_text(fixture_text("draft.md")))
    check_golden("transcript.md.fmt.md", fmt.format_text(fixture_text("transcript.md")))


def test_a_collapsed_fixture_formats_back_to_the_same_file():
    """Join each section's lines onto one physical line; the formatter undoes it."""
    canonical = fmt.format_text(fixture_text("draft-cut.md"))
    blocks = canonical.rstrip("\n").split("\n\n")
    # turns that follow one another are run together, as a paragraph unwrap leaves them
    joined, run = [], []
    for b in blocks:
        if b.startswith("> "):
            run.append(b)
            continue
        if run:
            joined.append(" ".join(run))
            run = []
        joined.append(b)
    if run:
        joined.append(" ".join(run))
    text = "\n\n".join(joined) + "\n"
    assert text != canonical
    assert fmt.format_text(text) == canonical


def test_formatting_does_not_change_what_the_grammar_reads():
    """The formatter and the parser are two readers of one file: same paragraphs either way."""
    src = fixture_text("draft.md")
    before = [(p.type, p.speaker, p.text()) for s in document_from_str(src).sections
              for ss in s.subsections for p in ss.paragraphs]
    after = [(p.type, p.speaker, p.text()) for s in document_from_str(fmt.format_text(src)).sections
             for ss in s.subsections for p in ss.paragraphs]
    assert before == after


# --- the command ---

def _copy(tmp_path, name):
    path = tmp_path / name
    path.write_text(fixture_text(name))
    return path


def test_check_reports_and_leaves_the_file(tmp_path, capsys):
    path = _copy(tmp_path, "draft.md")
    assert draft_cli.main(["fmt", str(path), "--check"]) == 1
    out = capsys.readouterr().out
    assert out.startswith("would reformat — ")
    assert "blank lines: 16 -> 19 (+3)" in out
    assert path.read_text() == fixture_text("draft.md")


def test_stdout_prints_and_leaves_the_file(tmp_path, capsys):
    path = _copy(tmp_path, "draft.md")
    assert draft_cli.main(["fmt", str(path), "--stdout"]) == 0
    assert capsys.readouterr().out == fmt.format_text(fixture_text("draft.md"))
    assert path.read_text() == fixture_text("draft.md")


def test_formats_in_place_then_is_canonical(tmp_path, capsys):
    path = _copy(tmp_path, "draft.md")
    assert draft_cli.main(["fmt", str(path)]) == 0
    out = capsys.readouterr().out
    assert out.startswith("formatted — ")
    assert "now run: episode-format draft lint --check legal " in out
    assert path.read_text() == fmt.format_text(fixture_text("draft.md"))
    assert draft_cli.main(["fmt", str(path), "--check"]) == 0
    assert capsys.readouterr().out.startswith("already canonical — ")


def test_quiet_prints_only_the_verdict(tmp_path, capsys):
    path = _copy(tmp_path, "draft.md")
    assert draft_cli.main(["fmt", str(path), "--check", "--quiet"]) == 1
    assert len(capsys.readouterr().out.splitlines()) == 1


def test_missing_file_is_exit_2(tmp_path, capsys):
    assert draft_cli.main(["fmt", str(tmp_path / "none.md")]) == 2
    assert "draft not found" in capsys.readouterr().err


def test_bytes_that_are_not_utf8_fail_without_a_write(tmp_path, capsys):
    path = tmp_path / "draft1.md"
    path.write_bytes(b"> sam: caf\xe9\n")
    assert draft_cli.main(["fmt", str(path)]) == 3
    assert path.read_bytes() == b"> sam: caf\xe9\n"


def test_ambiguous_line_fails_without_a_write(tmp_path, capsys):
    path = tmp_path / "draft1.md"
    text = "> sam: One. > lee: Two. > and then some\n"
    path.write_text(text)
    assert draft_cli.main(["fmt", str(path)]) == 6
    assert "FAILED" in capsys.readouterr().err
    assert path.read_text() == text


def test_no_file_takes_the_highest_draft_of_the_episode_folder_the_caller_names(tmp_path, monkeypatch, capsys):
    import os
    for ep, mtime in (("one", 200), ("two", 100)):
        d = tmp_path / "writing" / ep
        d.mkdir(parents=True)
        (d / "transcript.md").write_text("> sam: One.\n")
        os.utime(d / "transcript.md", (mtime, mtime))
        for n in ("draft.md", "draft2.md", "draft10.md"):
            (d / n).write_text("> sam: One.\n")
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("EPISODE_FORMAT_EPISODE_DIR", "writing/two")
    assert draft_cli.main(["fmt", "--check"]) == 0
    assert capsys.readouterr().out.strip() == "already canonical — writing/two/draft10.md"

    monkeypatch.delenv("EPISODE_FORMAT_EPISODE_DIR")
    assert draft_cli.main(["fmt", "--check"]) == 2
    captured = capsys.readouterr()
    assert captured.out == "" and "EPISODE_FORMAT_EPISODE_DIR" in captured.err
