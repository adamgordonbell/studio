"""The line classifier (published transcripts) and the command line."""

import json

from conftest import FIXTURES, check_golden_json, fixture_text

from episode_format import cli, json_io, transcript_utils


def test_timestamped_transcript_lines_json():
    """The older published form: `**Name:** text`, headings with `<!--(MM:SS)-->`."""
    data = json_io.to_dict(fixture_text("published-labelled.md"), "lines")
    check_golden_json("published-labelled.md.lines.json", data)
    kinds = [l["kind"] for l in data["lines"] if l["kind"] != "blank"]
    assert kinds[:3] == ["heading", "narration_speaker", "narration"]
    heading = data["lines"][1]
    assert heading["timestamp"] == "00:00"
    assert heading["text"] == "## **When Computers Have The Final Say**"
    first = data["lines"][3]
    assert (first["speaker"], first["text"][:22]) == ("Adam", "Hi, this is CoRecursiv")


def test_narrated_transcript_lines_json():
    """The narrated published form: tape as `> **Name:** text`, narration bare."""
    data = json_io.to_dict(fixture_text("published-narrated.md"), "lines")
    check_golden_json("published-narrated.md.lines.json", data)
    kinds = [l["kind"] for l in data["lines"] if l["kind"] != "blank"]
    assert kinds[:4] == ["heading", "quote_speaker", "quote_speaker", "narration"]
    assert data["lines"][2]["speaker"] == "Adam"


def test_lines_round_trip_is_exact():
    for name in ["published-labelled.md", "published-narrated.md", "draft.md"]:
        src = fixture_text(name)
        assert json_io.to_markdown(json_io.to_dict(src, "lines")) == src


def test_classifier_does_not_know_the_plain_draft_label():
    """`> Adam: text` (drafts, `descript dump`) is a quote continuation with no speaker."""
    assert transcript_utils.classify_line("> Adam: Hello.") == "quote_cont"
    assert transcript_utils.extract_speaker_name("> Adam: Hello.") is None
    assert transcript_utils.get_text_content("> Adam: Hello.") == "Adam: Hello."
    assert transcript_utils.classify_line("> **Adam:** Hello.") == "quote_speaker"
    assert transcript_utils.extract_speaker_name("> **Adam:** Hello.") == "Adam"


def test_group_paragraphs_on_a_published_transcript():
    lines = fixture_text("published-labelled.md").split("\n")
    groups = transcript_utils.group_paragraphs(lines)
    assert [start for start, _ in groups][:4] == [4, 6, 8, 10]
    assert transcript_utils.get_paragraph_text(groups[0][1]).startswith("Hi, this is CoRecursive")


def test_lint_checks():
    text = "I don't always ask for help when I need some because I wanna figure it out on my own"
    assert transcript_utils.check_ending_punctuation(text, 15) == [
        (15, 'No ending punctuation: "...elp when I need some because I wanna figure it out on my own"')]
    assert transcript_utils.check_capitalization("adam: so, um, can you tell me your name", 3) == [
        (3, 'Starts lowercase: "adam: so, um, can you tell me your name"')]
    assert transcript_utils.check_capitalization("adam: So, can you tell me your name", 3) == []


def test_cli_to_json_and_back(tmp_path, capsys):
    draft = FIXTURES / "draft.md"
    assert cli.main(["to-json", str(draft)]) == 0
    out = capsys.readouterr().out
    data = json.loads(out)
    assert data["format"] == "episode-format.document"
    assert data == json_io.to_dict(draft.read_text(), "document")

    json_path = tmp_path / "draft.json"
    json_path.write_text(out)
    md_path = tmp_path / "draft.md"
    assert cli.main(["from-json", str(json_path), "-o", str(md_path)]) == 0
    assert md_path.read_text() == json_io.to_markdown(data)
    assert cli.main(["from-json", str(json_path), "--style", "sentence-no"]) == 0
    assert "(34.1)" in capsys.readouterr().out


def test_cli_picks_the_shape_from_the_file_name():
    assert cli.detect_kind("episode/layout.md") == "layout"
    assert cli.detect_kind("episode/transcript_with_times.md") == "lines"
    assert cli.detect_kind("episode/transcript.md") == "document"
    assert cli.detect_kind("episode/draft6.md") == "document"


