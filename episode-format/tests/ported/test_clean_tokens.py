import pytest

from episode_format.token import (  # Replace with your actual module
    Token,
    TokenType,
    clean_comments,
)

test_cases = [
    (
        [
            Token(TokenType.HTMLCOMMENT_LINE, "<!-- comment -->", 1),
            Token(TokenType.LINEBREAK_LINE, "\n", 2),
            Token(TokenType.LINEBREAK_LINE, "\n", 3),
            Token(TokenType.NARRATION_LINE, "This is a narration.", 4)
        ],
        [
            Token(TokenType.NARRATION_LINE, "This is a narration.", 4)
        ]
    ),
]

def tokens_to_str(tokens : list[Token]) -> str:
    """Utility function to convert a list of tokens to a string representation."""
    return '[{}]'.format(', '.join(f'Token({token.token_type}, {token.value}, {token.line_no})' for token in tokens))

# 
@pytest.mark.parametrize("input_tokens,expected_output", test_cases)
def test_clean_comments(input_tokens : list[Token], expected_output : list[Token]) -> None:
    actual_output = clean_comments(input_tokens)
    assert actual_output == expected_output, (
        f'Expected and actual outputs do not match.\n'
        f'Expected: {tokens_to_str(expected_output)}\n'
        f'Actual:   {tokens_to_str(actual_output)}'
    )
