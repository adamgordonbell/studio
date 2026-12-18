"""`episode-format draft unstrike`: strike marks out, words kept."""
import pytest

from episode_format import draft_cli
from episode_format.paragraph_parser import lint_errors
from episode_format.unstrike import unstrike

DRAFT = """# Intro

~~## Done section~~

~~> Guest: I got angry.~~

> Guest: I went ~~to the store~~ home today.

~~Narration I have read.~~

~~ > Adam: A mark with a space after it.~~

<!-- a comment keeps ~~its marks~~ -->

{~~old~>new~~} CriticMarkup is left alone.
"""

WANT = """# Intro

## Done section

> Guest: I got angry.

> Guest: I went to the store home today.

Narration I have read.

> Adam: A mark with a space after it.

<!-- a comment keeps ~~its marks~~ -->

{~~old~>new~~} CriticMarkup is left alone.
"""


def test_marks_go_words_stay():
    assert unstrike(DRAFT) == WANT


def test_idempotent():
    assert unstrike(unstrike(DRAFT)) == unstrike(DRAFT)


def test_the_result_has_no_strike_errors():
    rules = {rule for _, rule in lint_errors(WANT)}
    assert not rules & {"struck-heading", "strike-across-lines", "strike-unpaired", "indented-tape"}


def test_a_strike_across_lines_is_unstruck_on_both():
    assert unstrike("> Sam: one ~~two\n> Sam: three~~ four.\n") == "> Sam: one two\n> Sam: three four.\n"


def test_a_line_with_no_marks_keeps_its_spacing():
    text = "  indented narration  \n> Sam: ~~x~~ y\n"
    assert unstrike(text) == "  indented narration  \n> Sam: x y\n"


def run(capsys, *argv):
    code = draft_cli.main(list(argv))
    return code, capsys.readouterr().out


def test_check_reports_and_leaves_the_file(tmp_path, capsys):
    path = tmp_path / "draft2.md"
    path.write_text(DRAFT)
    code, out = run(capsys, "unstrike", str(path), "--check")
    assert code == 1
    assert "5 line(s) would be unstruck" in out
    assert path.read_text() == DRAFT


def test_rewrites_in_place_then_has_nothing_to_do(tmp_path, capsys):
    path = tmp_path / "draft2.md"
    path.write_text(DRAFT)
    assert run(capsys, "unstrike", str(path))[0] == 0
    assert path.read_text() == WANT
    code, out = run(capsys, "unstrike", str(path), "--check")
    assert code == 0 and "nothing struck" in out


def test_stdout_leaves_the_file(tmp_path, capsys):
    path = tmp_path / "draft2.md"
    path.write_text(DRAFT)
    code, out = run(capsys, "unstrike", str(path), "--stdout")
    assert code == 0 and out == WANT and path.read_text() == DRAFT


def test_missing_file(capsys):
    assert run(capsys, "unstrike", "/nonexistent/draft.md")[0] == 2
