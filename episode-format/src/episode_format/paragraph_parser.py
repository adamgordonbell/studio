import logging
import re
from typing import Any, Dict, List, Optional, Tuple

from lark import Lark, Transformer, UnexpectedEOF
from lark import Token as LToken

from episode_format import token
from episode_format.classes import Document, Paragraph, Section, Sentence, SubSection
from episode_format.token import Token, TokenType

lark_grammar = r"""
    %import common.NUMBER
    %ignore " "
    %import common.NEWLINE

    # A document is a flat run of headings, subheadings and paragraphs. The
    # transformer groups them into sections, so a heading with nothing under
    # it (before another heading, or at the end of the file) is an empty
    # section rather than a parse error.
    document: (heading_line | subheading_line | paragraph)+
    start: paragraph+

    # A run of list lines is one paragraph. The run is found by the line ends
    # (LIST_FOLLOWS / NO_LIST_FOLLOWS), so there is only one way to read it.
    paragraph: (quote_line | quote_line_bare | struck_quote_line | struck_quote_line_bare | narration_line | list_line_more* list_line | narration_line2)

    # "# Arc", "## MesoSphere (H)" (draft), "## B Interview Setup **" (transcript).
    # The text is not split into words: nothing below the heading level needs it.
    heading_line: "HEADING:" HEADING_TEXT? "(" line_no ")" NEWLINE
    subheading_line: "SUBHEADING:" HEADING_TEXT? "(" line_no ")" NEWLINE
    # "> Sam: text", and the website/narrated form "> **Sam:** text" (the label
    # bolded, colon inside the bold). Priority 2 so a labelled quote never reads
    # as an unlabelled one whose first "sentence" is "Sam:".
    quote_line.2: "QUOTE:" label sentences ANCHOR? "(" line_no ")" NEWLINE
    # "> text" with no label parses as a quote with no speaker, so that a file
    # with one still loads and is written back as it was. It is not part of
    # the tape format: Document.unlabelled_quotes() reports it for a lint.
    quote_line_bare: "QUOTE:" sentences ANCHOR? "(" line_no ")" NEWLINE
    # "~~> Sam: text~~": a quote line struck out whole, the "~~" before the
    # ">". Still a quote, by Sam; the paragraph records how it was written.
    struck_quote_line.2: "STRUCKQUOTE:" label sentences ANCHOR? "(" line_no ")" NEWLINE
    struck_quote_line_bare: "STRUCKQUOTE:" sentences ANCHOR? "(" line_no ")" NEWLINE
    ?label: speaker _LABEL_COLON | "**" speaker _LABEL_COLON "**"
    narration_line: "NARRATION:" sentences ANCHOR? "(" line_no ")" NEWLINE
    list_line_more: "LIST:" sentences ANCHOR? "(" line_no ")" LIST_FOLLOWS -> list_line
    list_line: "LIST:" sentences ANCHOR? "(" line_no ")" NO_LIST_FOLLOWS
    LIST_FOLLOWS: /\n(?=LIST:)/
    NO_LIST_FOLLOWS: /\n(?!LIST:)/

    ## Match a paragraph we can't match
    narration_line2: "NARRATION:" /..*/ NEWLINE

    speaker: SPEAKER
    line_no: LINE_NO

    # A speaker's name. One to three words, each starting with a capital or a
    # digit: "Sam", "Jean-Luc", "Mary Jo", "Agent 47"; "and" may stand between
    # two of them ("Sam and Lee", two people on one track). Or one word in any
    # case: "sam", "user42". A hyphen joins two parts of a word. So
    # "> so he said:" is not a label, and neither is a name of four words.
    SPEAKER: /[A-Z0-9][A-Za-z0-9]*(-[A-Za-z0-9]+)*( +(and +)?[A-Z0-9][A-Za-z0-9]*(-[A-Za-z0-9]+)*){1,2}|[A-Za-z0-9]+(-[A-Za-z0-9]+)*/
    # The colon that ends a label. Not the one in "https://".
    _LABEL_COLON: /:(?!\/\/)/
    LINE_NO: /[0-9]+/
    # A take anchor, "{@754.3}" or "{@12:34.5}": the source time a draft line
    # is pinned to. Only at the very end of a line, after the last sentence.
    ANCHOR: /\{@(\d+:)?(\d+:)?\d+(\.\d+)?\}/

    # Everything on a heading line up to the " (line_no)" the tokenizer appends.
    # Any character is allowed, parentheses included; the lookahead is what
    # finds the end, so "The plan (parked; AE says it)" and "Year (2024)"
    # are both read whole.
    HEADING_TEXT: /[^\s][^\n]*?(?=[ \t]*\(\d+\)\n)/


    # This is mainly what we care about at this level, splitting into sentences
    # Words and such could be reformulated and wouldn't matter if can find EOS
    sentences: sentence+
    sentence: formatting? content SENTENCE_END_PUNCTUATION CLOSING? ENDING
    content: (non_terminating_sequence | URL | EMAIL_ADDRESS | XML_TOKEN | ELLIPSIS )+

    URL: /https?:\/\/[^\s]+/
    EMAIL_ADDRESS: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/
    XML_TOKEN: "<" /[^<>]+/ ">"
    ELLIPSIS: /\.{3}/

    # Here is the magic. We only care about sentence splitting.
    # We could do a split on every possible sentence ending but do this instead.
    # Non_terminating sequence won't match a period without a space
    # Sentence_end will and also allows for ending formatting
    # Formatting needs to match the same as the lookahead of SENTENCE_END_PUNCTUATION
    non_terminating_sequence: ( /[^.?!\s]+/ | LOOKAHEAD_NON_END | WORD_BEFORE_FINAL_COLON )
    # The word sequence above swallows a colon ("generous:"), and the dynamic
    # lexer only offers its longest match, so a line ENDING in ":" (a quote that
    # carries on in the next paragraph) had no sentence end and failed to parse.
    # This offers the same word without the colon, only when that colon is the
    # last thing on the line (before a take anchor, if there is one, and the
    # " (line_no)" the tokenizer appends).
    WORD_BEFORE_FINAL_COLON: /[^.?!\s:]+(?=:(?:~~|["'`]+|\*\*|__)*[ \t]*(?:\{@[\d:.]+\}[ \t]*)?\(\d+\)\n)/
    LOOKAHEAD_NON_END: /\.(?![\s"'”’)\]])/
    # A sentence ends at the first of [.?!:] that has only closing characters
    # between it and the next space. CLOSING then takes those characters: more
    # end punctuation ("?!", "!?"), closing brackets and quotes ("?)", ".'\""),
    # and closing formatting. Both use the same set, so whatever the lookahead
    # accepts, CLOSING consumes.
    SENTENCE_END_PUNCTUATION: /[.?!:](?=(~~|[.?!"'`”’)\]]|\*\*|__)*(\s|$))/
    CLOSING: /(~~|[.?!"'`”’)\]]|\*\*|__)+(?=\s|$)/
    formatting: /~~|["'`]+|__|\*\*/
    ENDING: /[\s|$]/
"""

