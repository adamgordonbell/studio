import shutil
import sys
from pathlib import Path

import numpy as np
import pytest
import soundfile as sf

AUDIO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(AUDIO))  # declick.py and master.py are scripts, not a package

FIXTURE = AUDIO / "tests" / "fixtures" / "speech.flac"

needs_ffmpeg = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg is not on PATH")


@pytest.fixture(scope="session")
def speech():
    """(samples, rate): five seconds of one levelled voice track from a published episode, mono."""
    x, sr = sf.read(FIXTURE, dtype="float64")
    return x, sr


def click(sr, amp=0.4, hz=3000.0):
    """A synthetic click: a 3 kHz burst that dies away in about a millisecond."""
    t = np.arange(int(sr * 0.004)) / sr
    return amp * np.sin(2 * np.pi * hz * t) * np.exp(-t / 0.0005)


CLICK_TIMES = [0.5, 1.2, 1.7, 2.4, 3.1, 3.9, 4.5]


@pytest.fixture(scope="session")
def clicked(speech):
    """The speech with a click added at each of CLICK_TIMES."""
    x, sr = speech
    dirty = x.copy()
    c = click(sr)
    for t in CLICK_TIMES:
        i = int(t * sr)
        dirty[i : i + len(c)] += c
    return dirty
