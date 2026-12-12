import re
from typing import Any, List


class TokenType:
    HEADING = "HEADING"
    SUBHEADING = "SUBHEADING"
    QUOTE_LINE = "QUOTE"
    NARRATION_LINE = "NARRATION"
    LINEBREAK_LINE = "LINEBREAK"
    LIST_LINE = "LIST"
    HTMLCOMMENT_LINE = "HTMLCOMMENT"

SENTENCE_ENDED_RE = re.compile(r"""[.?!:]["'`)\]]*(?:~~)?$""")

# A take anchor: `{@754.3}`, `{@12:34.5}` or `{@1:02:03}` at the very end of a
# line pins the line to a source time. The Descript build reads it only there,
# so nothing may be written after it.
ANCHOR_TIME = r"(?:\d+:)?(?:\d+:)?\d+(?:\.\d+)?"
TRAILING_ANCHOR_RE = re.compile(rf"\s*\{{@\s*({ANCHOR_TIME})\s*\}}$")


def add_period(string: str) -> str:
    string = string.strip()  # Remove leading and trailing spaces

    if not string:
        return string

    # A trailing take anchor stays last: the sentence ending goes on the text
    # before it.
    anchor = TRAILING_ANCHOR_RE.search(string)
    if anchor and anchor.start() > 0:
        return f"{add_period(string[:anchor.start()])} {{@{anchor.group(1)}}}"

    # Define mid-sentence punctuation marks
    mid_sentence_punctuation = (",", ";", "-","–")
    mid_sentence_strike_out = (",~~", ";~~", "-~~","–~~")
    ellipsis = "..."

    # Check if the string ends with an ellipsis
    if string.endswith(ellipsis):
        string = string[:-len(ellipsis)]  # Remove the ellipsis
    # Check if the string ends with any other mid-sentence punctuation
    elif string.endswith(mid_sentence_punctuation):
        string = string[:-1]  # Remove the last character (the punctuation mark)
    elif string.endswith(mid_sentence_strike_out):
        string = string[:-3]  # Remove the last character (the punctuation mark)
        string += ".~~"

    # Add a period unless the line already ends a sentence: end punctuation,
    # then any closing quotes or brackets, then an optional strikeout close.
    # So `Really?!`, `(so it goes.)` and `are good.'"` are left as they are.
    if not SENTENCE_ENDED_RE.search(string):
        string += "."

    return string

class Token:
    def __init__(self, token_type: str, value: str, line_no: int, raw : bool = False):
        self.token_type = token_type
        self.value = value
        self.line_no = line_no
        if not raw:
            if self.token_type == TokenType.LINEBREAK_LINE:
                self.value = ""
            elif self.token_type == TokenType.NARRATION_LINE:
                self.value = add_period(self.value)
            elif self.token_type == TokenType.QUOTE_LINE:
                self.value = add_period(self.value)
            elif self.token_type == TokenType.LIST_LINE:
                self.value = add_period(self.value)
    def __eq__(self, other : Any) -> bool:
        if not isinstance(other, Token):
            return NotImplemented
        return (self.token_type == other.token_type and
                self.value == other.value and
                self.line_no == other.line_no)

    def __repr__(self) -> str:
        return f"Token(token_type={self.token_type!r}, value={self.value!r})"

    def __hash__(self) -> int:
        return hash((self.token_type, self.value, self.line_no))

    def raw_string(self) -> str:
        if self.token_type == TokenType.SUBHEADING:
            return f"## {self.value}"
        elif self.token_type == TokenType.HEADING:
            return f"# {self.value}"
        elif self.token_type == TokenType.QUOTE_LINE:
            return f"> {self.value}"
        elif self.token_type == TokenType.LIST_LINE:
            return f"- {self.value}"
        elif self.token_type == TokenType.NARRATION_LINE:
            return self.value
        else:
            return self.value

    def line_no_string(self) -> str:
        if self.token_type == TokenType.SUBHEADING:
            return f"## {self.value}"
        elif self.token_type == TokenType.HEADING:
            return f"# {self.value}"
        elif self.token_type == TokenType.QUOTE_LINE:
            return f"> {self.value} ({self.line_no})"
        elif self.token_type == TokenType.LIST_LINE:
            return f"- {self.value} ({self.line_no})"
        elif self.token_type == TokenType.NARRATION_LINE:
            return f"{self.value} ({self.line_no})"
        else:
            return self.value

def tokenize_line(line: str, line_no: int) -> Token:
    line = line.strip()
    if line:
        if line.startswith("##"):
            return Token(TokenType.SUBHEADING, line.strip("## "), line_no)
        elif line.startswith("#"):
            return Token(TokenType.HEADING, line.strip("# "), line_no)
        elif line.startswith("<!--"):
            return Token(TokenType.HTMLCOMMENT_LINE, line, line_no)
        elif line.startswith(">") and not line.strip("> "):
            # A bare ">" joins the paragraphs of one multi-paragraph blockquote;
            # in Markdown it is a paragraph break, so it tokenizes as one.
            return Token(TokenType.LINEBREAK_LINE, "", line_no)
        elif line.startswith(">"):
            return Token(TokenType.QUOTE_LINE, line.strip("> "), line_no)
        elif line.startswith("- "):
            return Token(TokenType.LIST_LINE, line.strip("- "), line_no)
        else:
            return Token(TokenType.NARRATION_LINE, line, line_no)
    else:
        return Token(TokenType.LINEBREAK_LINE, line, line_no)

def clean_comments(tokens : List[Token]) -> List[Token]:
    tokens = [
        token for token in tokens
        if token.token_type != TokenType.HTMLCOMMENT_LINE
        and token.token_type != TokenType.LINEBREAK_LINE
    ]
    return tokens

def fix_heading(tokens: List[Token]) -> List[Token]:
    # Find the index of the first QUOTE_LINE, LIST_LINE, or NARRATION_LINE token
    first_special_index = next((i for i, token in enumerate(tokens) if token.token_type in {TokenType.QUOTE_LINE, TokenType.LIST_LINE, TokenType.NARRATION_LINE}), None)

    # If no such token is found, or if it's after a HEADING or SUBHEADING, do nothing
    if first_special_index is None or any(token.token_type in {TokenType.HEADING, TokenType.SUBHEADING} for token in tokens[:first_special_index]):
        return tokens

    # Otherwise, insert a default HEADING token at the beginning
    default_heading = Token(TokenType.HEADING, "Heading", 0)
    return [default_heading] + tokens

def tokenize(input_str: str, clean : bool =True) -> List[Token]:
    lines = input_str.split("\n")
    tokens = [tokenize_line(line, i+1) for i, line in enumerate(lines)]
    if clean:
        tokens = clean_comments(tokens)
        tokens = fix_heading(tokens)
    return tokens
