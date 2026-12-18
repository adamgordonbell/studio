"""JSON export and import for the episode formats.

Seven JSON shapes, each tagged with "format" and "version":

  episode-format.document  the parsed tree of a draft or transcript
  episode-format.tokens    the line-level token stream
  episode-format.layout    the named layouts of a layout.md
  episode-format.lines     a line-by-line classification (published transcripts,
                           transcript_with_times.md)
  episode-format.paragraphs  one flat entry per paragraph: the shape the
                           conformance fixtures hold, small enough for any
                           parser of the draft format to produce (export only)

  episode-format.turns     a published transcript's paragraphs, each with its
                           speaker (export only)
  episode-format.pieces    one entry per paragraph of a draft: what the build
                           matches of it, its kept pieces (pieces.py); the
                           second shape the conformance fixtures hold (export only)

`*_to_dict` build plain dicts; `*_from_dict` rebuild the Python objects;
`to_markdown` turns any of the first four back into Markdown. README.md documents
every field.
"""

import json
import re
from typing import Any, Dict, List, Optional

from episode_format import layout_parser, transcript_utils, util
from episode_format.classes import Document, Paragraph, Section, Sentence, SubSection
from episode_format.token import Token, tokenize

VERSION = 1
DOCUMENT = "episode-format.document"
TOKENS = "episode-format.tokens"
LAYOUT = "episode-format.layout"
LINES = "episode-format.lines"
PARAGRAPHS = "episode-format.paragraphs"
PIECES = "episode-format.pieces"
TURNS = "episode-format.turns"

_SECTION_REF_RE = re.compile(r'^## ([A-Z]+\d*)\s*(.*?)\s*(\**)?\s*$')  # as assemble.py
# as layout_parser.validate_section_references
_VALID_REF_RES = (re.compile(r'^## [A-Z]+\d*\s+\S'), re.compile(r'^## [A-Z]+\d*\s*(\**)?\s*$'))
_LAYOUT_BLOCK_RE = re.compile(r'<!-- LAYOUT:\s*([^\s]+)\s*-->(.*?)<!-- END LAYOUT -->', re.DOTALL)
_NOTE_RE = re.compile(r'\[\[(.*?)\]\]', re.DOTALL)
_TIMESTAMP_RE = re.compile(r'<!--\((\d\d:\d\d)\)-->')


# ---------------------------------------------------------------- document

def sentence_to_dict(s: Sentence) -> Dict[str, Any]:
    return {"text": s.text, "line_no": s.line_no, "sentence_no": s.sentence_no,
            "line_break": s.line_break}


def paragraph_to_dict(p: Paragraph) -> Dict[str, Any]:
    out: Dict[str, Any] = {"type": p.type, "speaker": p.speaker, "line_no": p.line_no,
                           "sentences": [sentence_to_dict(s) for s in p.sentences]}
    if p.anchor:   # only when the line has a `{@t}` take anchor
        out["anchor"] = p.anchor
    if p.struck_line:   # only for a quote written `~~> Name: text~~`
        out["struck_line"] = True
    return out


def subsection_to_dict(ss: SubSection) -> Dict[str, Any]:
    return {"type": ss.type, "paragraphs": [paragraph_to_dict(p) for p in ss.paragraphs]}


def section_to_dict(sec: Section) -> Dict[str, Any]:
    out: Dict[str, Any] = {"heading": sec.heading, "subheading": sec.subheading,
                           "subsections": [subsection_to_dict(ss) for ss in sec.subsections]}
    # only when the file repeats a heading line that would otherwise be written once
    if sec.repeats_heading:
        out["repeats_heading"] = True
    if sec.repeats_subheading:
        out["repeats_subheading"] = True
    return out


def document_to_dict(doc: Document) -> Dict[str, Any]:
    return {"format": DOCUMENT, "version": VERSION,
            "sections": [section_to_dict(sec) for sec in doc.sections]}


def document_from_dict(data: Dict[str, Any]) -> Document:
    _expect(data, DOCUMENT)
    sections: List[Section] = []
    for sec in data["sections"]:
        subsections = []
        for ss in sec["subsections"]:
            paragraphs = []
            for p in ss["paragraphs"]:
                sentences = [
                    Sentence(s["text"], s.get("line_no", p.get("line_no", 0)),
                             s.get("sentence_no", i + 1), s.get("line_break", False))
                    for i, s in enumerate(p["sentences"])
                ]
                paragraphs.append(Paragraph(type=p["type"], line_no=p.get("line_no", 0),
                                            speaker=p.get("speaker", ""), sentences=sentences,
                                            anchor=p.get("anchor"),
                                            struck_line=p.get("struck_line", False)))
            subsections.append(SubSection(type=ss["type"], paragraphs=paragraphs))
        sections.append(Section(sec.get("heading"), sec.get("subheading"), subsections,
                                repeats_heading=sec.get("repeats_heading", False),
                                repeats_subheading=sec.get("repeats_subheading", False)))
    return Document(sections)


