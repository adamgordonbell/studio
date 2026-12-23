"""episode-format draft lint: the legal, words and glossary checks, and the command that runs them.

The reports held in tests/golden/ are over the published-text fixtures; the
glossary and the drafts cut from the transcript fixture are written for the test.
"""

import json
import os
import subprocess

import pytest
from conftest import FIXTURES, check_golden, fixture_text

from episode_format import draft_cli, fmt
from episode_format.lint import glossary, legal, words


@pytest.fixture
def in_fixtures(monkeypatch):
    """Reports name files relative to where the command runs."""
    monkeypatch.chdir(FIXTURES)


def run(capsys, *argv):
    code = draft_cli.main(list(argv))
    captured = capsys.readouterr()
    return code, captured.out, captured.err


def episode(tmp_path, draft, transcript="> sam: One two three four. Five six seven eight, nine ten.\n\n> lee: Eleven twelve.\n"):
    (tmp_path / "transcript.md").write_text(transcript)
    path = tmp_path / "draft1.md"
    path.write_text(draft)
    return str(path)


# --- legal ---

def test_legal_golden_report(in_fixtures, capsys):
    code, out, _ = run(capsys, "lint", "draft-cut.md", "--check", "legal")
    assert code == 0
    assert out.startswith("LEGAL — all 5 kept lines in draft-cut.md are byte-derivable from transcript.md (modulo case")
    check_golden("draft-cut.md.legal.txt", out)


def test_illegal_golden_report(in_fixtures, capsys):
    code, out, _ = run(capsys, "lint", "draft-cut-illegal.md", "--check", "legal")
    assert code == 1
    check_golden("draft-cut-illegal.md.legal.txt", out)


def test_quiet_keeps_only_verdict_lines(in_fixtures, capsys):
    code, out, _ = run(capsys, "lint", "draft-cut-illegal.md", "--check", "legal", "--quiet")
    assert code == 1
    assert [l.split(" — ")[0] for l in out.splitlines() if l] == ["ILLEGAL", "ILLEGAL"]
    code, out, _ = run(capsys, "lint", "draft-cut.md", "--check", "legal", "--quiet")
    assert code == 0 and len(out.splitlines()) == 1


def test_a_draft_from_another_recording_is_illegal(in_fixtures, capsys):
    code, out, _ = run(capsys, "lint", "draft.md", "--check", "legal")
    assert code == 1
    assert out.startswith("ILLEGAL — 8 edit(s) in draft.md not byte-derivable from transcript.md")


def test_anchor_names_the_transcript(tmp_path, capsys):
    draft = tmp_path / "elsewhere.md"
    draft.write_text("> Guest: Oh yeah, I don't go.\n")
    code, out, _ = run(capsys, "lint", str(draft), "--check", "legal", "--anchor", str(FIXTURES / "transcript.md"))
    assert code == 0 and out.startswith("LEGAL — all 1 kept lines")


def test_cuts_that_are_legal(tmp_path, capsys):
    draft = "\n".join([
        "> sam: One two three four.",              # a whole sentence
        "> sam: two three four. Five six",        # a span from inside the line
        "> lee: Eleven twelve.",
        "> sam: One two three ... seven eight, nine ten.",   # a join, forward
        "> sam: ... six seven eight, nine",       # a mid-turn start
        "> lee: One two three four.",             # the label is not checked
        "Narration is never checked.",
    ]) + "\n"
    code, out, _ = run(capsys, "lint", episode(tmp_path, draft), "--check", "legal")
    assert code == 0, out
    assert "LEGAL — all 6 kept lines" in out


@pytest.mark.parametrize("line,why", [
    ("> sam: One two three four five.", "a word added"),
    ("> sam: Five six seven eight. Nine ten.", "punctuation and case invented"),
    ("> sam: One  two three four.", "spacing is bytes too"),
])
def test_edits_that_are_not_cuts(tmp_path, capsys, line, why):
    code, out, _ = run(capsys, "lint", episode(tmp_path, line + "\n"), "--check", "legal")
    assert code == 1, why
    assert out.startswith("ILLEGAL — 1 edit(s)")


