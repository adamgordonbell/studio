from dataclasses import dataclass
from typing import Callable, Dict, List, Optional

from episode_format import util
from episode_format.token import TokenType
from episode_format.util import remove_strikeout, trim_indent

Config = Dict[str, List[Dict[str, str]]]

# Classes in this file:
# - EpisodeSpecificData: Holds episode-specific information like focus story and lessons.
# - Sentence: Represents a single sentence with its text and position in the document.
# - Paragraph: Groups related sentences, specifying type (quote, narration, list) and speaker.
# - SpeakerBlock: Collects consecutive paragraphs from the same speaker.
# - SubSection: Represents a group of paragraphs of the same type ( quote, narration, list) within a section.
# - Section: Represents a major division in the document, marked by heading or subheading
# - Transition: Represents the transition between two subsections, useful for analyzing narrative flow.
# - Document: The top-level container for the entire document, composed of sections.

@dataclass
class EpisodeSpecificData:
    focus_story: str = ""
    lessons: str = ""
    theme: str = ""
    research_focus: str = ""
    timeline: str = ""

    @classmethod
    def from_config(cls, config: Config) -> 'EpisodeSpecificData':
        story_config = config.get('story', [{}])[0] if 'story' in config else {}
        # Extract values from data_dict and create an instance of cls
        instance = cls(
            focus_story=story_config.get('focus_story', ''),
            lessons=story_config.get('lessons', ''),
            theme=story_config.get('theme', ''),
            research_focus=story_config.get('research_focus', ''),
            timeline=story_config.get('timeline', ''),
        )
        return instance

class Sentence:
    def __init__(self, text: str, line_no: int, sentence_no: int, line_break: bool = False, paragraph_type: str = "", paragraph_speaker: str = ""):
        self.text = text
        self.line_no = line_no
        self.sentence_no = sentence_no
        self.line_break = line_break
        self.paragraph_type = paragraph_type # New
        self.paragraph_speaker = paragraph_speaker # New

    def text_value(self) -> str:
        if self.line_break:
            return f"{self.text}\n"
        else:
            return self.text

    def detail_text(self) -> str:
        if self.line_break:
            return f"{self.text} ({self.line_no}.{self.sentence_no})\n"
        else:
            return f"{self.text} ({self.line_no}.{self.sentence_no})"

class Paragraph:
    def __init__(self, type: str, line_no: int, speaker: str = '', sentences: Optional[List[Sentence]] = None,
                 anchor: Optional[str] = None, struck_line: bool = False):
        self.type = type
        self.speaker = speaker
        self.sentences = sentences if sentences is not None else []
        self.line_no = line_no
        # The time inside a trailing `{@t}` take anchor, as written ("754.3",
        # "12:34.5"), or None. Not part of the text; written back last on the line.
        self.anchor = anchor
        # A quote written `~~> Name: text~~`, the opening `~~` before the `>`.
        # Its text starts with that `~~`, like any other struck text.
        self.struck_line = struck_line

    def anchor_suffix(self) -> str:
        return f" {{@{self.anchor}}}" if self.anchor else ""

    def quote_prefix(self) -> str:
        """`> Name: ` for a labelled quote. A quote with no speaker (a quoted
        document, unlabelled tape) is written `> text`, with no label."""
        return f"> {self.speaker}: " if self.speaker else "> "

    def _quote_string(self, body: str) -> str:
        if self.struck_line and body.startswith("~~"):
            return f"~~{self.quote_prefix()}{body[2:]}{self.anchor_suffix()}"
        return f"{self.quote_prefix()}{body}{self.anchor_suffix()}"

    def raw_string(self) -> str:
        if self.type == TokenType.QUOTE_LINE:
            return self._quote_string(' '.join(sentence.text_value() for sentence in self.sentences))
        if self.type == TokenType.LIST_LINE:
            return f"- {' '.join(sentence.text_value() for sentence in self.sentences)}"
        else:
            return ' '.join(sentence.text_value() for sentence in self.sentences) + self.anchor_suffix()

    def text(self) -> str:
        return ' '.join(sentence.text_value() for sentence in self.sentences)

    def raw_string_without_strikeouts(self) -> str:
        return util.remove_strikeout(self.raw_string())

    def text_without_strikeouts(self) -> str:
        return util.remove_strikeout(self.text())

    def word_count(self) -> int:
        return len(self.text().split())

    def line_no_string(self) -> str:
        return f"{self.raw_string()} ({self.line_no})"

    def sentence_no_string(self) -> str:
        if self.type == TokenType.QUOTE_LINE:
            return self._quote_string(' '.join(sentence.detail_text() for sentence in self.sentences))
        if self.type == TokenType.LIST_LINE:
            return f"- {self.speaker}: {' '.join(sentence.detail_text() for sentence in self.sentences)}"
        else:
            return ' '.join(sentence.detail_text() for sentence in self.sentences) + self.anchor_suffix()