# ------------------------------------------------------------------ tokens

def tokens_to_dict(tokens: List[Token], clean: bool) -> Dict[str, Any]:
    return {"format": TOKENS, "version": VERSION, "clean": clean,
            "tokens": [{"type": t.token_type, "value": t.value, "line_no": t.line_no}
                       for t in tokens]}


def tokens_from_dict(data: Dict[str, Any]) -> List[Token]:
    _expect(data, TOKENS)
    return [Token(t["type"], t["value"], t.get("line_no", 0)) for t in data["tokens"]]


# ------------------------------------------------------------------ layout

def layout_entries(content: str) -> List[Dict[str, Any]]:
    """The draft-generation view of one layout: arcs, section references, prose.

    Editorial notes and HTML comments are dropped first, as read_active_layout
    does. Nothing is validated; a `## ` line without a section key is reported
    as kind "invalid_section" rather than raised.
    """
    text = layout_parser.strip_editorial_notes(content)
    text = re.sub(r'<!--.*?-->', '', text, flags=re.DOTALL)
    entries: List[Dict[str, Any]] = []
    prose: List[str] = []

    def flush() -> None:
        if prose:
            entries.append({"kind": "prose", "text": " ".join(prose)})
            prose.clear()

    for line in text.split('\n'):
        stripped = line.strip()
        if line.startswith('## '):
            flush()
            m = _SECTION_REF_RE.match(line)
            if m and any(r.match(line) for r in _VALID_REF_RES):
                entries.append({"kind": "section", "key": m.group(1),
                                "title": m.group(2).strip(), "stars": len(m.group(3) or "")})
            else:
                entries.append({"kind": "invalid_section", "text": stripped})
        elif line.startswith('# '):
            flush()
            entries.append({"kind": "arc", "title": stripped[2:].strip()})
        elif not stripped:
            flush()
        else:
            prose.append(stripped)
    flush()
    return entries


def layout_to_dict(content: str) -> Dict[str, Any]:
    legacy = '<!-- LAYOUT:' not in content
    if legacy:
        blocks = [("default", content)]
    else:
        blocks = [(m.group(1), m.group(2).strip()) for m in _LAYOUT_BLOCK_RE.finditer(content)]
    return {
        "format": LAYOUT, "version": VERSION, "legacy": legacy,
        "active": blocks[0][0] if blocks else None,
        "layouts": [
            {"name": name, "content": body,
             "notes": [n.strip() for n in _NOTE_RE.findall(body)],
             "entries": layout_entries(body)}
            for name, body in blocks
        ],
    }


def layout_from_dict(data: Dict[str, Any]) -> str:
    """Markdown for a layout dict. Only name and content are read; notes and
    entries are derived views and are ignored."""
    _expect(data, LAYOUT)
    layouts = data["layouts"]
    if data.get("legacy") and len(layouts) == 1:
        return layouts[0]["content"]
    parts = []
    for layout in layouts:
        parts += [f"<!-- LAYOUT: {layout['name']} -->", layout["content"], "<!-- END LAYOUT -->"]
    return '\n\n'.join(parts) + '\n'


# ------------------------------------------------------------------- lines

def lines_to_dict(content: str) -> Dict[str, Any]:
    lines = []
    for i, raw in enumerate(content.split('\n'), start=1):
        ts = _TIMESTAMP_RE.search(raw)
        lines.append({
            "line_no": i,
            "kind": transcript_utils.classify_line_extended(raw),
            "speaker": transcript_utils.extract_speaker_name(raw),
            "timestamp": ts.group(1) if ts else None,
            "text": transcript_utils.get_text_content(raw),
            "raw": raw,
        })
    return {"format": LINES, "version": VERSION, "lines": lines}


def lines_from_dict(data: Dict[str, Any]) -> str:
    """Markdown for a lines dict: the raw lines, joined. Exact round trip."""
    _expect(data, LINES)
    return '\n'.join(line["raw"] for line in data["lines"])


# ------------------------------------------------------------------- turns

def turns_to_dict(content: str) -> Dict[str, Any]:
    """A published transcript as its paragraphs, each with who says it
    (transcript_utils.read_published)."""
    return {"format": TURNS, "version": VERSION, "turns": [
        {"line_no": t.line_no, "kind": t.kind, "speaker": t.speaker, "text": t.text}
        for t in transcript_utils.read_published(content)]}


# -------------------------------------------------------------- paragraphs

def anchor_seconds(anchor: str) -> float:
    """`754.3`, `12:34.5` or `1:02:03` as seconds."""
    seconds = 0.0
    for part in anchor.split(":"):
        seconds = seconds * 60 + float(part)
    return seconds