def test_case_only_difference_warns_and_passes(tmp_path, capsys):
    code, out, _ = run(capsys, "lint", episode(tmp_path, "> sam: five six seven eight\n"), "--check", "legal")
    assert code == 0
    assert "(modulo case — see WARN)" in out and "differ from the transcript only in letter case" in out


def test_short_join_piece_warns_and_passes(tmp_path, capsys):
    code, out, _ = run(capsys, "lint", episode(tmp_path, "> sam: One two ... Five six seven eight\n"), "--check", "legal")
    assert code == 0
    assert "WARN — 1 ' ... '-join piece(s) under 3 words" in out


def test_join_out_of_recording_order_fails(tmp_path, capsys):
    code, out, _ = run(capsys, "lint", episode(tmp_path, "> sam: Five six seven eight ... One two three four.\n"), "--check", "legal")
    assert code == 1
    assert "out of recording order" in out


def test_reorder_across_lines_is_legal(tmp_path, capsys):
    code, _, _ = run(capsys, "lint", episode(tmp_path, "> sam: Five six seven eight\n\n> sam: One two three four.\n"), "--check", "legal")
    assert code == 0


@pytest.mark.parametrize("line", [">sam: One two three four.", "> sam:One two three four."])
def test_a_label_with_no_space_is_a_label(tmp_path, capsys, line):
    """The build reads `>sam:` and `sam:One` as labels; so does the grammar."""
    code, out, _ = run(capsys, "lint", episode(tmp_path, line + "\n"), "--check", "legal")
    assert code == 0, out


@pytest.mark.parametrize("line", [
    "> sam: One two ~~three~~ four.",                       # a strike is a cut: "One two" + "four."
    "> sam: ~~One two~~ three four.",
    "> sam: One two three four. ~~Five six seven eight,~~ nine ten.",
    "> sam: One ~~two~~ ... Five six ~~seven~~ eight,",
    "~~> sam: Anything at all, struck whole.~~",             # nothing kept, nothing checked
    "> sam: One two <!-- a note --> three four.",            # a comment is dropped
    "<!--\n> sam: Not in the transcript.\n-->",              # tape inside a comment is not tape
])
def test_struck_and_commented_text_is_not_checked(tmp_path, capsys, line):
    code, out, _ = run(capsys, "lint", episode(tmp_path, line + "\n"), "--check", "legal")
    assert code == 0, out


def test_what_a_strike_keeps_must_still_be_in_the_transcript(tmp_path, capsys):
    code, out, _ = run(capsys, "lint", episode(tmp_path, "> sam: One ~~two~~ thre four.\n"), "--check", "legal")
    assert code == 1
    assert "'thre four.'" in out


def test_take_anchor_on_a_tape_line_is_not_checked(tmp_path, capsys):
    """A trailing `{@t}` pins the line for the build; it is not tape text."""
    draft = ("> sam: One two three four. {@12.5}\n\n"
             "> sam: One two three ... Five six seven eight, {@1:02:03}\n\n"
             "> lee: Eleven twelve.{@ 7 }\n")
    code, out, _ = run(capsys, "lint", episode(tmp_path, draft), "--check", "legal")
    assert code == 0, out
    assert out.startswith("LEGAL — all 3 kept lines")


def test_take_anchor_does_not_hide_a_reworded_line(tmp_path, capsys):
    code, out, _ = run(capsys, "lint", episode(tmp_path, "> sam: One two three five. {@12.5}\n"), "--check", "legal")
    assert code == 1
    assert "line 1 'One two three five.'" in out


def test_only_a_trailing_take_anchor_is_set_aside(tmp_path, capsys):
    """The build reads an anchor only at the end of the line; anywhere else it is text."""
    code, out, _ = run(capsys, "lint", episode(tmp_path, "> sam: One two {@12.5} three four.\n"), "--check", "legal")
    assert code == 1


