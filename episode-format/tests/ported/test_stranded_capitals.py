"""Mid-sentence capitals: the mirror of the lowercase-after-period defect."""
from episode_format.transcript_utils import check_stranded_capitals

GLOSSARY = {"wikipedia", "english", "ada", "lovelace"}


def flags(text):
    issues, _ = check_stranded_capitals(text, 1, GLOSSARY)
    return [i[1] for i in issues]


def candidates(text):
    _, cands = check_stranded_capitals(text, 1, GLOSSARY)
    return cands


def test_flags_common_word_capitalized_mid_sentence():
    assert flags("it's copying a file basically, You're being paid to copy")


def test_ignores_real_sentence_start():
    assert not flags("That is the point. And then it works.")


def test_ignores_paragraph_start():
    assert not flags("And then it works out fine.")


def test_glossary_term_is_never_flagged():
    assert not flags("a gigabyte of Wikipedia data, which is a lot")


def test_unknown_capital_is_a_candidate_not_an_error():
    assert not flags("he ran it on Linux the whole time")
    assert candidates("he ran it on Linux the whole time") == ["Linux"]


def test_ignores_capital_after_descript_restart_marker():
    assert not flags("but the r- if I run it on-- Okay, like, here's the thing")


def test_ignores_capital_inside_a_title_run():
    assert not flags("sing the Row, Row, Row Your Boat song")


def test_ignores_capital_opening_a_quote():
    assert not flags('and he said, "Then it would work"')


# --- talk-over zone detection -------------------------------------------------
from episode_format.transcript_utils import find_shred_zones


def zones(turns):
    return find_shred_zones([(i * 2 + 1, s, t) for i, (s, t) in enumerate(turns)])


def test_finds_a_talk_over_zone():
    got = zones([
        ("Adam", "So it needs the one big machine in the building."),
        ("Sam", "Oh, wow."),
        ("Adam", "And..."),
        ("Sam", "And so..."),
        ("Adam", "And it breaks the rule, and it's slow, and to wait..."),
    ])
    assert len(got) == 1


def test_ordinary_dialogue_is_not_a_zone():
    # alternating speakers with complete turns — the whole episode looks like
    # this, so alternation alone must not trigger
    assert zones([
        ("Adam", "So I sent you a note yesterday, what did it say?"),
        ("Sam", "You found us a small job that pays quite well."),
        ("Adam", "It is a real contest and it has been around twenty years."),
        ("Sam", "I think I worked this out though, it is the order."),
    ]) == []


def test_needs_more_than_one_speaker():
    # one speaker trailing off repeatedly is not a talk-over
    assert zones([
        ("Adam", "And..."), ("Adam", "So..."), ("Adam", "Then...")
    ]) == []


def test_needs_three_turns():
    assert zones([("Adam", "And..."), ("Sam", "So...")]) == []
