#!/usr/bin/env python3
"""Apply a colour LUT (.cube) to a video after the fact, at an intensity, the way a camera app does live.

A signal fix on raw footage, like `prep whiten`: Elgato Camera Hub's LUTs (Coffee Break, True Tone, …)
are standard .cube files, and Descript records the camera without them. They live in
~/Library/Application Support/Elgato/Camera Hub/Preinstalled/LUTs/.

Usage:
  just prep lut camera.mp4 graded.mp4 Coffee_Break.cube                  # 50%, like Camera Hub's slider midpoint
  just prep lut camera.mp4 graded.mp4 Coffee_Break.cube --intensity 1
  just prep lut camera.mp4 check.png Coffee_Break.cube --still 9         # one frame to compare looks

Intensity is a straight mix of the original and the fully graded frame. Audio is copied untouched.
Run it before `prep whiten --no-grade`: a warming LUT yellows teeth again (and the LUT replaces the auto grade).
"""

import argparse
import subprocess
import sys


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("input")
    ap.add_argument("output")
    ap.add_argument("cube")
    ap.add_argument("--intensity", type=float, default=0.5, help="0..1 mix of the graded frame (default 0.5)")
    ap.add_argument("--crf", type=int, default=16)
    ap.add_argument("--still", type=float, help="write one frame at this time (s) instead of a video")
    a = ap.parse_args()
    if not 0 <= a.intensity <= 1:
        sys.exit(f"--intensity {a.intensity}: needs 0..1")
    cube = a.cube.replace("\\", "\\\\").replace(":", "\\:").replace("'", "\\'")
    graph = (
        f"[0:v]split[a][b];[b]lut3d=file='{cube}'[g];"
        f"[a][g]blend=all_mode=normal:all_opacity={a.intensity},format=yuv420p[v]"
    )
    if a.still is not None:
        cmd = ["ffmpeg", "-v", "error", "-y", "-ss", str(a.still), "-i", a.input,
               "-filter_complex", graph, "-map", "[v]", "-frames:v", "1", a.output]
    else:
        cmd = ["ffmpeg", "-v", "error", "-y", "-i", a.input, "-filter_complex", graph, "-map", "[v]",
               "-map", "0:a?", "-c:v", "libx264", "-crf", str(a.crf), "-preset", "fast", "-c:a", "copy", a.output]
    subprocess.run(cmd, check=True)
    print(f"wrote {a.output}")


if __name__ == "__main__":
    main()
