from pathlib import Path

import pytest

from episode_format.token import Token, TokenType, tokenize
from episode_format.util import trim_indent

_ = pytest

def test_tokenize1() -> None:
    input_str = "## Subheading\n# Heading\nBody line"
    tokens = tokenize(input_str)
    assert tokens[0].token_type == TokenType.SUBHEADING
    assert tokens[0].value ==  "Subheading"
    assert tokens[1].token_type == TokenType.HEADING
    assert tokens[1].value == "Heading"
    assert tokens[2].token_type == TokenType.NARRATION_LINE
    assert tokens[2].value == "Body line."

def test_tokenize2() -> None:
    input_str = "## Subheading\n<!-- -->\nBody line"
    tokens = tokenize(input_str)
    assert tokens[0].token_type == TokenType.SUBHEADING
    assert tokens[0].value == "Subheading"
    assert tokens[1].token_type == TokenType.NARRATION_LINE
    assert tokens[1].value == "Body line."

# 
def test_tokenize_file() -> None:
    expected_tokens = [
        Token(TokenType.HEADING, "Intro", 3, raw=True),
        Token(TokenType.NARRATION_LINE, "Hi, this is CoRecursive,", 5, raw=True),
        Token(TokenType.NARRATION_LINE, "Have you ever had", 7, raw=True),
        Token(TokenType.NARRATION_LINE, "Here is some xml:", 9, raw=True),
        Token(TokenType.NARRATION_LINE, "one two three four", 9, raw=True),
        Token(TokenType.HEADING, "Setup",9, raw=True),
        Token(TokenType.SUBHEADING, "Intro",9, raw=True),
        Token(TokenType.NARRATION_LINE, "But these things happen,", 12, raw=True),
        Token(TokenType.NARRATION_LINE, "If you build software,", 14, raw=True),
        Token(TokenType.SUBHEADING, "First Trouble (B)", 10, raw=True),
        Token(TokenType.QUOTE_LINE, "Guest: I had a", 16, raw=True),
        Token(TokenType.NARRATION_LINE, "It could be something", 18, raw=True),
        Token(TokenType.QUOTE_LINE, "Guest: Uh, so I", 20, raw=True),
        Token(TokenType.QUOTE_LINE, "Guest: total stress.", 22, raw=True),
        Token(TokenType.NARRATION_LINE, "But before he could", 24, raw=True),
        Token(TokenType.NARRATION_LINE, "He'd count the people", 26, raw=True),
        Token(TokenType.NARRATION_LINE, "But what happens if", 28, raw=True),
        Token(TokenType.NARRATION_LINE, "He was in charge", 30, raw=True),
        Token(TokenType.NARRATION_LINE, "So after the numbers", 32, raw=True),
        Token(TokenType.QUOTE_LINE, "Guest: Yeah, I naively", 34, raw=True),
        Token(TokenType.QUOTE_LINE, "Guest: You know? And", 36, raw=True),
        Token(TokenType.NARRATION_LINE, "That seems fast! It", 38, raw=True),
    ]
    file_path = str(Path(__file__).parent / "data" / "test1_head.md")
    with open(file_path, 'r') as file:
        input_str = file.read()
    tokens = tokenize(input_str)
    assert len(tokens) == len(expected_tokens)
    for token, expected_token in zip(tokens, expected_tokens):
        assert (token.token_type == expected_token.token_type and
            token.value.split()[:4] == expected_token.value.split()[:4]), (
            f"Token and expected token do not match. Token: {token.token_type}:{token.value}, "
            f"Expected: {expected_token.token_type}:{expected_token.value}")

def test_heading_insert() -> None:
    input_str = trim_indent("""
        You call support, they figure it out, and you move on. It's a lot.
    """)
    tokens = tokenize(input_str)
    print(tokens)
    assert tokens[0].token_type == TokenType.HEADING
    assert tokens[0].value == "Heading"
    assert tokens[1].token_type ==  TokenType.NARRATION_LINE
    assert tokens[1].value == "You call support, they figure it out, and you move on. It's a lot."

def test_tokenize3() -> None:
    input_str = trim_indent("""
        - **Sub-item 1**: Details about this item.
        - **Sub-item 2**: More information or context.
        - **Sub-item 3**: Additional descriptions.
    """)
    tokens = tokenize(input_str, False)
    assert tokens[0].token_type == TokenType.LIST_LINE
    assert tokens[0].value == "**Sub-item 1**: Details about this item."
    assert tokens[1].token_type == TokenType.LIST_LINE
    assert tokens[1].value == "**Sub-item 2**: More information or context."
    assert tokens[2].token_type == TokenType.LIST_LINE
    assert tokens[2].value == "**Sub-item 3**: Additional descriptions."
