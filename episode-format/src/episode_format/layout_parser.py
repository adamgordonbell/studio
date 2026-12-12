"""
Layout file parser for multi-layout support and editorial notes.

Handles the new layout.md format with:
- Multiple layouts per file (LAYOUT markers)
- Editorial annotations [[ ... ]] that are visible but stripped from drafts
- Backward compatibility with legacy files
"""

import re
from pathlib import Path
from typing import Dict, Optional


def strip_editorial_notes(content: str) -> str:
    """
    Remove editorial annotations [[ ... ]] from content.

    These annotations are visible in markdown viewers but should not
    appear in generated drafts.

    Args:
        content: The content containing editorial notes

    Returns:
        Content with editorial notes removed
    """
    # Remove [[ ... ]] annotations, handling multi-line
    return re.sub(r'\[\[.*?\]\]', '', content, flags=re.DOTALL)


def extract_layout_sections(content: str, name: Optional[str] = None) -> str:
    """
    Extract a specific layout section from content.

    Args:
        content: Full file content
        name: Layout name to extract. If None, extracts first layout.

    Returns:
        The extracted layout content (without markers)
    """
    # Check if file has LAYOUT markers
    if '<!-- LAYOUT:' not in content:
        # Legacy file - entire content is the layout
        return content

    if name is None:
        # Extract first layout
        match = re.search(
            r'<!-- LAYOUT:\s*([^\s]+)\s*-->(.*?)<!-- END LAYOUT -->',
            content,
            re.DOTALL
        )
        if match:
            return match.group(2).strip()
        return content

    # Extract specific named layout
    pattern = rf'<!-- LAYOUT:\s*{re.escape(name)}\s*-->(.*?)<!-- END LAYOUT -->'
    match = re.search(pattern, content, re.DOTALL)
    if match:
        return match.group(1).strip()

    raise ValueError(f"Layout '{name}' not found in content")


def read_active_layout(path: Path) -> str:
    """
    Read the active (first) layout from a file with editorial notes stripped.

    This is the main function for reading layouts for draft generation.

    Args:
        path: Path to layout.md file

    Returns:
        Active layout content with editorial notes and HTML comments removed
    """
    with open(path, 'r') as f:
        content = f.read()

    # Extract first layout
    layout = extract_layout_sections(content, name=None)

    # Strip editorial notes
    layout = strip_editorial_notes(layout)

    # Validate section references before processing
    validate_section_references(layout)

    # Strip HTML comments (backward compatibility)
    layout = re.sub(r'<!--.*?-->', '', layout, flags=re.DOTALL)

    return layout


def validate_section_references(content: str) -> None:
    """
    Check that all h2 lines have valid section codes (e.g., ## A Title, ## AH Title).

    A valid h2 section reference must have:
    - A letter code (one or more uppercase letters, optionally followed by digits)
    - At least one space after the code
    - A title after the space

    Lines like "## Resolution" are invalid because they parse as code "R" with
    title "esolution" - missing the required space between code and title.

    Args:
        content: Layout content to validate

    Raises:
        ValueError: If invalid h2 section references are found
    """
    # Valid patterns:
    # - ## CODE TITLE (code, then space, then title): ## AH Marriage Crisis
    # - ## CODE (code only, with optional trailing stuff): ## Z or ## Z **
    valid_with_title = re.compile(r'^## [A-Z]+\d*\s+\S')
    valid_code_only = re.compile(r'^## [A-Z]+\d*\s*(\**)?\s*$')

    invalid_lines = []
    for line in content.split('\n'):
        if line.startswith('## '):
            if not (valid_with_title.match(line) or valid_code_only.match(line)):
                invalid_lines.append(line.strip())

    if invalid_lines:
        examples = '\n  '.join(invalid_lines[:5])
        raise ValueError(
            f"Invalid h2 section references (missing section code like A, AH, B2):\n"
            f"  {examples}\n"
            f"These look like h1 headings. Use '# Title' instead of '## Title'."
        )


def validate_layout_names(path: Path) -> None:
    """
    Check for duplicate layout names and raise an error if found.

    Call this early before any layout processing to catch errors fast.

    Args:
        path: Path to layout.md file

    Raises:
        ValueError: If duplicate layout names are found
    """
    with open(path, 'r') as f:
        content = f.read()

    if '<!-- LAYOUT:' not in content:
        return  # Legacy file, no validation needed

    pattern = r'<!-- LAYOUT:\s*([^\s]+)\s*-->'
    names = re.findall(pattern, content)

    seen = set()
    duplicates = []
    for name in names:
        if name in seen:
            duplicates.append(name)
        seen.add(name)

    if duplicates:
        raise ValueError(
            f"Duplicate layout names in {path}: {duplicates}. "
            "Each layout must have a unique name."
        )


def read_all_layouts(path: Path) -> Dict[str, str]:
    """
    Read all layouts from a file, preserving editorial notes.

    Used when we need to preserve non-active layouts during rewrites.

    Args:
        path: Path to layout.md file

    Returns:
        Dictionary mapping layout names to their content (with editorial notes)

    Raises:
        ValueError: If duplicate layout names are found
    """
    # Validate first to catch duplicates early
    validate_layout_names(path)

    with open(path, 'r') as f:
        content = f.read()

    # Check if file has LAYOUT markers
    if '<!-- LAYOUT:' not in content:
        # Legacy file - treat as single unnamed layout
        return {'default': content}

    # Extract all layouts
    layouts = {}
    pattern = r'<!-- LAYOUT:\s*([^\s]+)\s*-->(.*?)<!-- END LAYOUT -->'

    for match in re.finditer(pattern, content, re.DOTALL):
        name = match.group(1)
        layout_content = match.group(2).strip()
        layouts[name] = layout_content

    return layouts


def combine_layouts(active_content: str, all_layouts: Dict[str, str], path: Path) -> None:
    """
    Write back layouts, updating the active layout while preserving others.

    Args:
        active_content: New content for the active (first) layout
        all_layouts: Dictionary of all layouts from read_all_layouts()
        path: Path to write to
    """
    # Get the active layout name (first one)
    layout_names = list(all_layouts.keys())

    if not layout_names:
        # No layouts - write as new file with default name
        output = f"<!-- LAYOUT: default -->\n{active_content}\n<!-- END LAYOUT -->\n"
    elif len(layout_names) == 1 and layout_names[0] == 'default':
        # Legacy file - write as new format
        output = f"<!-- LAYOUT: default -->\n{active_content}\n<!-- END LAYOUT -->\n"
    else:
        # Multi-layout file - update first, preserve rest
        active_name = layout_names[0]

        parts = []
        for i, name in enumerate(layout_names):
            if i == 0:
                # Update active layout
                parts.append(f"<!-- LAYOUT: {name} -->")
                parts.append(active_content)
                parts.append("<!-- END LAYOUT -->")
            else:
                # Preserve non-active layouts
                parts.append(f"<!-- LAYOUT: {name} -->")
                parts.append(all_layouts[name])
                parts.append("<!-- END LAYOUT -->")

        output = '\n\n'.join(parts) + '\n'

    with open(path, 'w') as f:
        f.write(output)