def strike_state(text: str) -> str:
    """`none`, `part` or `all`: how much of the text is inside `~~`."""
    if "~~" not in text:
        return "none"
    return "part" if re.search(r"\w", util.remove_strikeout(text)) else "all"


def paragraphs_to_dict(doc: Document) -> Dict[str, Any]:
    """The document as a flat list of paragraphs.

    Each entry has the arc (`#`) and section (`##`) it sits under, its type
    (`quote`, `narration` or `list`), the speaker (null when there is none),
    the text with `~~` markers removed and runs of spaces collapsed, how much
    of it was struck out, and the `{@t}` take anchor in seconds (null when
    there is none).
    """
    paragraphs: List[Dict[str, Any]] = []
    for sec in doc.sections:
        for ss in sec.subsections:
            for p in ss.paragraphs:
                text = p.text()
                paragraphs.append({
                    "heading": sec.heading,
                    "subheading": sec.subheading,
                    "type": p.type.lower(),
                    "speaker": p.speaker or None,
                    "text": " ".join(text.replace("~~", "").split()),
                    "struck": strike_state(text),
                    "anchor": anchor_seconds(p.anchor) if p.anchor else None,
                })
    return {"format": PARAGRAPHS, "version": VERSION, "paragraphs": paragraphs}


def pieces_to_dict(doc: Document) -> Dict[str, Any]:
    """The document as what the build matches: one entry per quote or
    narration paragraph, with the line it starts on, the speaker (null for
    narration), its kept pieces in order (pieces.kept_pieces; empty for a line
    struck out whole) and the `{@t}` take anchor in seconds (null when there is
    none). Headings are left out."""
    from episode_format.pieces import kept_pieces
    lines: List[Dict[str, Any]] = []
    for sec in doc.sections:
        for ss in sec.subsections:
            for p in ss.paragraphs:
                lines.append({
                    "line": p.line_no,
                    "speaker": p.speaker or None,
                    "pieces": kept_pieces(p),
                    "anchor": anchor_seconds(p.anchor) if p.anchor else None,
                })
    return {"format": PIECES, "version": VERSION, "lines": lines}


# ----------------------------------------------------------------- generic

def to_dict(content: str, kind: str = "document") -> Dict[str, Any]:
    """Parse Markdown text into the JSON shape named by kind."""
    if kind == "document":
        from episode_format.paragraph_parser import document_from_str
        return document_to_dict(document_from_str(content))
    if kind == "tokens":
        return tokens_to_dict(tokenize(content, clean=True), clean=True)
    if kind == "raw-tokens":
        return tokens_to_dict(tokenize(content, clean=False), clean=False)
    if kind == "layout":
        return layout_to_dict(content)
    if kind == "lines":
        return lines_to_dict(content)
    if kind == "turns":
        return turns_to_dict(content)
    if kind == "paragraphs":
        from episode_format.paragraph_parser import document_from_str
        return paragraphs_to_dict(document_from_str(content))
    if kind == "pieces":
        from episode_format.paragraph_parser import document_from_str
        return pieces_to_dict(document_from_str(content))
    raise ValueError(f"unknown kind {kind!r} (document, tokens, raw-tokens, layout, lines, turns, paragraphs, pieces)")


def to_markdown(data: Dict[str, Any], style: str = "raw") -> str:
    """Markdown for any of the four JSON shapes that convert back.

    style applies to documents only: "raw" (Document.raw_string), "line-no"
    (line_no_string) or "sentence-no" (sentence_no_string).
    """
    fmt = data.get("format")
    if fmt == DOCUMENT:
        doc = document_from_dict(data)
        if style == "raw":
            return doc.raw_string()
        if style == "line-no":
            return doc.line_no_string()
        if style == "sentence-no":
            return doc.sentence_no_string()
        raise ValueError(f"unknown style {style!r} (raw, line-no, sentence-no)")
    if fmt == TOKENS:
        return '\n'.join(t.raw_string() for t in tokens_from_dict(data))
    if fmt == LAYOUT:
        return layout_from_dict(data)
    if fmt == LINES:
        return lines_from_dict(data)
    raise ValueError(f"unknown format {fmt!r}")


def dumps(data: Dict[str, Any]) -> str:
    return json.dumps(data, indent=2, ensure_ascii=False) + "\n"


def _expect(data: Dict[str, Any], fmt: str) -> None:
    if data.get("format") != fmt:
        raise ValueError(f"expected format {fmt!r}, got {data.get('format')!r}")
    version: Optional[int] = data.get("version")
    if version != VERSION:
        raise ValueError(f"unsupported {fmt} version {version!r} (this package reads {VERSION})")