# Speaker labels with broken bold. A well-formed label never gets here (the
# quote_line rule takes it), so these only ever catch typos.
_NAME = r"[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*"
MALFORMED_LABEL_RE = re.compile(rf"^(?:\*\*{_NAME}:(?!\*\*)|{_NAME}:\*\*)")  # bare quote opening "**Sam:" / "Sam:**"
STRAY_BOLD_CLOSE_RE = re.compile(r"^\*\*(?:\s|$)")  # "Sam:** text" leaves "** text"

document_parser = Lark(lark_grammar, start="document",parser='earley')
parargraph_parser = Lark(lark_grammar, parser='earley')

class LarkInput:
    """What the grammar is given for a list of tokens, and what it takes to get
    from the parse back to the text as written.

    `text` has one line per token: `TYPE: value (line_no)`. A line of sentences
    is given a sentence ending if it has none (token.split_ending); `endings`
    maps the offset where such a line's sentences end to (written, parsed), so
    the last sentence can be given back the ending it was written with.
    """
    def __init__(self, tokens : List[Token]):
        self.tokens = tokens
        self.endings : Dict[int, Tuple[str, str]] = {}
        parts : List[str] = []
        offset = 0
        for tok in tokens:
            prefix = f"{tok.token_type}: "
            if tok.token_type in token.TEXT_LINES:
                body, anchor = token.split_anchor(tok.value)
                stem, written, parsed = token.split_ending(body)
                value = f"{stem}{parsed}{anchor}"
                if written != parsed:
                    self.endings[offset + len(prefix) + len(stem) + len(parsed)] = (written, parsed)
            else:
                value = tok.value
            line = f"{prefix}{value} ({tok.line_no})\n"
            parts.append(line)
            offset += len(line)
        self.text = ''.join(parts)

    def token_at(self, pos : int) -> Token:
        """The token whose line holds offset pos."""
        return self.tokens[self.text.count("\n", 0, pos)]