def test_section_key_tags_the_line(tmp_path, capsys):
    transcript = "> sam: One two (B) three.\n"
    code, out, _ = run(capsys, "lint", episode(tmp_path, "> sam: One two (B) four.\n", transcript), "--check", "legal")
    assert code == 1 and "line 1 [B] " in out


def test_missing_files_are_exit_2(tmp_path, capsys):
    code, _, err = run(capsys, "lint", str(tmp_path / "none.md"), "--check", "legal")
    assert code == 2 and "candidate not found" in err
    lonely = tmp_path / "draft1.md"
    lonely.write_text("> sam: One.\n")
    code, _, err = run(capsys, "lint", str(lonely), "--check", "legal")
    assert code == 2 and "transcript not found" in err


def two_episodes(tmp_path):
    """Two episode folders; the one that is not the default has the newer transcript."""
    for name, mtime in (("one", 200), ("two", 100)):
        d = tmp_path / "writing" / name
        d.mkdir(parents=True)
        (d / "transcript.md").write_text("> sam: One two three four.\n")
        os.utime(d / "transcript.md", (mtime, mtime))
        (d / "draft1.md").write_text("> sam: One two three four five.\n")
        (d / "draft2.md").write_text("> sam: two three four.\n")
    return tmp_path / "writing" / "two"


