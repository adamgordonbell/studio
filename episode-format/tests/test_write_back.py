"""What is read is what is written back.

The grammar splits a line into sentences, so it is given every line with a
sentence ending (token.add_period). That is internal to the parse: the
paragraphs it produces, the three written views and the JSON all hold the text
as it was written.
"""

import pytest

from episode_format import json_io, token
from episode_format import paragraph_parser as pp
from episode_format.token import Token, TokenType

HEADER = "<!-- markdownlint-disable -->\n\n"


def paragraphs(src):
    doc = pp.document_from_str(src)
    return [p for sec in doc.sections for ss in sec.subsections for p in ss.paragraphs]


def written(src):
    """raw_string without its header, after checking it is a fixed point."""
    once = pp.document_from_str(src).raw_string()
    assert pp.document_from_str(once).raw_string() == once
    assert once.startswith(HEADER)
    return once[len(HEADER):]


# --- line endings ----------------------------------------------------------

@pytest.mark.parametrize("line", [
    "> Sam: I found it easier, you know? That...",
    "> Sam: I got angry,",
    "> Sam: and then;",
    "> Sam: I went back and-",
    "> Sam: I went back and –",
    "> Sam: no ending at all",
    "It could go on for decades",
    "It trails off...",
    "- a list item",
    "- one, two,",
    "> Sam: Really?...",
    "> Sam: Kept ~~cut,~~",
    "> Sam: Kept ~~cut~~",
    "~~All of it cut~~",
    "> Sam: Pinned and trailing... {@12.5}",
    "> Sam: Pinned, no ending {@1:02.5}",
    "Narration, pinned, {@7}",
    "> Sam: a -> b >",
    "- well--",
    "**Sam:**",
    "?! {@5}",
    "...",
])
def test_a_line_is_written_back_as_it_was_read(line):
    assert written(f"# H\n\n{line}\n") == f"# H\n\n{line}"


def test_sentences_hold_the_text_as_written():
    (p,) = paragraphs("# H\n\n> Sam: One thing. Then another, you know? That...\n")
    assert [s.text for s in p.sentences] == ["One thing.", "Then another, you know?", "That..."]
    assert p.text() == "One thing. Then another, you know? That..."


def test_numbered_views_show_the_text_as_written():
    doc = pp.document_from_str("# H\n\n> Sam: One thing. And then,\n\nNo ending {@3}\n")
    assert "> Sam: One thing. And then, (3)" in doc.line_no_string()
    assert "No ending {@3} (5)" in doc.line_no_string()
    assert "> Sam: One thing. (3.1) And then, (3.2)" in doc.sentence_no_string()
    assert "No ending (5.1) {@3}" in doc.sentence_no_string()


def test_each_list_item_keeps_its_own_ending():
    assert written("# H\n\n- one,\n- two...\n- three\n- four.\n") == "# H\n\n- one,\n- two...\n- three\n- four."


def test_token_values_are_the_text_as_written():
    tokens = token.tokenize("# H\n\n> Sam: well...\n\nNo ending\n")
    assert [t.value for t in tokens] == ["H", "Sam: well...", "No ending"]
    # the period exists only in what the grammar is given
    assert [t.parse_value() for t in tokens] == ["H", "Sam: well.", "No ending."]
    assert pp.tokens_to_string(tokens) == "HEADING: H (1)\nQUOTE: Sam: well. (3)\nNARRATION: No ending. (5)\n"
    # `raw` is still accepted and changes nothing
    assert Token(TokenType.QUOTE_LINE, "Sam: well...", 3, raw=True) == tokens[1]


def test_json_round_trip_keeps_the_endings():
    src = "# H\n\n> Sam: well...\n\n~~> Sam: cut,~~\n\n> Sam: and more\n"
    doc = pp.document_from_str(src)
    data = json_io.document_to_dict(doc)
    assert json_io.to_markdown(data) == doc.raw_string()
    assert json_io.document_to_dict(json_io.document_from_dict(data)) == data


def test_convert_to_paragraph_keeps_the_ending():
    p = pp.convert_to_paragraph(TokenType.QUOTE_LINE, 7, "Sam", "One. And two,")
    assert [s.text for s in p.sentences] == ["One.", "And two,"]
    assert p.raw_string() == "> Sam: One. And two,"


# --- markers at the start of a line ------------------------------------------

def test_heading_keeps_a_trailing_hash():
    assert token.tokenize_line("## Learning C#", 1).value == "Learning C#"
    assert token.tokenize_line("# F#", 1).value == "F#"
    assert written("# Languages\n## Learning C#\n\nOne.\n") == "# Languages\n## Learning C#\n\nOne."


def test_quote_keeps_a_trailing_angle_bracket_and_list_a_trailing_dash():
    assert token.tokenize_line("> Adam: a -> b >", 1).value == "Adam: a -> b >"
    assert token.tokenize_line("- well--", 1).value == "well--"


# --- text before the first heading -------------------------------------------