class MyTransformer(Transformer):
    def __init__(self, source : LarkInput):
        self.source = source
        self.original_text = source.text


    def document(self, items : List[Any]) -> List[Section]:
        """Group the flat run of headings and paragraphs into sections.

        A `#` heading always opens a section. A `##` subheading joins the
        section its `#` heading has just opened, and otherwise opens one that
        inherits the last `#` heading. A section that reaches the next heading
        with no paragraphs stays, with no subsections. The same heading
        repeated on consecutive lines is read once.
        """
        sections : List[Section] = []
        heading : Optional[str] = None
        paragraphs : List[Paragraph] = []
        last : Optional[Tuple[str, str]] = None   # the item before, if it was a heading
        opened_by_heading = False                 # current section has `#` and no `##` yet

        def close() -> None:
            if paragraphs:
                sections[-1].subsections = self._subsections(paragraphs)
                paragraphs.clear()

        for item in items:
            if isinstance(item, Paragraph):
                if not sections:
                    # text before the first heading: a section with no heading
                    sections.append(Section(None, None, []))
                paragraphs.append(item)
                last = None
                opened_by_heading = False
                continue
            if not isinstance(item, tuple):
                raise RuntimeError("Heading or Paragraph expected")
            if item == last:
                continue
            level, title = item
            if level == TokenType.HEADING:
                close()
                sections.append(Section(title, None, [], repeats_heading=title == heading))
                heading = title
                opened_by_heading = True
            elif opened_by_heading:
                sections[-1].subheading = title
                opened_by_heading = False
            else:
                close()
                repeats = bool(sections) and sections[-1].subheading == title
                sections.append(Section(heading, title, [], repeats_subheading=repeats))
            last = item
        close()
        return sections

    def _subsections(self, paragraphs : List[Paragraph]) -> List[SubSection]:
        """Runs of paragraphs of one type (quote, narration, list)."""
        subsections : List[SubSection] = []
        for paragraph in paragraphs:
            if subsections and subsections[-1].type == paragraph.type:
                subsections[-1].paragraphs.append(paragraph)
            else:
                subsections.append(SubSection(type=paragraph.type, paragraphs=[paragraph]))
        return subsections

    def start(self, items : List[Any]) -> List[Paragraph]:
        for i in items:
            if not isinstance(i, Paragraph):
                raise RuntimeError("Paragraph expected")
        return items

    def paragraph(self, items : List[Any]) -> Paragraph:
        # Initialize variables to construct the Paragraph
        sentences : List[Sentence] = []
        speaker_name = ""
        line_no = 0
        sentence_no = 0
        type = TokenType.NARRATION_LINE
        anchor : Optional[str] = None

        if len(items) == 1:
            # only one of quote or narration, or list then a newline, so we take first
            for item in items[:1]:
                if item:  # Checking if the item is not empty
                    # item is a tuple of (type, speaker, sentences, line_no, anchor)
                    type, speaker, item_sentences, item_line_no, anchor = item
                    # Update speaker_name if it's a quote line
                    if speaker:
                        speaker_name = speaker
                    line_no = item_line_no
                    for s in item_sentences:
                        sentence_no += 1
                        sentences.append(Sentence(s,line_no,sentence_no))
        # List of list items
        else:
            for list_count, list_line in enumerate(items):
                type, speaker, list_sentences, list_line_no, item_anchor = list_line
                line_no = list_line_no
                # A list paragraph is several lines, so an item's anchor stays
                # in the text of its line.
                if item_anchor and list_sentences:
                    list_sentences = list_sentences[:-1] + [f"{list_sentences[-1]} {{@{item_anchor}}}"]
                # List needs line break manually inserted
                sentence_in_list_count = 0
                for s in list_sentences:
                    sentence_no += 1
                    sentence_in_list_count += 1

                    ## First sentence in non-first list gets "-"
                    ## This is hacky, because don't have item between paragraph and sentence for list items
                    if list_count > 0 and sentence_in_list_count == 1:
                        s = f"- {s}"

                    ## Last sentence in a list item gets line break
                    if sentence_in_list_count == len(list_sentences):
                        sentences.append(Sentence(s, line_no, sentence_no, line_break=True))
                    else:
                        sentences.append(Sentence(s, line_no, sentence_no))

        if anchor and len(items) == 1 and type == TokenType.LIST_LINE and sentences:
            sentences[-1].text = f"{sentences[-1].text} {{@{anchor}}}"
            anchor = None
        struck_line = type == TokenType.STRUCK_QUOTE_LINE
        if struck_line:
            # the opening "~~" was written before the ">": the text starts struck
            type = TokenType.QUOTE_LINE
            sentences[0].text = f"~~{sentences[0].text}"
        paragraph = Paragraph(type=type,speaker=speaker_name, line_no=line_no, sentences=sentences, anchor=anchor,
                              struck_line=struck_line)
        return paragraph

    def heading_line(self, items : List[Any]) -> Tuple[str, str]:
        return (TokenType.HEADING, self._heading_text(items))

    def subheading_line(self, items : List[Any]) -> Tuple[str, str]:
        return (TokenType.SUBHEADING, self._heading_text(items))

    def _heading_text(self, items : List[Any]) -> str:
        # [HEADING_TEXT?, line_no, NEWLINE]; runs of spaces collapse to one
        words = [item for item in items if isinstance(item, LToken) and item.type == "HEADING_TEXT"]
        return ' '.join(words[0].value.split()) if words else ""

    def _line_no(self, items : List[Any]) -> int:
        return next(item for item in items if isinstance(item, int))

    def _anchor(self, items : List[Any]) -> Optional[str]:
        """The time inside a trailing `{@t}`, as written, or None."""
        for item in items:
            if isinstance(item, LToken) and item.type == "ANCHOR":
                return str(item.value)[2:-1]
        return None

    def narration_line(self, items : List[Any]) -> Tuple[str, str,List[str], int, Optional[str]]:
        speaker = ""
        sentences = items[0]  # Processed by the `sentences` method

        return (TokenType.NARRATION_LINE, speaker, sentences, self._line_no(items), self._anchor(items))

    # Handle lines that don't have sentence structure we can understand
    def narration_line2(self, items : List[Any]) -> Tuple[str, str,List[str], int, Optional[str]]:
        speaker = ""
        # The whole line is one sentence. Take the " (line_no)" marker the
        # tokenizer appended off the end, however many digits it has.
        # It is the line as written: no sentence ending is added to it.
        tok = self.source.token_at(items[0].start_pos)
        return (TokenType.NARRATION_LINE, speaker, [tok.value.strip()], tok.line_no, None)

    def quote_line(self, items: List[Any]) -> Tuple[str, str,List[str], int, Optional[str]]:
        # ie. ['Sam', ['This , is the first sentence.', 'This is the second.'], 13433]
        speaker = items[0]
        sentences = items[1]
        line_no = self._line_no(items[2:])
        if sentences and STRAY_BOLD_CLOSE_RE.match(sentences[0]):
            raise ValueError(f"line {line_no}: malformed speaker label '{speaker}:**' "
                             f"(want '**{speaker}:**' or '{speaker}:')")

        return (TokenType.QUOTE_LINE, speaker, sentences, line_no, self._anchor(items))

    def quote_line_bare(self, items: List[Any]) -> Tuple[str, str, List[str], int, Optional[str]]:
        sentences = items[0]
        line_no = self._line_no(items[1:])
        # A label with broken bold ("**Sam: text") falls through to here, its
        # label read as the start of a sentence. That is a typo, not a
        # read-aloud passage: refuse it so the parse check catches it.
        if sentences and MALFORMED_LABEL_RE.match(sentences[0]):
            raise ValueError(f"line {line_no}: malformed speaker label {sentences[0]!r} "
                             f"(want '**Name:**' or 'Name:')")
        return (TokenType.QUOTE_LINE, "", sentences, line_no, self._anchor(items))

    def struck_quote_line(self, items: List[Any]) -> Tuple[str, str, List[str], int, Optional[str]]:
        _, speaker, sentences, line_no, anchor = self.quote_line(items)
        return (TokenType.STRUCK_QUOTE_LINE, speaker, sentences, line_no, anchor)

    def struck_quote_line_bare(self, items: List[Any]) -> Tuple[str, str, List[str], int, Optional[str]]:
        _, speaker, sentences, line_no, anchor = self.quote_line_bare(items)
        return (TokenType.STRUCK_QUOTE_LINE, speaker, sentences, line_no, anchor)

    def list_line(self, items : List[Any]) -> Tuple[str, str,List[str], int, Optional[str]]:
        speaker = ""
        sentences = items[0]  # Processed by the `sentences` method

        return (TokenType.LIST_LINE, speaker, sentences, self._line_no(items[1:]), self._anchor(items))

    def sentences(self, items: List[Any]) -> List[str]:
        return items

    def _get_first_token(self, tree : Any) -> LToken:
        if isinstance(tree, LToken):
            return tree
        first_child = tree.children[0]
        if isinstance(first_child, LToken):
            return first_child
        return self._get_first_token(first_child)

    def _get_last_token(self, tree: Any) -> LToken:
        if isinstance(tree, LToken):
            return tree
        last_child = tree.children[-1]
        if isinstance(last_child, LToken):
            return last_child
        return self._get_last_token(last_child)

    def sentence(self, items: List[Any]) -> str:
        # breakpoint()
        # Calculate start and end positions
        first_token = self._get_first_token(items[0])
        last_token = self._get_last_token(items[-1])
        start_pos = first_token.start_pos
        end_pos = last_token.end_pos

        # Extract the raw text
        raw_text = self.original_text[start_pos:end_pos]
        text = raw_text.strip()
        # The last sentence of a line that was given a sentence ending for the
        # parse gets back the ending it was written with.
        end = start_pos + len(raw_text) - len(raw_text.lstrip()) + len(text)
        if end in self.source.endings:
            written, parsed = self.source.endings[end]
            text = text[:len(text) - len(parsed)] + written
        return text

    def line_no(self, l1 : List[Any]) -> int:
        (l2,) = l1
        return int(l2)

    def speaker(self, s : List[Any]) -> str:
        # ie. [Token('SPEAKER', 'Sam')]
        return s[0].value

