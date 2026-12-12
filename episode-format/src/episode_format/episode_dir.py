"""Which file a draft command means when it is given none: the newest episode
under ./writing, and the highest-numbered draft in it."""

import os
import re

WRITING_ROOT = "./writing"


def active_writing_dir(root: str = WRITING_ROOT) -> str:
    """The directory under root whose transcript.md was modified last, or ""."""
    latest_time, latest_dir = 0.0, ""
    for dirpath, _, files in os.walk(root):
        if "transcript.md" in files:
            mt = os.stat(os.path.join(dirpath, "transcript.md")).st_mtime
            if mt > latest_time:
                latest_time, latest_dir = mt, dirpath
    return latest_dir


def highest_draft(directory: str) -> str:
    """The highest-numbered draftN.md in directory; draft.md, then the
    transcript, when there is none."""
    files = [f for f in os.listdir(directory) if f.startswith("draft") and f.endswith(".md")]
    if not files:
        files = [f for f in os.listdir(directory)
                 if f.startswith("transcript") and f != "transcript_with_times.md"]
    files.sort(key=lambda f: (int(re.findall(r"\d+", f)[0]) if re.findall(r"\d+", f) else 0, f))
    return os.path.join(directory, files[-1])