class SpeakerBlock:
    def __init__(self, speaker: str, paragraphs: List[Paragraph]):
        self.speaker = speaker
        self.paragraphs = paragraphs

    def raw_string(self) -> str:
        return '\n\n'.join(paragraph.raw_string() for paragraph in self.paragraphs)

    def line_no_string(self) -> str:
        return '\n\n'.join(paragraph.line_no_string() for paragraph in self.paragraphs)

    def sentence_no_string(self) -> str:
        return '\n\n'.join(paragraph.sentence_no_string() for paragraph in self.paragraphs)

class SubSection:
    def __init__(self, type: str, paragraphs: List[Paragraph]):
        self.paragraphs = paragraphs
        self.type = type
        self._speaker_blocks: Optional[List[SpeakerBlock]] = None

    def replace_paragraph(self, index: int, new_paragraph: Paragraph) -> None:
        if 0 <= index < len(self.paragraphs):
            self.paragraphs[index] = new_paragraph
        self._speaker_blocks = None  # Reset speaker blocks when paragraphs change

    def speaker_blocks(self) -> List[SpeakerBlock]:
        if self._speaker_blocks is None:
            self._speaker_blocks = []
            current_speaker = self.paragraphs[0].speaker
            current_paragraphs : List[Paragraph] = []

            for paragraph in self.paragraphs:
                if paragraph.speaker != current_speaker:
                    if current_paragraphs:
                        self._speaker_blocks.append(SpeakerBlock(current_speaker, current_paragraphs))
                    current_speaker = paragraph.speaker
                    current_paragraphs = [paragraph]
                else:
                    current_paragraphs.append(paragraph)

            if current_paragraphs:
                self._speaker_blocks.append(SpeakerBlock(current_speaker, current_paragraphs))

        return self._speaker_blocks

    def raw_string(self) -> str:
        return '\n\n'.join(paragraph.raw_string() for paragraph in self.paragraphs)

    def line_no_string(self) -> str:
        return '\n\n'.join(paragraph.line_no_string() for paragraph in self.paragraphs)

    def sentence_no_string(self) -> str:
        return '\n\n'.join(paragraph.sentence_no_string() for paragraph in self.paragraphs)

class Section:
    def __init__(self, heading: Optional[str], subheading: Optional[str], subsections: List[SubSection],
                 repeats_heading: bool = False, repeats_subheading: bool = False):
        self.heading = heading
        self.subheading = subheading
        self.subsections = subsections
        # A section normally shows its `#` line only when the heading changes,
        # and its `##` line only when the subheading does. These say the file
        # had the line again with the same title, so it is written again.
        self.repeats_heading = repeats_heading
        self.repeats_subheading = repeats_subheading

    def replace_subsection(self, index: int, new_subsection: SubSection) -> None:
        if 0 <= index < len(self.subsections):
            self.subsections[index] = new_subsection

    # ToDo for consistency, seems like this should be raw_string
    # But it doesn't include headings, which makes a bit different
    def body(self) -> str:
        return "\n\n".join(subsection.raw_string() for subsection in self.subsections)

    def line_no_string(self) -> str:
        return '\n\n'.join(subsection.line_no_string() for subsection in self.subsections)

    def sentence_no_string(self) -> str:
        return '\n\n'.join(subsection.sentence_no_string() for subsection in self.subsections)

    def string_with_headings(self) -> str:
        section_str = ""
        if self.heading:
            section_str += f"# {self.heading}\n\n"
        if self.subheading:
            section_str += f"## {self.subheading}\n\n"
        section_str += self.body()
        return section_str

    def __repr__(self) -> str:
        lines = self.string_with_headings().splitlines()
        return "\n".join(lines[:3])

