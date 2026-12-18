import re
from typing import Any, List, Tuple


class TokenType:
    HEADING = "HEADING"
    SUBHEADING = "SUBHEADING"
    QUOTE_LINE = "QUOTE"
    NARRATION_LINE = "NARRATION"
    LINEBREAK_LINE = "LINEBREAK"
    LIST_LINE = "LIST"
    HTMLCOMMENT_LINE = "HTMLCOMMENT"
    # `~~> Sam: text~~`: a quote line struck out whole, the `~~` before the `>`.
    # The value is what follows the `>`; the paragraph it parses to is a quote.
    STRUCK_QUOTE_LINE = "STRUCKQUOTE"

# Token types whose value is a line of sentences.
TEXT_LINES = (TokenType.QUOTE_LINE, TokenType.STRUCK_QUOTE_LINE,
              TokenType.NARRATION_LINE, TokenType.LIST_LINE)

SENTENCE_ENDED_RE = re.compile(r"""[.?!:]["'`”’)\]]*(?:~~)?$""")

# A take anchor: `{@754.3}`, `{@12:34.5}` or `{@1:02:03}` at the very end of a
# line pins the line to a source time. The Descript build reads it only there,
# so nothing may be written after it.
ANCHOR_TIME = r"(?:\d+:)?(?:\d+:)?\d+(?:\.\d+)?"
TRAILING_ANCHOR_RE = re.compile(rf"\s*\{{@\s*({ANCHOR_TIME})\s*\}}$")


def split_ending(string: str) -> Tuple[str, str, str]:
    """(stem, written, parsed) for a line of text with no take anchor.

    The grammar splits a line into sentences, so every line it reads has to
    end one. A line that trails off (`...`, `,`, `;`, `-`, or nothing at all)
    is given a period for the parse only: `stem + parsed` is what the grammar
    reads and `stem + written` is the line as it was written, which is what
    the parsed paragraph holds and what is written back.
    """
    string = string.strip()
    if not string:
        return "", "", ""

    mid_sentence_punctuation = (",", ";", "-", "–")
    mid_sentence_strike_out = (",~~", ";~~", "-~~", "–~~")
    ellipsis = "..."

    if string.endswith(ellipsis):
        stem, written = string[:-len(ellipsis)], ellipsis
    elif string.endswith(mid_sentence_punctuation):
        stem, written = string[:-1], string[-1]
    elif string.endswith(mid_sentence_strike_out):
        return string[:-3], string[-3:], ".~~"
    else:
        stem, written = string, ""

    # A period unless what is left already ends a sentence: end punctuation,
    # then any closing quotes or brackets, then an optional strikeout close.
    # So `Really?!`, `(so it goes.)` and `are good.'"` are left as they are.
    parsed = "" if SENTENCE_ENDED_RE.search(stem) else "."
    return stem, written, parsed


def split_anchor(string: str) -> Tuple[str, str]:
    """(text, anchor): a trailing take anchor, normalised to ` {@t}`, apart
    from the text before it. The anchor is "" when the line has none."""
    string = string.strip()
    anchor = TRAILING_ANCHOR_RE.search(string)
    if anchor and anchor.start() > 0:
        return string[:anchor.start()], f" {{@{anchor.group(1)}}}"
    return string, ""


def add_period(string: str) -> str:
    """The line as the grammar reads it: ended like a sentence (see
    split_ending), with a trailing take anchor left last. Internal to parsing;
    nothing written back goes through here."""
    text, anchor = split_anchor(string)
    stem, _, parsed = split_ending(text)
    return f"{stem}{parsed}{anchor}"

class Token:
    def __init__(self, token_type: str, value: str, line_no: int, raw : bool = False):
        self.token_type = token_type
        self.value = value
        self.line_no = line_no
        # `raw` is accepted for callers that still pass it. A token's value is
        # always the text as written: the sentence ending the grammar needs is
        # added by parse_value(), for the parse only.
        if self.token_type == TokenType.LINEBREAK_LINE:
            self.value = ""

    def parse_value(self) -> str:
        """The value as the grammar reads it."""
        if self.token_type in TEXT_LINES:
            return add_period(self.value)
        return self.value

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
        elif self.token_type == TokenType.STRUCK_QUOTE_LINE:
            return f"~~> {self.value}"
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
        elif self.token_type == TokenType.STRUCK_QUOTE_LINE:
            return f"~~> {self.value} ({self.line_no})"
        elif self.token_type == TokenType.LIST_LINE:
            return f"- {self.value} ({self.line_no})"
        elif self.token_type == TokenType.NARRATION_LINE:
            return f"{self.value} ({self.line_no})"
        else:
            return self.value

