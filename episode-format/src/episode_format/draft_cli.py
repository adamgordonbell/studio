"""episode-format draft: format a draft, and check it against the files beside it.

    episode-format draft fmt [FILE] [--check] [--stdout] [--quiet]
    episode-format draft lint [FILE] [--check legal|words|glossary|all] ...
    episode-format draft unstrike [FILE] [--check] [--stdout] [--quiet]

`studio draft ...` runs the same command from a Studio checkout.

fmt rewrites FILE in its canonical form: one block per line, one blank line
between blocks. Only whitespace changes.

unstrike takes every `~~` strike mark out of FILE and keeps the words: on tape
lines, narration and headings (comments are left alone). For lines struck out
while narrating, to track progress, then reset.

lint runs one check, or every check FILE has the inputs for:

    legal     every tape line of a draft is a cut of the recording
              [--anchor TRANSCRIPT] [--quiet]     (default: transcript.md beside FILE)
    words     no word added, dropped or moved since the version before
              --git | --before FILE
    glossary  glossary terms spelled as the glossary has them
              [--glossary FILE] [--ignore FILE] [--unspoken] [--forms] [--json]
    all       (the default) legal when there is a transcript to hold FILE to,
              words when --git or --before is given, glossary when there is a
              glossary; exits non-zero if any of them does

With no FILE, fmt, unstrike and lint take the highest-numbered draftN.md of the episode
folder named in EPISODE_FORMAT_EPISODE_DIR, and fail when it is not set.
"""

import argparse
import os
import sys
from pathlib import Path
from typing import List, Optional

from episode_format import fmt, unstrike
from episode_format.episode_dir import default_episode_dir, highest_draft
from episode_format.lint import glossary, legal, words

CHECKS = ["legal", "words", "glossary", "all"]


def _prog() -> str:
    """The command as it was typed: `studio draft` sets this when it forwards."""
    return os.environ.get("EPISODE_FORMAT_PROG", "episode-format draft")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog=_prog(), description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)

    f = sub.add_parser("fmt", help="canonical whitespace: one block per line, one blank line between")
    f.add_argument("file", nargs="?", help="draft or transcript (default: the highest draft in $EPISODE_FORMAT_EPISODE_DIR)")
    f.add_argument("--check", action="store_true", help="report what would change and exit 1 if anything would")
    f.add_argument("--stdout", action="store_true", help="print the canonical form and leave the file alone")
    f.add_argument("--quiet", action="store_true", help="only the verdict line")

    u = sub.add_parser("unstrike", help="take every ~~ strike mark out, keep the words")
    u.add_argument("file", nargs="?", help="draft (default: the highest draft in $EPISODE_FORMAT_EPISODE_DIR)")
    u.add_argument("--check", action="store_true", help="report what would change and exit 1 if anything would")
    u.add_argument("--stdout", action="store_true", help="print the result and leave the file alone")
    u.add_argument("--quiet", action="store_true", help="only the verdict line")

    l = sub.add_parser("lint", help="check a draft or transcript against the files beside it")
    l.add_argument("file", nargs="?", help="draft or transcript (legal, all: default is the highest draft in $EPISODE_FORMAT_EPISODE_DIR)")
    l.add_argument("--check", choices=CHECKS, default="all", help="which check (default: all that apply)")
    l.add_argument("--quiet", action="store_true", help="legal: only the verdict lines")
    l.add_argument("--anchor", metavar="TRANSCRIPT", help="legal: the recording's transcript (default: transcript.md beside FILE)")
    l.add_argument("--before", metavar="FILE", help="words: the version to compare FILE with")
    l.add_argument("--git", action="store_true", help="words: compare FILE with its last committed version")
    l.add_argument("--glossary", type=Path, help="glossary: default glossary.md beside FILE")
    l.add_argument("--ignore", type=Path, help="glossary: default glossary-ignore.md beside FILE")
    l.add_argument("--unspoken", action="store_true", help="glossary: also list terms never said on tape")
    l.add_argument("--forms", action="store_true", help="glossary: also list case/hyphen-only differences")
    l.add_argument("--json", action="store_true", help="glossary: the report as JSON")
    return parser


def _lint(args: argparse.Namespace, parser: argparse.ArgumentParser) -> int:
    def run_words() -> int:
        if args.git and args.before:
            parser.error("--git and --before are two ways to name the before side: give one")
        if not args.git and not args.before:
            parser.error("--check words needs --git or --before FILE")
        return words.run(args.file, before=args.before, git=args.git)

    def run_glossary() -> int:
        return glossary.run(Path(args.file), args.glossary, args.ignore,
                            unspoken_too=args.unspoken, forms=args.forms, as_json=args.json)

    if args.check == "legal":
        return legal.run(args.file, args.anchor, args.quiet)
    if args.file is None and args.check != "all":
        parser.error(f"--check {args.check} needs a file")
    if args.check == "words":
        return run_words()
    if args.check == "glossary":
        return run_glossary()

    # all: every check this file has the inputs for
    if args.file is None:
        d = default_episode_dir()
        if not d:
            return 2
        args.file = highest_draft(d)
    if not os.path.isfile(args.file):
        print(f"file not found: {args.file}", file=sys.stderr)
        return 2
    anchor = args.anchor or os.path.join(os.path.dirname(args.file) or ".", "transcript.md")
    todo = []
    if os.path.isfile(anchor) and not os.path.samefile(anchor, args.file):
        todo.append(("legal", lambda: legal.run(args.file, anchor, args.quiet)))
    if args.git or args.before:
        todo.append(("words", run_words))
    if (args.glossary or Path(args.file).with_name("glossary.md")).exists():
        todo.append(("glossary", run_glossary))
    if not todo:
        print(f"nothing to check {args.file} against: no transcript.md or glossary.md beside it, "
              f"and no --git or --before", file=sys.stderr)
        return 2
    worst = 0
    for name, check in todo:
        print(f"== {name} ==", flush=True)
        worst = max(worst, check())
    return worst


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    if args.command == "fmt":
        return fmt.run(args.file, check=args.check, to_stdout=args.stdout, quiet=args.quiet, prog=_prog())
    if args.command == "unstrike":
        return unstrike.run(args.file, check=args.check, to_stdout=args.stdout, quiet=args.quiet, prog=_prog())
    return _lint(args, parser)


if __name__ == "__main__":
    sys.exit(main())
