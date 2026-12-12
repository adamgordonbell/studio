"""The word-preservation check (episode_format.lint.words), ported with the tool."""

import difflib

from episode_format.lint.words import (
    build_speaker_map,
    extract_words,
    find_moves,
    format_inline,
)


def _opcodes(before: str, after: str):
    bt = extract_words(before)
    at = extract_words(after)
    matcher = difflib.SequenceMatcher(
        None, [t.word for t in bt], [t.word for t in at], autojunk=False
    )
    ops = list(matcher.get_opcodes())
    moves = find_moves(ops, bt, at)
    return ops, moves, bt, at


def _change_count(before: str, after: str) -> int:
    ops, moves, _, _ = _opcodes(before, after)
    return sum(1 for n, (op, *_) in enumerate(ops) if op != "equal" and n not in moves)


def _format(before: str, after: str) -> str:
    ops, moves, bt, at = _opcodes(before, after)
    bsm = build_speaker_map(before)
    asm = build_speaker_map(after)
    return format_inline(ops, bt, at, moves, before_speaker_map=bsm, after_speaker_map=asm)


class TestExtractWords:
    def test_strips_speaker_label_blockquote(self) -> None:
        tokens = extract_words("> Adam: Hello world.\n> Sam: Goodbye.\n")
        words = [t.word for t in tokens]
        assert words == ["hello", "world", "goodbye"]

    def test_strips_timestamps(self) -> None:
        tokens = extract_words("> Adam: Hello.\n")
        words = [t.word for t in tokens]
        assert words == ["hello"]

    def test_skips_headings(self) -> None:
        tokens = extract_words("## Intro\n> Adam: Hello.\n")
        words = [t.word for t in tokens]
        assert words == ["hello"]

    def test_skips_html_comments(self) -> None:
        tokens = extract_words("<!-- markdownlint-disable -->\n> Adam: Hello.\n")
        words = [t.word for t in tokens]
        assert words == ["hello"]

    def test_tracks_line_numbers(self) -> None:
        tokens = extract_words("\n> Adam: Hello.\n\n> Sam: World.\n")
        assert tokens[0].line_no == 2
        assert tokens[1].line_no == 4

    def test_lowercase(self) -> None:
        tokens = extract_words("> Adam: HELLO World.\n")
        assert [t.word for t in tokens] == ["hello", "world"]

    def test_strips_narration_speaker_label(self) -> None:
        tokens = extract_words("**Adam:** Hello world.\n")
        assert [t.word for t in tokens] == ["hello", "world"]

    def test_strips_narration_multi_word_speaker(self) -> None:
        tokens = extract_words("**Mary Jo:** Hello world.\n")
        assert [t.word for t in tokens] == ["hello", "world"]

    def test_plain_narration_no_label_unchanged(self) -> None:
        tokens = extract_words("Some narration text.\n")
        assert [t.word for t in tokens] == ["some", "narration", "text"]


class TestBuildSpeakerMap:
    def test_single_speaker(self) -> None:
        content = "> Adam: Hello world.\n"
        m = build_speaker_map(content)
        assert m == {1: "Adam"}

    def test_multiple_speakers(self) -> None:
        content = "> Adam: Hello.\n\n> Lee: Goodbye.\n"
        m = build_speaker_map(content)
        assert m[1] == "Adam"
        assert m[3] == "Lee"

    def test_ignores_non_quote_lines(self) -> None:
        content = "## Heading\n> Adam: Hello.\n"
        m = build_speaker_map(content)
        assert 1 not in m
        assert m[2] == "Adam"

    def test_multi_word_speaker(self) -> None:
        content = "> Mary Jo: Hello.\n"
        m = build_speaker_map(content)
        assert m[1] == "Mary Jo"

    def test_narration_speaker(self) -> None:
        content = "**Adam:** Hello world.\n"
        m = build_speaker_map(content)
        assert m == {1: "Adam"}

    def test_narration_multi_word_speaker(self) -> None:
        content = "**Mary Jo:** Hello.\n"
        m = build_speaker_map(content)
        assert m[1] == "Mary Jo"

    def test_mixed_quote_and_narration(self) -> None:
        content = "**Adam:** Narration.\n\n> Lee: Quote.\n"
        m = build_speaker_map(content)
        assert m[1] == "Adam"
        assert m[3] == "Lee"