def test_no_file_takes_the_episode_folder_the_caller_names(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("EPISODE_FORMAT_EPISODE_DIR", str(two_episodes(tmp_path)))
    monkeypatch.chdir(tmp_path)
    code, out, _ = run(capsys, "lint", "--check", "legal")
    assert code == 0
    assert "writing/two/draft2.md are byte-derivable from writing/two/transcript.md" in out


@pytest.mark.parametrize("check", ["legal", "all"])
def test_no_file_and_no_episode_folder_named_is_exit_2(tmp_path, monkeypatch, capsys, check):
    """It does not guess an episode from what is on disk."""
    two_episodes(tmp_path)
    monkeypatch.delenv("EPISODE_FORMAT_EPISODE_DIR", raising=False)
    monkeypatch.chdir(tmp_path)
    code, out, err = run(capsys, "lint", "--check", check)
    assert code == 2 and out == ""
    assert "EPISODE_FORMAT_EPISODE_DIR" in err


def test_an_episode_folder_that_is_not_there_is_exit_2(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("EPISODE_FORMAT_EPISODE_DIR", str(tmp_path / "none"))
    code, _, err = run(capsys, "lint", "--check", "legal")
    assert code == 2 and "none" in err


def test_spoken_lines_are_the_tokenizers_quote_lines():
    lines = legal.spoken_lines(str(FIXTURES / "draft.md"))
    assert lines[0] == (7, fixture_text("draft.md").splitlines()[6][2:])
    assert all(not text.startswith(">") for _, text in lines)


def test_an_indented_quote_line_is_not_checked(tmp_path, capsys):
    """Kept as the tool had it: only a `>` at the margin is a tape line here."""
    code, out, _ = run(capsys, "lint", episode(tmp_path, " > sam: Not on the tape.\n\n> sam: One two three four.\n"), "--check", "legal")
    assert code == 0 and "all 1 kept lines" in out


def test_pieces():
    assert legal.pieces("sam: One two ... three four … five") == ["One two", "three four", "five"]
    assert legal.pieces("... one two") == ["one two"]
    assert legal.pieces("One two...") == ["One two..."]


# --- words ---

def test_words_formatting_changes_no_word(tmp_path, capsys):
    """The formatter's output against its input: nothing to report."""
    after = tmp_path / "transcript.md"
    after.write_text(fmt.format_text(fixture_text("transcript.md")).replace("> Guest:", "> Lee:"))
    code, out, _ = run(capsys, "lint", str(after), "--check", "words", "--before", str(FIXTURES / "transcript.md"))
    assert (code, out) == (0, "✓ No changes detected\n")


def test_words_golden_report(in_fixtures, capsys):
    """Two published arrangements of the same tape: every difference is listed."""
    code, out, _ = run(capsys, "lint", "published-labelled.md", "--check", "words", "--before", "published-narrated.md")
    assert code == 1
    check_golden("published-labelled.md.words.txt", out)


def test_words_reports_a_dropped_word(tmp_path, capsys):
    before = tmp_path / "before.md"
    after = tmp_path / "after.md"
    before.write_text("> Sam: I, um, completely agree.\n")
    after.write_text("> Sam: I completely agree.\n")
    code, out, _ = run(capsys, "lint", str(after), "--check", "words", "--before", str(before))
    assert code == 1
    assert out.splitlines()[0] == "1 word changes:"
    assert "L1 (Sam): i {-um-} completely agree" in out


def test_words_moves_are_listed_and_fail(tmp_path, capsys):
    before = tmp_path / "before.md"
    after = tmp_path / "after.md"
    before.write_text("> Sam: Hello world.\n> Lee: Goodbye.\n")
    after.write_text("> Sam: world Hello.\n> Lee: Goodbye.\n")
    code, out, _ = run(capsys, "lint", str(after), "--check", "words", "--before", str(before))
    assert code == 1 and out.startswith("1 word moves:")


def test_words_moved_across_a_line_break_are_no_change(tmp_path, capsys):
    before = tmp_path / "before.md"
    after = tmp_path / "after.md"
    before.write_text("> Sam: Hello yeah.\n> Lee: Goodbye.\n")
    after.write_text("> Sam: Hello.\n> Lee: yeah Goodbye.\n")
    assert run(capsys, "lint", str(after), "--check", "words", "--before", str(before))[0] == 0


def test_words_git_compares_with_the_last_commit(tmp_path, monkeypatch, capsys):
    def git(*args):
        subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false",
                        *args], cwd=tmp_path, check=True, capture_output=True)
    git("init", "-q")
    path = tmp_path / "transcript.md"
    path.write_text("> Sam: Hello there world.\n")
    git("add", "transcript.md")
    git("commit", "-q", "-m", "tape")
    monkeypatch.chdir(tmp_path)
    assert run(capsys, "lint", "transcript.md", "--check", "words", "--git")[0] == 0
    path.write_text("> Sam: Hello, world.\n")
    code, out, _ = run(capsys, "lint", "transcript.md", "--check", "words", "--git")
    assert code == 1 and "{-there-}" in out


def test_words_needs_a_before_side(capsys):
    with pytest.raises(SystemExit) as e:
        draft_cli.main(["lint", str(FIXTURES / "transcript.md"), "--check", "words"])
    assert e.value.code == 2
    assert "--git or --before" in capsys.readouterr().err


def test_words_extract_skips_labels_headings_and_comments():
    text = "<!-- note -->\n## Title (A)\n> Sam: One, TWO.\n**Mary Jo:** three\n"
    assert [w.word for w in words.extract_words(text)] == ["one", "two", "three"]


# --- glossary ---

def test_glossary_golden_report_on_tape(in_fixtures, capsys):
    code, out, _ = run(capsys, "lint", "transcript.md", "--check", "glossary", "--unspoken", "--forms")
    assert code == 1
    check_golden("transcript.md.glossary.txt", out)


def test_glossary_golden_report_on_published(in_fixtures, capsys):
    """`**Name:**` paragraphs are spoken lines too; unlabelled narration is not."""
    code, out, _ = run(capsys, "lint", "published-labelled.md", "--check", "glossary", "--unspoken", "--forms")
    assert code == 1
    check_golden("published-labelled.md.glossary.txt", out)