def test_cli_layout_and_explicit_kind(tmp_path, capsys):
    layout = tmp_path / "layout.md"
    layout.write_text(fixture_text("layout.md"))
    assert cli.main(["to-json", str(layout)]) == 0
    assert json.loads(capsys.readouterr().out)["format"] == "episode-format.layout"
    assert cli.main(["to-json", "--as", "tokens", str(layout)]) == 0
    assert json.loads(capsys.readouterr().out)["format"] == "episode-format.tokens"


def test_cli_reports_a_grammar_failure_in_one_line(tmp_path, capsys):
    bad = tmp_path / "draft.md"
    bad.write_text("# H\n\n> ?!\n")
    assert cli.main(["to-json", str(bad)]) == 1
    err = capsys.readouterr().err
    assert err.startswith("episode-format: No terminal matches '?'") and err.count("\n") == 1


def test_cli_reports_a_parse_failure(tmp_path, capsys):
    bad = tmp_path / "draft.md"
    bad.write_text("# H\n\n> **Guest: half-bolded label.\n")
    assert cli.main(["to-json", str(bad)]) == 1
    err = capsys.readouterr().err
    assert err.startswith("episode-format: Error trying to process rule") and err.count("\n") == 1


def test_from_json_refuses_other_versions(tmp_path, capsys):
    path = tmp_path / "x.json"
    path.write_text(json.dumps({"format": "episode-format.document", "version": 2, "sections": []}))
    assert cli.main(["from-json", str(path)]) == 1
    assert "unsupported" in capsys.readouterr().err


# --- the published format's reader -------------------------------------------

def published(src):
    return [(t.line_no, t.kind, t.speaker, t.text) for t in transcript_utils.read_published(src)]


def test_read_published_fixture():
    check_golden_json("published-quoted.md.turns.json", json_io.to_dict(fixture_text("published-quoted.md"), "turns"))


def test_blockquote_after_an_empty_label_is_quoted_material_read_by_that_speaker():
    src = "**Sam:**\n\n> The office is closed.\n>\n> Until Friday.\n\n> Keys to the desk.\n\n**Lee:** Right.\n"
    assert published(src) == [
        (3, "quoted", "Sam", "The office is closed."),
        (5, "quoted", "Sam", "Until Friday."),
        (7, "quoted", "Sam", "Keys to the desk."),
        (9, "speech", "Lee", "Right."),
    ]


def test_blockquote_after_a_labelled_paragraph_is_read_by_that_speaker():
    assert published("**Sam:** It said this:\n\n> Closed.\n") == [
        (1, "speech", "Sam", "It said this:"), (3, "quoted", "Sam", "Closed.")]


def test_narration_or_a_heading_ends_the_reading():
    assert published("**Sam:**\n\n> One.\n\nNarration.\n\n> Two.\n\n**Sam:**\n\n## Part\n\n> Three.\n")[1:] == [
        (5, "narration", None, "Narration."), (7, "quoted", None, "Two."),
        (11, "heading", None, "Part"), (13, "quoted", None, "Three.")]


def test_hybrid_label_is_speech_and_unlabelled_quote_paragraphs_carry_it_on():
    src = "> **Sam:** I went home.\n>\n> I did not go back.\n\n> Ever.\n\nShe left.\n\n> **Lee:** Why?\n> Really.\n"
    assert published(src) == [
        (1, "speech", "Sam", "I went home."),
        (3, "speech", "Sam", "I did not go back."),
        (5, "speech", "Sam", "Ever."),
        (7, "narration", None, "She left."),
        (9, "speech", "Lee", "Why? Really."),
    ]


def test_published_text_drops_timestamps_and_heading_markup():
    assert published("## **The Notice** <!--(00:00)-->\n\n**Sam:**<!--(00:04)--> Hello.\n") == [
        (1, "heading", None, "The Notice"), (3, "speech", "Sam", "Hello.")]


def test_cli_writes_turns(capsys):
    assert cli.main(["to-json", "--as", "turns", str(FIXTURES / "published-quoted.md")]) == 0
    assert json.loads(capsys.readouterr().out)["format"] == "episode-format.turns"