def tokens_to_string(tokens : List[Token]) -> str:
    """The text the grammar reads for these tokens."""
    return LarkInput(tokens).text


# inverse of Paragraph.raw_string
def convert_to_paragraph(type: str, line_no: int, speaker: str = '', sentences : str = '') -> Paragraph:
    full_str = ""
    if type == TokenType.QUOTE_LINE:
        full_str = f"> {speaker}: {sentences}" if speaker else f"> {sentences}"
    elif type == TokenType.LIST_LINE:
        full_str = f"- {sentences}"
    else:
        full_str = sentences
    tokens = []
    tokens.append(token.tokenize_line(full_str, line_no))
    paragraphs = convert_to_paragraph_lark(tokens)
    return paragraphs[0]

def convert_to_paragraph_lark(tokens: List[Token]) -> List[Paragraph]:
    source = LarkInput(tokens)
    tree = parargraph_parser.parse(source.text)
    r = MyTransformer(source).transform(tree)
    if not isinstance(r, list) or not all(isinstance(item, Paragraph) for item in r):
        raise RuntimeError("List of Paragraphs expected")
    return r


def convert_to_document(tokens: List[Token]) -> List[Section]:
    if len(tokens) == 0:
        return []
    source = LarkInput(tokens)
    text = source.text
    try:
        tree = document_parser.parse(text)
        r = MyTransformer(source).transform(tree)
        return r
    except UnexpectedEOF as e:
        logging.error("UnexpectedEOF error occurred while parsing the document.")
        logging.error(f"Error details: {str(e)}")
        logging.error(f"Input text causing the error:\n{text}")
        raise ValueError(f"Unexpected end-of-input. The document might be incomplete or improperly formatted. Error: {str(e)}")