class TestFormattingOnly:
    def test_paragraph_split(self) -> None:
        before = "> Adam: Hello world. This is a test.\n"
        after = "> Adam: Hello world.\n\n> Adam: This is a test.\n"
        assert _change_count(before, after) == 0

    def test_paragraph_merge(self) -> None:
        before = "> Adam: Hello world.\n\n> Adam: This is a test.\n"
        after = "> Adam: Hello world. This is a test.\n"
        assert _change_count(before, after) == 0

    def test_speaker_label_change(self) -> None:
        before = "> Adam: Hello world.\n"
        after = "> Sam: Hello world.\n"
        assert _change_count(before, after) == 0

    def test_capitalization(self) -> None:
        before = "> Adam: Hello World.\n"
        after = "> Adam: hello world.\n"
        assert _change_count(before, after) == 0

    def test_punctuation_change(self) -> None:
        before = "> Adam: Hello world.\n"
        after = "> Adam: Hello world!\n"
        assert _change_count(before, after) == 0

    def test_comma_removal(self) -> None:
        before = "> Adam: Hello, world.\n"
        after = "> Adam: Hello world.\n"
        assert _change_count(before, after) == 0

    def test_heading_added(self) -> None:
        before = "> Adam: Hello world.\n"
        after = "## Intro\n> Adam: Hello world.\n"
        assert _change_count(before, after) == 0


class TestGetDiffs:
    def test_identical_is_empty(self) -> None:
        assert _change_count("> Adam: Hello.\n", "> Adam: Hello.\n") == 0

    def test_word_removed(self) -> None:
        assert (
            _change_count("> Adam: completely different.\n", "> Adam: different.\n")
            == 1
        )

    def test_word_added(self) -> None:
        assert (
            _change_count("> Adam: different.\n", "> Adam: completely different.\n")
            == 1
        )

    def test_word_replaced(self) -> None:
        assert _change_count("> Adam: chalk River.\n", "> Adam: Chaulk River.\n") == 1

    def test_filler_removed(self) -> None:
        assert _change_count("> Adam: um hello.\n", "> Adam: hello.\n") == 1

    def test_words_moved_not_flagged(self) -> None:
        before = "> Adam: Hello world.\n> Sam: Goodbye.\n"
        after = "> Adam: world Hello.\n> Sam: Goodbye.\n"
        assert _change_count(before, after) == 0

    def test_words_moved_across_lines_not_flagged(self) -> None:
        before = "> Adam: Hello yeah.\n> Sam: Goodbye.\n"
        after = "> Adam: Hello.\n> Sam: yeah Goodbye.\n"
        assert _change_count(before, after) == 0


class TestLineNumbers:
    def test_deletion_shows_correct_line_not_l0(self) -> None:
        # "completely" deleted from line 2; after has no token at that position
        before = "\n> Adam: completely different.\n"
        after = "\n> Adam: different.\n"
        output = _format(before, after)
        assert "L0 " not in output
        assert "L2 (Adam):" in output

    def test_insertion_shows_after_line(self) -> None:
        before = "> Adam: different.\n"
        after = "> Adam: completely different.\n"
        output = _format(before, after)
        assert "L1 (Adam):" in output


