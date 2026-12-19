"""The word-comparison rule, held to the shared table both parsers use."""
import json
from pathlib import Path

import pytest

from episode_format.word_key import word_key, word_keys

TABLE = json.loads((Path(__file__).parent.parent / "conformance" / "words" / "word-keys.json").read_text())


@pytest.mark.parametrize("case", TABLE["cases"], ids=[c["text"] for c in TABLE["cases"]])
def test_word_keys(case):
    assert word_keys(case["text"]) == case["keys"]


def test_inside_apostrophe_is_kept_edge_ones_are_not():
    assert word_key("we're") != word_key("were")
    assert word_key("'Cause") == word_key("Cause") == word_key("’cause")
    assert word_key("players'") == word_key("players")