def test_glossary_json(in_fixtures, capsys):
    code, out, _ = run(capsys, "lint", "transcript.md", "--check", "glossary", "--json")
    data = json.loads(out)
    assert code == 1
    assert data["terms"] == 7 and data["failing"] == 2
    assert [(s["kind"], s["heard"], s["term"]) for s in data["suspects"]] == [
        ("form", "post office", "Post Office"),
        ("spelling", "post office", "postoffice"),
        ("sounds-like", "discrepancy", "discrepency"),
    ]
    assert data["unspoken"] == ["materialised", "Kubernetes"]


def test_glossary_default_output_counts_forms_without_listing_them(in_fixtures, capsys):
    _, out, _ = run(capsys, "lint", "transcript.md", "--check", "glossary")
    assert "form (1) — case/hyphen-only differences, informational (--forms to list)" in out
    assert "unspoken (" not in out
    assert out.rstrip().endswith("✗ 2 suspect(s) to fix or ignore (glossary-ignore.md); 2 of 7 glossary terms unspoken")


def test_glossary_ignore_file_clears_a_suspect(tmp_path, capsys):
    tape = tmp_path / "transcript.md"
    tape.write_text(fixture_text("transcript.md"))
    (tmp_path / "glossary.md").write_text("discrepency — misspelled on purpose\n")
    code, out, _ = run(capsys, "lint", str(tape), "--check", "glossary")
    assert code == 1 and "sounds-like (1)" in out
    (tmp_path / "glossary-ignore.md").write_text("discrepancy → discrepency\n")
    code, out, _ = run(capsys, "lint", str(tape), "--check", "glossary")
    assert code == 0 and out.strip().startswith("✓ 0 suspect(s)")


def test_glossary_and_ignore_paths_can_be_named(tmp_path, capsys):
    g = tmp_path / "terms.md"
    g.write_text("discrepency\n")
    i = tmp_path / "fine.md"
    i.write_text("discrepancy\n")   # heard alone: ignored for every term
    tape = str(FIXTURES / "transcript.md")
    assert run(capsys, "lint", tape, "--check", "glossary", "--glossary", str(g))[0] == 1
    code, out, _ = run(capsys, "lint", tape, "--check", "glossary", "--glossary", str(g), "--ignore", str(i))
    assert code == 0 and "(fine.md)" in out


def test_glossary_missing_is_exit_1(tmp_path, capsys):
    tape = tmp_path / "transcript.md"
    tape.write_text("> Sam: Hello.\n")
    code, _, err = run(capsys, "lint", str(tape), "--check", "glossary")
    assert code == 1 and err.startswith("no glossary at ")


def test_glossary_file_shapes(tmp_path):
    g = tmp_path / "glossary.md"
    g.write_text("# comment\n\nTerm One — note\n- Term Two\n* Term-Three: note\nTerm Four - note\nTerm One — again\n")
    assert glossary.load_glossary(g) == ["Term One", "Term Two", "Term-Three", "Term Four"]


def test_glossary_reads_only_spoken_lines(tmp_path):
    tape = tmp_path / "t.md"
    tape.write_text("## Heading words\n\nNarration words.\n\n> Sam: Tape words.\n\n**Lee:** Published words.\n\n>\n")
    assert [t for _, t in glossary.transcript_tokens(tape)] == ["Tape", "words", "Published", "words"]


# --- lint with no --check: every check the file has the inputs for ---

def test_all_runs_legal_and_glossary_beside_a_draft(in_fixtures, capsys):
    code, out, _ = run(capsys, "lint", "draft-cut.md")
    assert code == 1   # legal passes, the glossary has suspects
    assert [l for l in out.splitlines() if l.startswith("== ")] == ["== legal ==", "== glossary =="]
    assert "LEGAL — all 5 kept lines" in out


def test_all_on_the_transcript_itself_skips_legal(in_fixtures, capsys):
    code, out, _ = run(capsys, "lint", "transcript.md", "--before", "transcript.md")
    assert [l for l in out.splitlines() if l.startswith("== ")] == ["== words ==", "== glossary =="]
    assert "✓ No changes detected" in out and code == 1


