"""`{@t}` take anchors: a trailing `{@seconds}` or `{@m:ss}` pins a draft line
to a source time. The Descript build reads one only at the very end of a line,
so the parser must write it back there, with nothing after it."""

import pytest

from episode_format import json_io, token
from episode_format import paragraph_parser as pp
from episode_format.token import TokenType


def paragraphs(src):
    doc = pp.document_from_str(src)
    return [p for sec in doc.sections for ss in sec.subsections for p in ss.paragraphs]


def stable(src):
    once = pp.document_from_str(src).raw_string()
    assert pp.document_from_str(once).raw_string() == once
    return once


@pytest.mark.parametrize("line, expected", [
    ("so it was. {@12.5}", "so it was. {@12.5}"),
    ("so it was {@12.5}", "so it was. {@12.5}"),          # the period goes on the text
    ("so it was, {@754}", "so it was. {@754}"),
    ("so it was? {@12:34.5}", "so it was? {@12:34.5}"),
    ("so it was... {@1:02:03}", "so it was. {@1:02:03}"),  # the lossy `...` rule, unchanged
    ("so it was.{@ 12.5 }", "so it was. {@12.5}"),
])
def test_add_period_leaves_a_trailing_anchor_last(line, expected):
    assert token.add_period(line) == expected


def test_anchor_mid_line_is_text():
    assert token.add_period("at {@12.5} he said") == "at {@12.5} he said."


def test_quote_anchor_round_trips_at_the_end_of_the_line():
    src = "# H\n\n> Sam: One thing. Then another. {@2243.39}\n\nNarration here. {@12:34.5}\n"
    quote, narration = paragraphs(src)
    assert (quote.speaker, quote.anchor, [s.text for s in quote.sentences]) == (
        "Sam", "2243.39", ["One thing.", "Then another."])
    assert (narration.anchor, [s.text for s in narration.sentences]) == ("12:34.5", ["Narration here."])
    assert quote.raw_string() == "> Sam: One thing. Then another. {@2243.39}"
    assert stable(src).endswith("> Sam: One thing. Then another. {@2243.39}\n\nNarration here. {@12:34.5}")


def test_anchor_is_not_part_of_the_text():
    (p,) = paragraphs("# H\n\n> Sam: First ~~cut this~~ thing. Keep this. {@7}\n")
    assert p.text() == "First ~~cut this~~ thing. Keep this."
    assert "{@" not in p.text_without_strikeouts()
    assert p.word_count() == 6
    assert p.line_no_string() == "> Sam: First ~~cut this~~ thing. Keep this. {@7} (3)"
    assert p.sentence_no_string() == "> Sam: First ~~cut this~~ thing. (3.1) Keep this. (3.2) {@7}"


def test_speakerless_and_bold_label_quotes_keep_their_anchor():
    bare, bold = paragraphs("# H\n\n> Read aloud. {@3}\n\n> **Sam:** Hello there. {@4.25}\n")
    assert (bare.speaker, bare.anchor, bare.raw_string()) == ("", "3", "> Read aloud. {@3}")
    assert (bold.speaker, bold.anchor, bold.raw_string()) == ("Sam", "4.25", "> Sam: Hello there. {@4.25}")


def test_line_ending_in_a_colon_before_an_anchor():
    (p,) = paragraphs("# H\n\n> Sam: If you were always generous: {@9}\n")
    assert ([s.text for s in p.sentences], p.anchor) == (["If you were always generous:"], "9")


def test_list_item_anchor_stays_on_its_line():
    assert stable("# H\n\n- One item {@5}\n- Two items\n").endswith("- One item. {@5}\n- Two items.")


def test_unsplittable_narration_keeps_its_anchor_last():
    assert stable("# H\n\n?! {@5}\n").endswith("?! {@5}")


def test_convert_to_paragraph_reads_an_anchor():
    p = pp.convert_to_paragraph(TokenType.QUOTE_LINE, 7, "Sam", "Hello there {@12.5}")
    assert (p.anchor, p.raw_string()) == ("12.5", "> Sam: Hello there. {@12.5}")


def test_anchor_in_document_json():
    doc = pp.document_from_str("# H\n\n> Sam: Pinned. {@12.5}\n\n> Sam: Not pinned.\n")
    data = json_io.document_to_dict(doc)
    pinned, plain = data["sections"][0]["subsections"][0]["paragraphs"]
    assert pinned["anchor"] == "12.5"
    assert "anchor" not in plain                      # absent, not null: older JSON is unchanged
    assert json_io.document_to_dict(json_io.document_from_dict(data)) == data
    assert json_io.to_markdown(data) == doc.raw_string()
