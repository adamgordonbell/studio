"""Which file a draft command means when it is given none: the highest-numbered
draft of the episode folder the caller names in EPISODE_FORMAT_EPISODE_DIR.

The command does not pick an episode itself. Which one is being worked on is
the caller's to know; the newest file on disk is not it."""

import os
import re
import sys
from typing import Optional

EPISODE_DIR_ENV = "EPISODE_FORMAT_EPISODE_DIR"


def default_episode_dir() -> Optional[str]:
    """The folder named in EPISODE_FORMAT_EPISODE_DIR. None, with the reason on
    stderr, when it is unset or is not a directory."""
    directory = os.environ.get(EPISODE_DIR_ENV, "")
    if not directory:
        print(f"no file given: name one, or set {EPISODE_DIR_ENV} to the episode's folder", file=sys.stderr)
        return None
    if not os.path.isdir(directory):
        print(f"{EPISODE_DIR_ENV} is not a folder: {directory}", file=sys.stderr)
        return None
    return directory


def highest_draft(directory: str) -> str:
    """The highest-numbered draftN.md in directory; draft.md, then the
    transcript, when there is none."""
    files = [f for f in os.listdir(directory) if f.startswith("draft") and f.endswith(".md")]
    if not files:
        files = [f for f in os.listdir(directory)
                 if f.startswith("transcript") and f != "transcript_with_times.md"]
    files.sort(key=lambda f: (int(re.findall(r"\d+", f)[0]) if re.findall(r"\d+", f) else 0, f))
    return os.path.join(directory, files[-1])
