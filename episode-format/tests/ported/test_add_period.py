import pytest

from episode_format import token

test_cases = [
    ("This is a test.", "This is a test."),
    ("How are you?", "How are you?"),
    ("Watch out!", "Watch out!"),
    ("This is a test,", "This is a test."),
    ("Are you sure;", "Are you sure."),
    ("Did she say, 'Stop'?", "Did she say, 'Stop'?"),
    ("He shouted, 'Go!'", "He shouted, 'Go!'"),
    ("I wonder what happened...", "I wonder what happened."),
    ("Is this real?~~", "Is this real?~~"),
    ("No way!", "No way!"),
    ("She asked, 'Can we go?'", "She asked, 'Can we go?'"),
    ("He yelled, 'Stop!'", "He yelled, 'Stop!'"),
    ("", ""),
    ("     ", ""),
    ("She whispered, 'Be quiet.'", "She whispered, 'Be quiet.'"),
    ("He exclaimed, 'What a game!'", "He exclaimed, 'What a game!'"),
    ("This is a test", "This is a test."),
    ("Hello", "Hello."),
    ("This sentence is correct.", "This sentence is correct."),
    ("What is the meaning of life @", "What is the meaning of life @."),
    ("What is the meaning of life ~~life,~~", "What is the meaning of life ~~life.~~"),
    ("What is the meaning of life ~~life;~~", "What is the meaning of life ~~life.~~"),
    ("What is the meaning of life ~~life-~~", "What is the meaning of life ~~life.~~"),
]

# 
@pytest.mark.parametrize("input_string,expected_output", test_cases)
def test_add_period(input_string: str, expected_output : str) -> None:
    assert token.add_period(input_string) == expected_output
