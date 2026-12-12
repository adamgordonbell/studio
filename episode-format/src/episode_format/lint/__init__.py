"""Checks of a draft or tape transcript against another file.

    legal     every tape line of a draft is a cut of the recording (the transcript)
    words     a cleaned transcript has the words of the version before it
    glossary  glossary terms are spelled as the glossary has them

Each module has a `run()` that prints a report and returns an exit code; the
command line is `episode-format draft lint` (episode_format.draft_cli).
"""
