"""episode-format: convert episode Markdown to JSON and back.

    episode-format to-json draft.md                # parsed document tree
    episode-format to-json layout.md               # layouts (picked by file name)
    episode-format to-json --as lines transcript_with_times.md
    episode-format to-json --as turns transcript_with_times.md   # who says each paragraph
    episode-format to-json --as paragraphs draft.md   # flat list, as in conformance/
    episode-format to-json --as pieces draft.md       # what the build matches of each line
    episode-format from-json draft.json            # Markdown on stdout
    episode-format lint draft.md                   # `> text` lines with no speaker label
    episode-format draft fmt draft.md              # canonical whitespace (episode_format.draft_cli)
    episode-format draft lint draft.md             # against the transcript, the glossary, the version before
"""

import argparse
import json
import os
import sys
from typing import List, Optional

from lark.exceptions import LarkError

from episode_format import json_io

KINDS = ["auto", "document", "tokens", "raw-tokens", "layout", "lines", "turns", "paragraphs", "pieces"]


def detect_kind(path: str) -> str:
    name = os.path.basename(path)
    if name.startswith("layout"):
        return "layout"
    if name.startswith("transcript_with_times"):
        return "lines"
    return "document"


def _read(path: str) -> str:
    if path == "-":
        return sys.stdin.read()
    with open(path, "r") as f:
        return f.read()


def _write(text: str, out: Optional[str]) -> None:
    if out:
        with open(out, "w") as f:
            f.write(text)
    else:
        sys.stdout.write(text)


def main(argv: Optional[List[str]] = None) -> int:
    argv = sys.argv[1:] if argv is None else argv
    if argv[:1] == ["draft"]:
        from episode_format import draft_cli
        return draft_cli.main(argv[1:])
    parser = argparse.ArgumentParser(prog="episode-format", description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)

    tj = sub.add_parser("to-json", help="Markdown to JSON")
    tj.add_argument("file", help="Markdown file, or - for stdin")
    tj.add_argument("--as", dest="kind", choices=KINDS, default="auto",
                    help="JSON shape (auto: layout*.md is layout, "
                         "transcript_with_times*.md is lines, anything else is document)")
    tj.add_argument("-o", "--output", help="write here instead of stdout")

    fj = sub.add_parser("from-json", help="JSON to Markdown")
    fj.add_argument("file", help="JSON file, or - for stdin")
    fj.add_argument("--style", choices=["raw", "line-no", "sentence-no"], default="raw",
                    help="document rendering (default raw)")
    fj.add_argument("-o", "--output", help="write here instead of stdout")

    lint = sub.add_parser("lint", help="report what a draft or tape transcript must not have")
    lint.add_argument("file", help="Markdown file, or - for stdin")

    args = parser.parse_args(argv)
    try:
        if args.command == "lint":
            from episode_format.paragraph_parser import document_from_str, struck_headings
            source = _read(args.file)
            found = [(p.line_no, "quote with no speaker label", "> " + p.text())
                     for p in document_from_str(source).unlabelled_quotes()]
            found += [(n, "struck heading", line) for n, line in struck_headings(source)]
            for line_no, what, text in sorted(found):
                print(f"{args.file}:{line_no}: {what}: {text[:62]}{'...' if len(text) > 62 else ''}")
            return 1 if found else 0
        if args.command == "to-json":
            kind = detect_kind(args.file) if args.kind == "auto" else args.kind
            _write(json_io.dumps(json_io.to_dict(_read(args.file), kind)), args.output)
        else:
            _write(json_io.to_markdown(json.loads(_read(args.file)), args.style), args.output)
    except (ValueError, OSError, LarkError) as e:
        print(f"episode-format: {str(e).strip().splitlines()[0]}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