def test_text_before_the_first_heading_has_no_heading():
    doc = pp.document_from_str("One.\n\n> Sam: Two.\n\n# H\n\nThree.\n")
    assert [(s.heading, s.subheading) for s in doc.sections] == [(None, None), ("H", None)]
    assert written("One.\n\n> Sam: Two.\n\n# H\n\nThree.\n") == "One.\n\n> Sam: Two.\n\n# H\n\nThree."
    assert [t.token_type for t in token.tokenize("One.\n")] == [TokenType.NARRATION_LINE]


# --- comments ------------------------------------------------------------------

def test_every_comment_is_dropped():
    src = ("# H\n\nShe is coasting <!-- check --> and somebody noticed.\n\n"
           "<!-- a note\nover two lines -->\n\n> Sam: Yes. <!-- tail -->\n")
    assert written(src) == "# H\n\nShe is coasting and somebody noticed.\n\n> Sam: Yes."


def test_lines_keep_their_numbers_around_a_comment():
    src = "# H\n\n<!-- one\ntwo\nthree -->\n\nNarration.\n"
    (p,) = paragraphs(src)
    assert p.line_no == 7


def test_raw_tokens_keep_comment_lines():
    tokens = token.tokenize("<!-- note -->\nText <!-- in --> here.\n", clean=False)
    assert [(t.token_type, t.value) for t in tokens][:2] == [
        (TokenType.HTMLCOMMENT_LINE, "<!-- note -->"), (TokenType.NARRATION_LINE, "Text <!-- in --> here.")]


# --- wrapped narration -----------------------------------------------------------

def test_wrapped_narration_is_one_paragraph_numbered_by_its_first_line():
    src = "# H\n\nLine one\nline two. And\nline three.\n\nNext.\n"
    first, second = paragraphs(src)
    assert [s.text for s in first.sentences] == ["Line one line two.", "And line three."]
    assert (first.line_no, second.line_no) == (3, 7)
    assert written(src) == "# H\n\nLine one line two. And line three.\n\nNext."


def test_quote_and_list_lines_are_not_joined():
    assert len(paragraphs("# H\n\n> Sam: One.\n> Sam: Two.\n")) == 2
    assert written("# H\n\nIntro\n- a\n- b\n") == "# H\n\nIntro\n\n- a\n- b"


# --- speaker labels ---------------------------------------------------------------

@pytest.mark.parametrize("label", ["Sam", "sam", "user42", "Jean-Luc", "Mary-Jo-2", "Sam Lee", "Agent 47",
                                   "One Two Three", "Sam ", "Sam and Lee"])
def test_labels(label):
    (p,) = paragraphs(f"# H\n\n> {label}: Hi there.\n")
    assert (p.speaker, p.text()) == (" ".join(label.split()), "Hi there.")


@pytest.mark.parametrize("opening", ["so he said", "One Two Three Four", "Sam and lee", "and Lee", "the Thing", "https"])
def test_not_labels(opening):
    rest = "//example.com is it." if opening == "https" else " go away."
    (p,) = paragraphs(f"# H\n\n> {opening}:{rest}\n")
    assert p.speaker == ""
    assert p.text() == f"{opening}:{rest}"


def test_label_needs_no_space_either_side():
    assert [(p.speaker, p.text()) for p in paragraphs("# H\n\n>Sam: One.\n\n> Lee:Two.\n\n> **Sam:**Three.\n")] == [
        ("Sam", "One."), ("Lee", "Two."), ("Sam", "Three.")]


def test_nested_quote_reads_like_a_quote():
    assert [(p.speaker, p.text()) for p in paragraphs("# H\n\n>> Sam: One.\n\n> > two.\n")] == [
        ("Sam", "One."), ("", "two.")]


# --- unlabelled quotes: read, written back, and reported ------------------------------

def test_unlabelled_quote_is_reported_with_its_line():
    src = "# H\n\n> Sam: One:\n>\n> two.\n\nNarration.\n\n> The office is closed.\n\n> so he said: go away.\n"
    doc = pp.document_from_str(src)
    assert [(p.line_no, p.text()) for p in doc.unlabelled_quotes()] == [
        (5, "two."), (9, "The office is closed."), (11, "so he said: go away.")]
    assert all(p.speaker == "" for p in doc.unlabelled_quotes())
    # still written back as it was read
    assert written(src) == "# H\n\n> Sam: One:\n\n> two.\n\nNarration.\n\n> The office is closed.\n\n> so he said: go away."


def test_lint_command(tmp_path, capsys):
    from episode_format import cli
    bad = tmp_path / "draft1.md"
    bad.write_text("# H\n\n> Sam: One.\n\n> two.\n")
    assert cli.main(["lint", str(bad)]) == 1
    assert capsys.readouterr().out == f"{bad}:5: quote with no speaker label: > two.\n"
    good = tmp_path / "draft2.md"
    good.write_text("# H\n\n> Sam: One.\n\n~~> Sam: two.~~\n\nThree\n")
    assert cli.main(["lint", str(good)]) == 0  # a line struck whole is a warning, not an error
    assert capsys.readouterr().out == (f"{good}:5: warning: line struck out whole: ~~> Sam: two.~~\n"
                                       f"1 line(s) struck out whole: if they were struck to track narration, "
                                       f"`episode-format draft unstrike {good}` takes the marks out\n")


