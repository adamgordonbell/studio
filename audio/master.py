#!/usr/bin/env -S uv run --quiet --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy", "scipy", "soundfile"]
# ///
"""
master: an exported episode WAV → the MP3 that gets published. One command for the whole recipe:

    1. declick   the export, to a temporary WAV (declick.py, same folder)
    2. measure   its integrated loudness I (ffmpeg ebur128)
    3. encode    one constant gain of (target − I) dB, a peak limiter, mono 48 kHz MP3
    4. verify    measure the MP3: about 0.4 LU under the target, true peak under the ceiling. A miss exits 1.

    master.py episode.wav                       # → episode.mp3 beside it
    master.py episode.wav out/final.mp3 --title "Episode title" --artist "Show name"
    master.py episode.wav --dry-run             # declick and measure, print the gain and the encode; write nothing

`studio master` runs this (audio/README.md). Needs ffmpeg on PATH.

WHY it is this and nothing more:
  - The gain is constant. The tracks in the export were already levelled and compressed when each was cleaned
    up (an Auphonic pass per track, long before the edit), so the dynamics are done. Doing them again here
    would be processing twice.
  - No loudnorm. On an export that already peaks at 0 dB it falls back to its dynamic mode, which rides the
    gain through the whole episode.
  - Measured AFTER the declick, which moves peaks by a few tenths of a dB.
  - The limiter is always on, and only catches peaks. Each track peaks at −1 dBTP by itself, but where two
    people talk at once their peaks add, and an export can reach 0 dB and clip at one overlap. The limiter
    (ceiling −1.3 dBFS, 0.861 linear) touches those brief transients and nothing else.
  - The MP3 is what gets judged, not the WAV: the encode reads about 0.3 LU under its WAV. So a −18 LUFS
    target lands near −18.4 in the file, and that is the number the gate checks.
"""
import argparse
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import declick

TARGET_LUFS = -18.0  # what the gain aims the declicked WAV at
CEILING_DBFS = -1.3  # the limiter's ceiling (0.861 linear)
BITRATE = "128k"
MP3_OFFSET_LU = -0.4  # where the MP3 lands against the target: the encode's ~0.3 LU and what the limiter takes
TOLERANCE_LU = 0.5  # the gate: this far either side of target + MP3_OFFSET_LU
MAX_TRUE_PEAK = -1.0  # the gate: the MP3's true peak, dBTP


class MasterError(Exception):
    pass


def parse_ebur128(stderr):
    """(integrated LUFS, true peak dBFS) from the Summary ffmpeg's ebur128=peak=true prints at the end."""
    at = stderr.rfind("Summary:")
    if at < 0:
        raise MasterError("ffmpeg printed no ebur128 summary:\n" + stderr[-600:])
    tail = stderr[at:]
    i = re.search(r"\bI:\s*(-?\d+(?:\.\d+)?|-?inf|nan)\s*LUFS", tail)
    peak = re.search(r"\bPeak:\s*(-?\d+(?:\.\d+)?|-?inf|nan)\s*dBFS", tail)
    if not i or not peak:
        raise MasterError("could not read the ebur128 summary:\n" + tail)
    return float(i.group(1)), float(peak.group(1))


def measure(path):
    r = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostats", "-i", str(path), "-filter_complex", "ebur128=peak=true", "-f", "null", "-"],
        capture_output=True,
        text=True,
    )
    if r.returncode != 0:
        raise MasterError(f"ffmpeg could not measure {path}:\n{r.stderr[-600:]}")
    return parse_ebur128(r.stderr)


def gain_for(integrated, target=TARGET_LUFS):
    """The one constant gain, in dB. ebur128 reads −70 for silence (its floor): nothing to aim at."""
    if integrated != integrated or integrated <= -69.9:
        raise MasterError(f"the input measures {integrated} LUFS: it is silent, or too short to measure")
    return round(target - integrated, 1)


def limit_for(ceiling_dbfs):
    return round(10 ** (ceiling_dbfs / 20), 3)


def encode_command(src, out, gain_db, *, ceiling=CEILING_DBFS, bitrate=BITRATE, title=None, artist=None, force=False):
    """The ffmpeg encode. level=disabled: alimiter must not bring the level back up after limiting."""
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y" if force else "-n", "-i", str(src)]
    cmd += ["-af", f"volume={gain_db}dB,alimiter=limit={limit_for(ceiling)}:attack=2:release=40:level=disabled"]
    cmd += ["-ac", "1", "-ar", "48000", "-c:a", "libmp3lame", "-b:a", bitrate, "-map_metadata", "-1"]
    if title:
        cmd += ["-metadata", f"title={title}"]
    if artist:
        cmd += ["-metadata", f"artist={artist}"]
    return cmd + [str(out)]


