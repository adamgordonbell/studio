"""snap_eval.py — where the word-boundary eval set lives.

The eval scripts (label_ui.py, eval_bounds.py, elevenlabs_fetch.py) work on a directory of
short clips that is NOT in the repo: bring your own. See python/README.md for the layout.
The directory comes from `--dir`, else the SNAP_EVAL_DIR environment variable.
"""
import os, sys

ENV = "SNAP_EVAL_DIR"


def add_dir_arg(ap):
    ap.add_argument("--dir", help=f"eval-set directory of <clip>.wav + <clip>.json (default: ${ENV})")


def resolve(arg=None, create=False):
    """Return (clips_dir, golden_dir) as absolute paths, or exit with instructions."""
    d = arg or os.environ.get(ENV)
    if not d:
        sys.exit(f"No eval set given. Pass --dir <clips dir> or set {ENV}.\n"
                 "The clips are not in the repo; python/README.md describes the layout.")
    d = os.path.abspath(os.path.expanduser(d))
    if not os.path.isdir(d):
        if not create:
            sys.exit(f"Eval-set directory not found: {d}\n(from --dir or {ENV}; see python/README.md)")
        os.makedirs(d)
    return d, os.path.join(d, "golden")