@dataclass
class BareSplice:
    """Two quote blocks separated by a heading with no narration between them."""
    prev: SubSection
    next: SubSection
    heading: str
    line_no: int

    def context(self) -> str:
        prev_sentences = [s for p in self.prev.paragraphs for s in p.sentences]
        next_sentences = [s for p in self.next.paragraphs for s in p.sentences]
        prev_para = Paragraph(self.prev.type, self.line_no, self.prev.paragraphs[-1].speaker, prev_sentences[-3:])
        next_para = Paragraph(self.next.type, self.line_no, self.next.paragraphs[0].speaker, next_sentences[:3])
        return trim_indent(f"""
        {remove_strikeout(prev_para.raw_string())}
        <>
        ## {self.heading}
        <>
        {remove_strikeout(next_para.raw_string())}
        """)

    def long_context(self) -> str:
        prev_para = Paragraph(self.prev.type, self.line_no, self.prev.paragraphs[-1].speaker,
                              [s for p in self.prev.paragraphs for s in p.sentences])
        next_para = Paragraph(self.next.type, self.line_no, self.next.paragraphs[0].speaker,
                              [s for p in self.next.paragraphs for s in p.sentences])
        return trim_indent(f"""
        {remove_strikeout(prev_para.raw_string())}
        <>
        ## {self.heading}
        <>
        {remove_strikeout(next_para.raw_string())}
        """)


@dataclass
class Transition:
    prev: SubSection
    next: SubSection
    line_no: int

    def narration(self, shorten: bool = True) -> Paragraph:
        prev_sentences = [sentence for paragraph in self.prev.paragraphs for sentence in paragraph.sentences]
        selected_sentences = prev_sentences[-3:] if shorten else prev_sentences
        return Paragraph(self.prev.type, self.line_no, self.prev.paragraphs[0].speaker, selected_sentences)

    def quote(self, shorten: bool = True) -> Paragraph:
        next_sentences = [sentence for paragraph in self.next.paragraphs for sentence in paragraph.sentences]
        selected_sentences = next_sentences[:3] if shorten else next_sentences
        return Paragraph(self.next.type, self.line_no, self.next.paragraphs[0].speaker, selected_sentences)

    def first_transition_words(self, input_string : str) -> str:
            words = input_string.split()
            return ' '.join(words[:25])

    def context(self) -> str:
        return trim_indent(f"""
        {remove_strikeout(self.narration().raw_string())}
        <>
        {self.first_transition_words(remove_strikeout(self.quote().raw_string()))}
        """)

    def long_context(self) -> str:
        return trim_indent(f"""
        {remove_strikeout(self.narration(shorten=False).raw_string())}
        <>
        {(remove_strikeout(self.quote(shorten=False).raw_string()))}
        """)