def check(integrated, peak, *, target=TARGET_LUFS, tolerance=TOLERANCE_LU, max_true_peak=MAX_TRUE_PEAK):
    """The gate on the finished MP3: a list of what missed, empty when it passes."""
    want = target + MP3_OFFSET_LU
    problems = []
    if abs(integrated - want) > tolerance + 1e-9:
        problems.append(f"loudness {integrated:.1f} LUFS is not within {tolerance:g} LU of {want:.1f}")
    if peak > max_true_peak + 1e-9:
        problems.append(f"true peak {peak:.1f} dBTP is over {max_true_peak:g}")
    return problems


def master(a, say=print):
    src = Path(a.infile)
    out = Path(a.outfile) if a.outfile else src.with_suffix(".mp3")
    if not src.is_file():
        raise MasterError(f"no such file: {src}")
    if out.resolve() == src.resolve():
        raise MasterError("the output would overwrite the input")
    if out.exists() and not a.force and not a.dry_run:
        raise MasterError(f"{out} exists (--force to replace it)")
    if not shutil.which("ffmpeg"):
        raise MasterError("ffmpeg is not on PATH")

    fd, tmp = tempfile.mkstemp(prefix="declick-", suffix=".wav")
    os.close(fd)
    try:
        say(declick.summary(declick.declick_file(src, tmp, **declick.settings_from(a))))
        integrated, peak = measure(tmp)
        gain = gain_for(integrated, a.target)
        say(f"measure: {integrated:.1f} LUFS, peak {peak:.1f} dBFS after declick → gain {gain:+.1f} dB to {a.target:g} LUFS")
        cmd = encode_command(tmp, out, gain, ceiling=a.ceiling, bitrate=a.bitrate, title=a.title, artist=a.artist, force=a.force)
        if a.dry_run:
            shown = [str(src) + " (declicked)" if c == tmp else c for c in cmd]
            say("dry run, nothing written. The encode would be:\n  " + " ".join(shlex.quote(c) for c in shown))
            return 0
        out.parent.mkdir(parents=True, exist_ok=True)
        r = subprocess.run(cmd, capture_output=True, text=True)
        if r.returncode != 0:
            raise MasterError(f"the encode failed:\n{r.stderr[-600:]}")
    finally:
        os.unlink(tmp)

    got_i, got_peak = measure(out)
    problems = check(got_i, got_peak, target=a.target, tolerance=a.tolerance, max_true_peak=a.max_true_peak)
    say(f"{'MISSED' if problems else 'ok'}: {out}  {got_i:.1f} LUFS, true peak {got_peak:.1f} dBTP")
    for p in problems:
        say(f"  {p}", file=sys.stderr)
    if problems:
        say("  The MP3 was kept for listening; it should not be published as it is.", file=sys.stderr)
    return 1 if problems else 0


def parser():
    ap = argparse.ArgumentParser(
        prog="master",
        description="Exported episode WAV → published MP3: declick, one constant gain to the target, a peak limiter, "
        "mono 48 kHz MP3, then a check of the MP3 (exit 1 if it misses).",
    )
    ap.add_argument("infile", help="the exported WAV")
    ap.add_argument("outfile", nargs="?", help="the MP3 to write (default: the input's name with .mp3, beside it)")
    ap.add_argument("--target", type=float, default=TARGET_LUFS, metavar="LUFS", help="loudness the gain aims the WAV at (%(default)s)")
    ap.add_argument("--ceiling", type=float, default=CEILING_DBFS, metavar="DBFS", help="the limiter's ceiling (%(default)s)")
    ap.add_argument("--bitrate", default=BITRATE, help="MP3 bitrate (%(default)s)")
    ap.add_argument("--tolerance", type=float, default=TOLERANCE_LU, metavar="LU",
                    help=f"the check: the MP3 within this of target {MP3_OFFSET_LU:+g} (%(default)s)")
    ap.add_argument("--max-true-peak", type=float, default=MAX_TRUE_PEAK, metavar="DBTP", help="the check: the MP3's highest true peak (%(default)s)")
    ap.add_argument("--title", help="ID3 title")
    ap.add_argument("--artist", help="ID3 artist")
    ap.add_argument("--dry-run", action="store_true", help="declick and measure, print the gain and the encode, write nothing")
    ap.add_argument("--force", action="store_true", help="replace the output if it exists")
    declick.add_settings(ap)
    return ap


def main(argv=None):
    a = parser().parse_args(argv)
    try:
        return master(a)
    except MasterError as e:
        print(f"master: {e}", file=sys.stderr)
        return 2
    except (OSError, ValueError, declick.sf.LibsndfileError) as e:
        print(f"master: {e}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