class TestTruncation:
    def _many_words(self, n: int) -> str:
        return " ".join(f"word{i}" for i in range(n))

    def test_short_block_renders_inline(self) -> None:
        before = f"> Adam: {self._many_words(5)} end.\n"
        after = "> Adam: end.\n"
        output = _format(before, after)
        assert "{-word0-}" in output
        assert "[" not in output

    def test_long_block_renders_summary(self) -> None:
        before = f"> Adam: {self._many_words(15)} end.\n"
        after = "> Adam: end.\n"
        output = _format(before, after)
        assert "{-word0-}" not in output
        assert "[15w:" in output
        assert '"word0 word1 word2 word3' in output

    def test_long_block_context_still_shown(self) -> None:
        before = f"> Adam: context {self._many_words(15)} end.\n"
        after = "> Adam: context end.\n"
        output = _format(before, after)
        assert "context" in output
        assert "end" in output
        assert "[15w:" in output

    def test_exactly_threshold_renders_inline(self) -> None:
        before = f"> Adam: {self._many_words(10)} end.\n"
        after = "> Adam: end.\n"
        output = _format(before, after)
        assert "{-word0-}" in output
        assert "[10w:" not in output

    def test_one_over_threshold_renders_summary(self) -> None:
        before = f"> Adam: {self._many_words(11)} end.\n"
        after = "> Adam: end.\n"
        output = _format(before, after)
        assert "[11w:" in output


class TestSpeakerLabels:
    def test_speaker_appears_for_replacement(self) -> None:
        before = "> Lee: chalk River.\n"
        after = "> Lee: Chaulk River.\n"
        output = _format(before, after)
        assert "(Lee)" in output

    def test_speaker_appears_for_deletion(self) -> None:
        before = "> Lee: um hello.\n"
        after = "> Lee: hello.\n"
        output = _format(before, after)
        assert "(Lee)" in output
        assert "L0:" not in output

    def test_correct_speaker_for_each_line(self) -> None:
        before = "> Adam: Hello world.\n> Sam: Goodbye cruel world.\n"
        after = "> Adam: Hello world.\n> Sam: Goodbye world.\n"
        output = _format(before, after)
        assert "(Sam)" in output
        assert "(Adam)" not in output

    def test_speaker_appears_for_narration_change(self) -> None:
        before = "**Adam:** Hello world.\n"
        after = "**Adam:** Hello.\n"
        output = _format(before, after)
        assert "(Adam)" in output

    def test_no_speaker_map_no_parens(self) -> None:
        ops, moves, bt, at = _opcodes("> Adam: chalk River.\n", "> Adam: Chaulk River.\n")
        output = format_inline(ops, bt, at, moves)
        assert "(" not in output

    def test_multi_word_speaker_name(self) -> None:
        before = "> Mary Jo: chalk River.\n"
        after = "> Mary Jo: Chaulk River.\n"
        output = _format(before, after)
        assert "(Mary Jo)" in output


class TestMoveSpeakerLabels:
    def test_move_line_shows_speaker(self) -> None:
        # Lee's word moves; insertion line should show Lee
        before = "> Adam: hello.\n> Lee: world.\n> Adam: goodbye.\n"
        after = "> Lee: world.\n> Adam: hello goodbye.\n"
        output = _format(before, after)
        assert "(Lee)" in output

    def test_cross_speaker_context_annotated(self) -> None:
        # Lee's words sandwiched by Adam before, then at end of Lee after
        before = "> Adam: prefix.\n> Lee: moved.\n> Adam: suffix.\n"
        after = "> Adam: prefix suffix.\n> Lee: moved.\n"
        output = _format(before, after)
        assert "[Adam]" in output

    def test_same_speaker_no_transition_annotation(self) -> None:
        # All context is same speaker — [Lee] appears once, not repeated mid-line
        before = "> Lee: one two.\n> Lee: three four.\n"
        after = "> Lee: three one two four.\n"
        output = _format(before, after)
        lines = [l for l in output.splitlines() if "{-" in l or "{+" in l]
        for line in lines:
            # [Lee] should appear at most once per context line
            assert line.count("[Lee]") <= 1
