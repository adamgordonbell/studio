"""Assemble a draft from a transcript and a layout.

Pure functions: text in, text out. A transcript is cut into
lettered sections (`## AB Title **` ... `## End`); a layout lists those letters
in story order with narration between them; the draft is the layout with each
`## KEY Title` line replaced by `## Title (KEY)` and that section's lines.
"""

import re
from pathlib import Path
from typing import Any, Dict, Union

from episode_format import util
from episode_format.layout_parser import read_active_layout

# A host line that is only a listener continuer ("> Adam: Mm-hmm.") is tape the listen
# never wants; the Descript pipeline mutes those on the source (remove-continuers), so a
# draft that still quotes them builds silent script clips. Dropped here so every regenerated
# draft loses them while layout.md stays the file being edited.
CONTINUER_LINE = re.compile(r'^>\s*Adam:\s*(?:Mm-hmm|Mm|Hmm|Uh-huh|Yeah|Yep|Right|Okay)[.?!]*\s*$', re.IGNORECASE)


def drop_continuers(lines):
    """Remove bare host-continuer quote lines and the blank line that follows each."""
    out = []
    skip_blank = False
    for line in lines:
        if CONTINUER_LINE.match(line):
            skip_blank = True
            continue
        if skip_blank and line.strip() == "":
            skip_blank = False
            continue
        skip_blank = False
        out.append(line)
    return out


def parse_transcript(transcript_content: str) -> Dict[str, Any]:
    sections: Dict[str, Any] = {}
    current_section = None

    for line in transcript_content.split('\n'):
        if line.strip() in ["## End", "### End"]:
            current_section = None
        elif line.startswith("## "):
            match = re.match(r'^## ([A-Z]+\d*)\s*(.*?)\s*(\**)?\s*$', line)
            if match:
                current_section = match.group(1)
                if current_section not in sections:
                    sections[current_section] = {
                        "title": match.group(2).strip(),
                        "content": []
                    }
                # If the section already exists, we'll just append to its content
        elif current_section is not None:
            sections[current_section]["content"].append(line)
    return sections

def combine_transcript_and_layout(transcript_sections: Dict[str, Any], layout_content: str) -> str:
    result = []
    for line in layout_content.split('\n'):
        if line.startswith("## "):
            match = re.match(r'^## ([A-Z]+\d*)\s*(.*?)\s*(\**)?\s*$', line)
            if match:
                key, title, _ = match.groups()
                title = title.strip()
                if key in transcript_sections:
                    new_line = f"## {title} ({key})" if title else f"## ({key})"
                    result.append(new_line)
                    result.extend(drop_continuers(transcript_sections[key]["content"]))
                else:
                    new_line = f"## {title} ({key} not found)" if title else "## (not found)"
                    result.append(new_line)
            else:
                result.append(line.strip())
        else:
            result.append(line)
    return '\n'.join(result)

def drop_empty_top_sections(content: str) -> str:
    """Remove a `# Heading` whose section holds nothing but blank lines (e.g. a layout's
    `# Unsure` parking lot once every entry under it is commented out). The draft parser
    treats a bare heading at end-of-file as an unexpected EOF, which breaks every judge
    downstream, so a heading-only section never reaches draft.md."""
    lines = content.split('\n')
    out = []
    i = 0
    while i < len(lines):
        line = lines[i]
        if line.startswith('# '):
            j = i + 1
            while j < len(lines) and not lines[j].startswith('# ') and lines[j].strip() == '':
                j += 1
            if j >= len(lines) or lines[j].startswith('# '):
                i = j
                continue
        out.append(line)
        i += 1
    return '\n'.join(out).rstrip('\n') + '\n'


def process_transcript_and_layout(transcript_content: str, layout_content: str) -> str:
    transcript_sections = parse_transcript(transcript_content)
    return drop_empty_top_sections(combine_transcript_and_layout(transcript_sections, layout_content))


def draft_from_files(transcript_path: Union[str, Path], layout_path: Union[str, Path]) -> str:
    """The text of the generated draft.md (returned, not written)."""
    with open(transcript_path, 'r') as file:
        transcript_content = file.read()
    layout_content = read_active_layout(Path(layout_path))
    content = process_transcript_and_layout(transcript_content, layout_content)
    return util.trim_indent(f"""
            <!-- markdownlint-disable -->
            <!-- vale off -->
            {content}
            """)
