from pprint import pprint

from episode_format import util
from episode_format.paragraph_parser import convert_to_paragraph_lark
from episode_format.token import Token, TokenType


# 
def test_paragraph_sentences0() -> None:
    input_text = "This is the first sentence."
    paragraph = convert_to_paragraph_lark([Token(TokenType.NARRATION_LINE, input_text, 1)])
    actual_sentences = [sentence.text for sentence in paragraph[0].sentences]
    pprint(actual_sentences)

# 
def test_paragraph_sentences1() -> None:
    input_text = "This, is the first sentence. This is the second."
    paragraph = convert_to_paragraph_lark([Token(TokenType.NARRATION_LINE, input_text, 789)])
    actual_sentences = [sentence.text for sentence in paragraph[0].sentences]
    pprint(actual_sentences)

# 
def test_paragraph_sentences2() -> None:
    input_text = "Guest: This, is the first sentence. This is the second."
    paragraph = convert_to_paragraph_lark([Token(TokenType.QUOTE_LINE, input_text, 13433)])
    actual_sentences = [sentence.text for sentence in paragraph[0].sentences]
    pprint(actual_sentences)
    pprint(paragraph[0].raw_string())

# 
def test_paragraph_sentences2b() -> None:
    input_text = util.trim_indent("""
    Guest: So the crew was wary. They saw the new job as this: visit each small group, one by one. Walk into the room and say, "We're taking over the build. It's going to have to go our way."
    """).strip()
    paragraph = convert_to_paragraph_lark([Token(TokenType.QUOTE_LINE, input_text, 13433)])
    actual_sentences = [sentence.text for sentence in paragraph[0].sentences]
    pprint(actual_sentences)
    pprint(paragraph[0].raw_string())

# 
def test_paragraph_sentences3() -> None:
    input_text = "Here we go ... this is the first sentence. This is the second sentence! Is this the third sentence? Yes, it is."
    expected_sentences = [
        "Here we go ... this is the first sentence.",
        "This is the second sentence!",
        "Is this the third sentence?",
        "Yes, it is."
    ]
    paragraph = convert_to_paragraph_lark([Token(TokenType.NARRATION_LINE, input_text, 1)])
    actual_sentences = [sentence.text for sentence in paragraph[0].sentences]
    assert expected_sentences == actual_sentences

    expected_sentences = [
        "Here we go ... this is the first sentence. (1.1)",
        "This is the second sentence! (1.2)",
        "Is this the third sentence? (1.3)",
        "Yes, it is. (1.4)"
    ]
    actual_sentences = [sentence.detail_text() for sentence in paragraph[0].sentences]
    print(actual_sentences)
    assert expected_sentences == actual_sentences

# 
def test_paragraph_sentences4() -> None:
    input_text = "Thanks to Sam for $400.00.\" Also checkout the newsletter and my #hashtag ~~or @somehandle.~~ And go to example.com/supporters to support the podcast. And to learn c# or .net, go to example.org."
    expected_sentences = [
        "Thanks to Sam for $400.00.\"",
        "Also checkout the newsletter and my #hashtag ~~or @somehandle.~~",
        "And go to example.com/supporters to support the podcast.",
        "And to learn c# or .net, go to example.org.",
    ]
    paragraph = convert_to_paragraph_lark([Token(TokenType.NARRATION_LINE, input_text, 1)])
    actual_sentences = [sentence.text for sentence in paragraph[0].sentences]
    assert expected_sentences == actual_sentences

# 
def test_paragraph_sentences5() -> None:
    input_text = util.trim_indent("""
    So when we offer a way to handle ~~these harder cases,~~ the people with easy cases get annoyed because ~~they are like, they're like,~~ "Don't touch my tools. I don't want to work that way."
    """).strip()
    expected_sentences = [
        """So when we offer a way to handle ~~these harder cases,~~ the people with easy cases get annoyed because ~~they are like, they're like,~~ "Don't touch my tools.""",
        """I don't want to work that way.\"""",
    ]
    paragraph = convert_to_paragraph_lark([Token(TokenType.NARRATION_LINE, input_text, 1)])
    actual_sentences = [sentence.text for sentence in paragraph[0].sentences]
    assert expected_sentences == actual_sentences

# 
def test_two_paragraphs1() -> None:
    tokens = [
        Token(TokenType.QUOTE_LINE, 'Adam: This is the first section.', 3),
        Token(TokenType.QUOTE_LINE, 'Adam: This is the first section.', 4),
    ]
    paragraphs = convert_to_paragraph_lark(tokens)
    print(paragraphs)
    assert len(paragraphs) == 2
    print(paragraphs[0].raw_string())
    print(paragraphs[1].raw_string())

# 
def test_four_paragraphs2() -> None:
    tokens = [
        Token(TokenType.NARRATION_LINE, 'This is the first narration section.', 3),
        Token(TokenType.QUOTE_LINE, 'Adam: This is the first section.', 4),
        Token(TokenType.QUOTE_LINE, 'Adam: This is the first section.', 5),
        Token(TokenType.NARRATION_LINE, 'This is the first narrations section.', 6),
    ]
    paragraphs = convert_to_paragraph_lark(tokens)
    print(paragraphs)
    assert len(paragraphs) == 4
    print(paragraphs[0].raw_string())
    print(paragraphs[1].raw_string())
    print(paragraphs[2].raw_string())
    print(paragraphs[3].raw_string())