def test_all_with_nothing_to_check_against_is_exit_2(tmp_path, capsys):
    lonely = tmp_path / "draft1.md"
    lonely.write_text("> sam: One.\n")
    code, _, err = run(capsys, "lint", str(lonely))
    assert code == 2 and "nothing to check" in err


def test_draft_is_a_subcommand_of_the_package_command(in_fixtures, capsys):
    from episode_format import cli
    assert cli.main(["draft", "lint", "draft-cut.md", "--check", "legal", "--quiet"]) == 0


def test_studio_draft_names_itself_in_help_and_hints(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("EPISODE_FORMAT_PROG", "studio draft")
    path = tmp_path / "draft1.md"
    path.write_text("> sam: One.\n\n\n> lee: Two.\n")
    draft_cli.main(["fmt", str(path)])
    assert "now run: studio draft lint --check legal " in capsys.readouterr().out


# --- legal: pieces out of place ---

CROSSTALK = (
    "> sam: So the first thing we did was write every rule down by hand, all of them.\n\n"
    "> lee: Yeah. That sounds different from what people do today, honestly.\n\n"
    "> sam: It was. And then the second thing we did was throw every one of those rules away.\n\n"
    "> lee: No way. You threw the whole thing out after all of that work?\n"
)


def test_a_short_piece_found_only_elsewhere_is_out_of_place(tmp_path, capsys):
    # "different" is in the transcript, so the line is byte-legal, but lee says it far from here
    draft = episode(tmp_path, (
        "> sam: And then the second thing we did was throw every one of those rules away.\n\n"
        "> sam: different\n\n"
        "> lee: You threw the whole thing out after all of that work?\n"), CROSSTALK + "\n> sam: " + "pad " * 80 + "end.\n")
    code, out, _ = run(capsys, "lint", draft, "--check", "legal")
    assert code == 0  # a warning, not a failure
    assert "1 piece(s) out of place" in out and "'different'" in out


def test_a_pinned_line_may_stand_away_from_where_its_words_are_said(tmp_path, capsys):
    # "see you then" is said twice, both far from the lines around it; the pin says which is meant
    def lint(line):
        draft = episode(tmp_path, (
            "> sam: And then the second thing we did was throw every one of those rules away.\n\n"
            f"{line}\n\n"
            "> lee: You threw the whole thing out after all of that work?\n"), CROSSTALK + "\n> sam: " + "pad " * 80 + "see you then. And see you then.\n")
        return run(capsys, "lint", draft, "--check", "legal")[1]
    assert "1 piece(s) out of place" in lint("> sam: see you then")
    assert "out of place" not in lint("> sam: see you then {@812.4}")


def test_a_short_piece_at_its_spot_under_the_other_speaker_is_out_of_place(tmp_path, capsys):
    draft = episode(tmp_path, (
        "> sam: So the first thing we did was write every rule down by hand, all of them.\n\n"
        "> sam: Yeah.\n\n"
        "> sam: It was. And then the second thing we did was throw every one of those rules away.\n"), CROSSTALK)
    code, out, _ = run(capsys, "lint", draft, "--check", "legal")
    assert code == 0
    assert "1 piece(s) out of place" in out and "the transcript has it as lee" in out


def test_moved_lines_and_short_pieces_in_place_are_not_reported(tmp_path, capsys):
    # the two long lines are swapped (legal); "Yeah." and "No way." sit beside their neighbours
    draft = episode(tmp_path, (
        "> sam: It was. And then the second thing we did was throw every one of those rules away.\n\n"
        "> lee: No way.\n\n"
        "> sam: So the first thing we did was write every rule down by hand, all of them.\n\n"
        "> lee: Yeah.\n"), CROSSTALK)
    code, out, _ = run(capsys, "lint", draft, "--check", "legal")
    assert code == 0
    assert "out of place" not in out