def document_from_file(file : str) -> Document:
    with open(file, 'r') as infile:
        document: str = infile.read()
        tokens = token.tokenize(document)
        sections = convert_to_document(tokens)
        return Document(sections)

def document_from_str(doc : str) -> Document:
    tokens = token.tokenize(doc)
    sections = convert_to_document(tokens)
    return Document(sections)

_STRUCK_HEADING = re.compile(r"^\s*~~\s*#{1,6}(?:\s|~~|$)")
_COMMENT = re.compile(r"<!--.*?-->", re.DOTALL)

def struck_headings(doc : str) -> List[Tuple[int, str]]:
    """(line number, line) of every struck heading: a line that opens with `~~`
    and then a heading marker, `~~# Title~~`. The tape format has none (the
    grammar reads the line as struck narration), so in a draft or tape
    transcript it is a mistake: what is left of marking a section as done.
    Lines inside an HTML comment are not counted."""
    visible = _COMMENT.sub(lambda m: re.sub(r"[^\n]", " ", m.group(0)), doc)
    return [(n, line.strip()) for n, line in enumerate(visible.split("\n"), 1)
            if _STRUCK_HEADING.match(line)]

# Lines that look like a heading or a tape line and are neither, in the tape
# format. Each is read as the line kinds above have it, and reported.
_HEADING_NO_SPACE = re.compile(r"^\s*#{1,6}[^#\s]")   # `#Title`: not a heading in CommonMark
_HEADING_TOO_DEEP = re.compile(r"^\s*#{7,}")           # `####### x`: six `#` at most
_INDENTED_TAPE = re.compile(r"^[ \t]+(?:~~\s*)?>")     # `  > Sam: x`: tape starts at the margin
# `- item` (indented or not), and `* item`, `+ item`, `1. item` at the margin:
# the tape format has no lists
_LIST_LINE = re.compile(r"^(?:[ \t]*- |[*+] |\d+\. )")