class Document:
    def __init__(self, sections: Optional[List[Section]] = None):
        self.sections = sections if sections is not None else []

    def raw_string(self) -> str:
        return self.string(lambda x: x.body())

    def line_no_string(self) -> str:
        return self.string(lambda x: x.line_no_string())

    def sentence_no_string(self) -> str:
        return self.string(lambda x: x.sentence_no_string(), show_heading_numbers=True)

    def string(self, call : Callable[[Section], str], show_heading_numbers: bool = False) -> str:
        header = "<!-- markdownlint-disable -->\n\n"
        result = header
        prev_heading, prev_subheading = None, None

        for section in self.sections:
            line_no = section.subsections[0].paragraphs[0].line_no if section.subsections else 0

            if section.heading and (section.heading != prev_heading or section.repeats_heading):
                if show_heading_numbers:
                    heading_line_no = f"{max(0, line_no - 3)}.1"
                    result += f'# {section.heading} ({heading_line_no})\n'
                else:
                    result += f'# {section.heading}\n'
                prev_heading = section.heading
                prev_subheading = None   # a `##` under a new `#` is written even if its title repeats

            # ("" is an untitled `##`: still a section break, so still written)
            if section.subheading is not None and (section.subheading != prev_subheading or section.repeats_subheading):
                if show_heading_numbers:
                    subheading_line_no = f"{max(0, line_no - 2)}.1"
                    result += f'## {section.subheading} ({subheading_line_no})\n'.replace("##  (", "## (")
                else:
                    result += f'## {section.subheading}'.rstrip() + '\n'
                prev_subheading = section.subheading

            body = call(section)
            if not body:
                # An empty section is its heading and a blank line. One whose
                # heading was not printed (it repeats the one before) is nothing.
                if not result.endswith("\n\n"):
                    result += "\n"
                continue

            # handle any headings and no headings spacing
            # (text before the first heading follows the header directly)
            if result != header:
                result += "\n"
            result += body + '\n\n'

        # remove double newlines and replace with one
        result = result.rstrip("\n") + "\n"
        return util.trim_indent(result)

    def unlabelled_quotes(self) -> List[Paragraph]:
        """Quote paragraphs with no speaker: `> text` with no `Name:` label.
        In a draft or tape transcript that is a mistake (a label lost or
        misspelt, or quoted material that belongs in narration); each
        paragraph has its line_no."""
        return [p for sec in self.sections for ss in sec.subsections for p in ss.paragraphs
                if p.type == TokenType.QUOTE_LINE and not p.speaker]

    def subsections(self) -> List[SubSection]:
        subs : List[SubSection] = []
        for section in self.sections:
            for sub in section.subsections:
                subs.append(sub)

        def should_merge(one : SubSection, two : SubSection) -> bool:
            return one.type == two.type

        def merge(one : SubSection, two : SubSection) -> SubSection:
            paragraphs = one.paragraphs + two.paragraphs
            return SubSection(one.type, paragraphs)

        ## Merge subsections just caused by headings
        merged_subs: List[SubSection] = [subs[0]]
        for sub in subs[1:]:
            if should_merge(merged_subs[-1], sub):
                merged_subs[-1] = merge(merged_subs[-1], sub)
            else:
                merged_subs.append(sub)

        return merged_subs

    def transitions(self) -> List[Transition]:
        subs = self.subsections()
        return [Transition(x,y,x.paragraphs[-1].line_no) for x,y in zip(subs,subs[1:])]

    def transitions_in(self) -> List[Transition]:
        trans = self.transitions()
        return [x for x in trans if x.prev.type == TokenType.NARRATION_LINE]

    def transitions_out(self) -> List[Transition]:
        trans = self.transitions()
        return [x for x in trans if x.prev.type == TokenType.QUOTE_LINE]

    def bare_splices(self) -> List[BareSplice]:
        """Find places where two quote blocks are separated by only a heading, no narration."""
        splices: List[BareSplice] = []
        # Empty sections (a heading with nothing under it) sit between blocks
        # without separating them, so skip them when pairing neighbours.
        filled = [s for s in self.sections if s.subsections]
        for i in range(len(filled) - 1):
            curr = filled[i]
            nxt = filled[i + 1]
            # Last subsection of current section is quote, first of next is quote
            if (curr.subsections and nxt.subsections
                    and curr.subsections[-1].type == TokenType.QUOTE_LINE
                    and nxt.subsections[0].type == TokenType.QUOTE_LINE):
                heading = nxt.subheading or nxt.heading or ""
                line_no = curr.subsections[-1].paragraphs[-1].line_no
                splices.append(BareSplice(curr.subsections[-1], nxt.subsections[0], heading, line_no))
        return splices

    def get_narrative_chunks(self, chunk_lines: int = 300) -> List[str]:
        """
        Splits the document into narrative chunks based on headings and line count.

        Args:
            chunk_lines: The minimum number of lines per chunk.

        Returns:
            A list of strings, where each string is a narrative chunk.
        """
        sentence_no_string = self.sentence_no_string()
        chunks: List[str] = []
        current_chunk: List[str] = []
        current_line_count = 0

        prev_was_heading = False
        for line in sentence_no_string.splitlines():
            if line.startswith("## "):  # Heading starts a new chunk
                if current_chunk:
                    chunks.append("\n".join(current_chunk))
                current_chunk = [line]
                current_line_count = 1  # Headings count as one line
                prev_was_heading = True
            elif current_chunk:  # Add to existing chunk
                # Preserve one blank line after heading, skip others
                if not line.strip():
                    if prev_was_heading:
                        current_chunk.append(line)
                        prev_was_heading = False
                    # Skip subsequent blank lines
                else:
                    current_chunk.append(line)
                    current_line_count += 1
                    prev_was_heading = False

        # Add the last chunk if it exists
        if current_chunk:
            chunks.append("\n".join(current_chunk))

        # Combine chunks to meet minimum line count
        combined_chunks: List[str] = []
        current_combined_chunk: List[str] = []
        current_combined_line_count = 0

        for chunk in chunks:
            chunk_line_count = len(chunk.splitlines())
            if current_combined_line_count + chunk_line_count >= chunk_lines:
                if current_combined_chunk:
                    combined_chunks.append("\n".join(current_combined_chunk))
                current_combined_chunk = [chunk]
                current_combined_line_count = chunk_line_count
            else:
                current_combined_chunk.append(chunk)
                current_combined_line_count += chunk_line_count

        if current_combined_chunk:
            combined_chunks.append("\n".join(current_combined_chunk))

        return combined_chunks