STRUCK_QUOTE_RE = re.compile(r"~~\s*>[> ]*")
HEADING_RE = re.compile(r"#{1,6}(?:\s|$)")
COMMENT_RE = re.compile(r"<!--.*?-->", re.DOTALL)


def tokenize_line(line: str, line_no: int) -> Token:
    line = line.strip()
    if line:
        # Only the marker at the start of the line is taken off. The text keeps
        # whatever it ends with: `## Learning C#`, `> a -> b >`, `- well--`.
        # An ATX heading, as CommonMark has it: one to six `#`, then a space or
        # the end of the line. `#word` and `####### x` are not headings; they
        # read as narration, and `episode-format lint` reports both.
        if HEADING_RE.match(line) and line.startswith("##"):
            return Token(TokenType.SUBHEADING, line.lstrip("#").strip(), line_no)
        elif HEADING_RE.match(line):
            return Token(TokenType.HEADING, line.lstrip("#").strip(), line_no)
        elif line.startswith("<!--"):
            return Token(TokenType.HTMLCOMMENT_LINE, line, line_no)
        elif line.startswith(">") and not line.strip("> "):
            # A bare ">" joins the paragraphs of one multi-paragraph blockquote;
            # in Markdown it is a paragraph break, so it tokenizes as one.
            return Token(TokenType.LINEBREAK_LINE, "", line_no)
        elif line.startswith(">"):
            return Token(TokenType.QUOTE_LINE, line.lstrip("> "), line_no)
        elif (struck := STRUCK_QUOTE_RE.match(line)) and line[struck.end():]:
            return Token(TokenType.STRUCK_QUOTE_LINE, line[struck.end():], line_no)
        elif line.startswith("- "):
            return Token(TokenType.LIST_LINE, line[2:].strip(), line_no)
        else:
            return Token(TokenType.NARRATION_LINE, line, line_no)
    else:
        return Token(TokenType.LINEBREAK_LINE, line, line_no)


def strip_comments(text: str) -> str:
    """The text with every HTML comment removed: a whole line, part of a line,
    or several lines. The line breaks inside a comment stay, so every line
    keeps its number; a line that had a comment cut out of its middle has the
    doubled space closed up."""
    if "<!--" not in text:
        return text
    marked = COMMENT_RE.sub(lambda m: "\x00" + "\n" * m.group(0).count("\n"), text)
    lines = []
    for line in marked.split("\n"):
        if "\x00" in line:
            line = " ".join(line.replace("\x00", " ").split())
        lines.append(line)
    return "\n".join(lines)


def join_wrapped(tokens: List[Token]) -> List[Token]:
    """Narration lines with no blank line between them are one paragraph, as
    in Markdown. The joined token has the first line's number."""
    joined: List[Token] = []
    for token in tokens:
        last = joined[-1] if joined else None
        if (last is not None and token.token_type == TokenType.NARRATION_LINE
                and last.token_type == TokenType.NARRATION_LINE):
            joined[-1] = Token(TokenType.NARRATION_LINE, f"{last.value} {token.value}", last.line_no)
        else:
            joined.append(token)
    return joined


def clean_comments(tokens : List[Token]) -> List[Token]:
    tokens = [
        token for token in tokens
        if token.token_type != TokenType.HTMLCOMMENT_LINE
        and token.token_type != TokenType.LINEBREAK_LINE
    ]
    return tokens


def tokenize(input_str: str, clean : bool =True) -> List[Token]:
    """One token per line. With clean (what the parser reads): no comments, no
    blank lines, and a hard-wrapped narration paragraph as one token."""
    if clean:
        input_str = strip_comments(input_str)
    lines = input_str.split("\n")
    tokens = [tokenize_line(line, i+1) for i, line in enumerate(lines)]
    if clean:
        tokens = clean_comments(join_wrapped(tokens))
    return tokens