def _empty_label_lines(doc : str) -> List[int]:
    """The lines that are a speaker label and no words: `> Sam:`,
    `> **Sam:**`, or a label with nothing after it but punctuation (`> Sam: ...`,
    `> Sam: .`, `> Sam: --`) and a take anchor (`> Sam: {@12}`), comments out.
    A word is a letter or digit, as the word comparison counts one
    (`word_key`). The grammar reads some of these as a quote with no speaker;
    each is reported as an empty label."""
    name = document_parser.get_terminal("SPEAKER").pattern.value
    label_only = re.compile(rf"^(?:\*\*(?:{name})[ \t]*:\*\*|(?:{name})[ \t]*:)"
                            rf"(?:[^A-Za-z0-9{{]|\{{(?!@))*(?:\{{@\s*{token.ANCHOR_TIME}\s*\}}\s*)?$")
    return [t.line_no for t in token.tokenize(doc, clean=False)
            if t.token_type == TokenType.QUOTE_LINE
            and label_only.match(token.strip_comments(t.value).strip())]

def _strikes_across_lines(visible : str) -> List[int]:
    """The line of every `~~` that opens a strike closed on a later line. The
    markers pair in order, as Markdown pairs them; a last `~~` with no partner
    is not counted here."""
    marks = [visible.count("\n", 0, m.start()) + 1 for m in re.finditer("~~", visible)]
    return [opening for opening, closing in zip(marks[0::2], marks[1::2]) if opening != closing]

def _strike_unpaired(visible : str) -> List[int]:
    """The line of the last `~~` when the markers do not pair up."""
    marks = [visible.count("\n", 0, m.start()) + 1 for m in re.finditer("~~", visible)]
    return [marks[-1]] if len(marks) % 2 else []

def _comments_joining_lines(doc : str, visible : str) -> List[int]:
    """The opening line of every comment that starts after text on one line
    and ends before text on a later one: `Kept <!-- x\n--> more`. Taking the
    comment out leaves either two lines (the grammar) or one (the Descript
    build); the format does not say which, so it is a mistake."""
    out = []
    for m in _COMMENT.finditer(doc):
        if "\n" not in m.group(0):
            continue
        before = visible[visible.rfind("\n", 0, m.start()) + 1:m.start()]
        end = visible.find("\n", m.end())
        after = visible[m.end():end if end >= 0 else len(visible)]
        if before.strip() and after.strip():
            out.append(doc.count("\n", 0, m.start()) + 1)
    return out