def test_lint_reports_a_struck_heading(tmp_path, capsys):
    from episode_format import cli
    bad = tmp_path / "draft1.md"
    bad.write_text("~~# Intro~~\n\n~~Struck narration.~~\n\n  ~~ ## Part (A)~~\n\n# Kept\n\n> two.\n")
    assert cli.main(["lint", str(bad)]) == 1
    assert capsys.readouterr().out == (f"{bad}:1: struck heading: ~~# Intro~~\n"
                                       f"{bad}:3: warning: line struck out whole: ~~Struck narration.~~\n"
                                       f"{bad}:5: struck heading: ~~ ## Part (A)~~\n"
                                       f"{bad}:9: quote with no speaker label: > two.\n"
                                       f"1 line(s) struck out whole: if they were struck to track narration, "
                                       f"`episode-format draft unstrike {bad}` takes the marks out\n")


def test_struck_headings_are_only_whole_struck_heading_lines():
    src = ("# A ~~struck~~ word\n\n~~Narration, all struck.~~\n\n~~#1 on the list~~\n\n"
           "> Sam: ~~# not a heading~~\n\n<!-- ~~# Intro~~ -->\n\n<!--\n~~# Intro~~\n-->\n")
    assert pp.struck_headings(src) == []
    assert pp.struck_headings("One.\n~~## Part~~\n") == [(2, "~~## Part~~")]


# --- a quote line struck out whole ---------------------------------------------------

def test_struck_quote_line_is_a_quote_by_its_speaker():
    src = "# H\n\n~~> Sam: Gone. All of it,~~\n\n~~> unlabelled and gone.~~\n\n> Lee: Kept.\n"
    struck, more, kept = paragraphs(src)
    assert (struck.type, struck.speaker, struck.struck_line) == (TokenType.QUOTE_LINE, "Sam", True)
    assert [s.text for s in struck.sentences] == ["~~Gone.", "All of it,~~"]
    assert struck.text_without_strikeouts() == ""
    assert (more.speaker, more.struck_line) == ("", True)
    assert kept.struck_line is False
    assert written(src) == "# H\n\n~~> Sam: Gone. All of it,~~\n\n~~> unlabelled and gone.~~\n\n> Lee: Kept."


def test_struck_quote_line_in_the_numbered_views_and_tokens():
    src = "# H\n\n~~> Sam: Gone.~~ {@4}\n"
    doc = pp.document_from_str(src)
    assert "~~> Sam: Gone.~~ {@4} (3)" in doc.line_no_string()
    assert "~~> Sam: Gone.~~ (3.1) {@4}" in doc.sentence_no_string()
    (_, tok) = token.tokenize(src)
    assert (tok.token_type, tok.value, tok.raw_string()) == (
        TokenType.STRUCK_QUOTE_LINE, "Sam: Gone.~~ {@4}", "~~> Sam: Gone.~~ {@4}")


# --- heading lines that repeat -------------------------------------------------------

@pytest.mark.parametrize("src", [
    "## A\n\nOne.\n\n## A\n\nTwo.",                       # the same `##` twice
    "# H\n\nOne.\n\n# H\n\nTwo.",                         # the same `#` twice
    "# H\n## A\n\nOne.\n\n# J\n## A\n\nTwo.",             # the same `##` under a new `#`
    "# H\n\nOne.\n\n##\n\nTwo.",                          # an untitled `##`
    "# H\n## A\n\nOne.\n\n## B\n\nTwo.\n\n# H\n## B\n\nThree.",
])
def test_a_repeated_or_untitled_heading_line_is_written_back(src):
    assert written(src + "\n") == src
    doc = pp.document_from_str(src + "\n")
    data = json_io.document_to_dict(doc)
    assert json_io.to_markdown(data) == doc.raw_string()
    assert len(pp.document_from_str(doc.raw_string()).sections) == len(doc.sections)


def test_repeats_flags_are_in_the_json_only_when_set():
    data = json_io.document_to_dict(pp.document_from_str("# H\n## A\n\nOne.\n\n## A\n\nTwo.\n\n# H\n\nThree.\n"))
    assert [(s.get("repeats_heading"), s.get("repeats_subheading")) for s in data["sections"]] == [
        (None, None), (None, True), (True, None)]


def test_curly_closing_quote_ends_a_sentence():
    (p,) = paragraphs("# H\n\n> Sam: He asked, \u201cDon\u2019t you think?\u201d Then he left.\n")
    assert [s.text for s in p.sentences] == ["He asked, \u201cDon\u2019t you think?\u201d", "Then he left."]