def lint_errors(doc : str) -> List[Tuple[int, str]]:
    """(line number, rule) of every mistake in a draft or tape transcript, in
    line order. The rules, named as the Descript build's draft check
    (descript/lib/build/validate-draft.ts) names them:

    - `unlabelled-quote`: a `> text` paragraph with no `Name:` label;
    - `struck-heading`: `~~# Title~~`;
    - `heading-no-space`: `#Title`, a `#` with no space after it;
    - `heading-too-deep`: seven or more `#`;
    - `indented-tape`: a `>` line that does not start at the margin;
    - `list-line`: `- item`, and `* item`, `+ item`, `1. item` at the margin;
    - `empty-label`: `> Sam:` with no words after the label (only `...` or
      only a take anchor counts as none);
    - `strike-across-lines`: a `~~` strike that opens on one line and closes
      on another;
    - `strike-unpaired`: a last `~~` with no partner;
    - `comment-joins-lines`: a comment that opens after text on one line and
      closes before text on a later one.

    Lines inside an HTML comment are not counted. The fixtures in
    `conformance/lint/` hold both parsers to these."""
    empty = _empty_label_lines(doc)
    found = [(p.line_no, "unlabelled-quote") for p in document_from_str(doc).unlabelled_quotes()
             if p.line_no not in empty]
    found += [(n, "empty-label") for n in empty]
    found += [(n, "struck-heading") for n, _ in struck_headings(doc)]
    visible = _COMMENT.sub(lambda m: re.sub(r"[^\n]", " ", m.group(0)), doc)
    found += [(n, "strike-across-lines") for n in _strikes_across_lines(visible)]
    found += [(n, "strike-unpaired") for n in _strike_unpaired(visible)]
    found += [(n, "comment-joins-lines") for n in _comments_joining_lines(doc, visible)]
    for n, line in enumerate(visible.split("\n"), 1):
        if _HEADING_NO_SPACE.match(line):
            found.append((n, "heading-no-space"))
        elif _HEADING_TOO_DEEP.match(line):
            found.append((n, "heading-too-deep"))
        if _INDENTED_TAPE.match(line):
            found.append((n, "indented-tape"))
        if _LIST_LINE.match(line):
            found.append((n, "list-line"))
    return sorted(found)

def lint_warnings(doc : str) -> List[Tuple[int, str]]:
    """(line number, rule) of what is probably a slip but not a mistake:

    - `whole-line-struck`: a tape or narration line struck out whole
      (`~~> Sam: text~~`, `~~Narration.~~`, `> Sam: ~~text~~`). The build
      makes nothing of it, which is right for a trim but is almost always a
      line struck while narrating, to track progress: `draft unstrike` takes
      the marks out. A struck heading is an error, not this.

    Named as the Descript build's draft check names them; the fixtures in
    `conformance/lint/` hold both parsers to these too."""
    from episode_format.pieces import kept_pieces
    headings = {n for n, _ in struck_headings(doc)}
    return [(p.line_no, "whole-line-struck")
            for sec in document_from_str(doc).sections for ss in sec.subsections for p in ss.paragraphs
            if p.type in (TokenType.QUOTE_LINE, TokenType.NARRATION_LINE)
            and "~~" in p.text() and not kept_pieces(p) and p.line_no not in headings]

def to_section(heading: Optional[str], subheading: Optional[str], body : str) -> Section:
    if not body.strip():
        raise Exception("Empty String Cannot Be Section")
    s = to_sections(body.strip())
    if len(s) == 1:
        return Section(heading, subheading, s[0].subsections)
    else:
        raise Exception("Only one section expected")

def to_sections(body : str) -> List[Section]:
    tokens = token.tokenize(body)
    return convert_to_document(tokens)

def to_subsection(body : str) -> SubSection:
    s = to_sections(body)
    if len(s) == 1 and len(s[0].subsections) == 1:
        return s[0].subsections[0]
    else:
        result = ""
        for i, ses in enumerate(s):
            result += f"Section {i}:{ses}"
        raise Exception(f"Only one subsection expected\n\nMultiple Sections in {body}\n\n{result}")
