#!/usr/bin/env python3
"""Apply an auto-editor JSON timeline to a different source file.

Converts frame numbers between timebase (fps) values and rewrites the
JSON so auto-editor can render the same cuts against a different file
(e.g. a narrow export at a different fps).

Usage:
    1. Export the reference timeline WITH the same flags used for rendering:
       auto-editor reference.mp4 --export json --silent-speed 2 --margin 0.25s -o timeline.json

       IMPORTANT: Without --silent-speed, the JSON drops silent sections instead
       of including them at 2x speed, producing a much shorter output.

    2. Convert the timeline to a new source file:
       python3 apply-timeline.py timeline.json new_source.mp4 output.json

    3. Render:
       auto-editor output.json --video-bitrate 8M --scale 1 -o final.mp4
"""

import argparse
import json
import subprocess
import sys
from fractions import Fraction


def get_file_info(path):
    """Get fps, resolution, and audio channels from a video file."""
    result = subprocess.run(
        [
            "ffprobe", "-v", "error",
            "-select_streams", "v:0",
            "-show_entries", "stream=r_frame_rate,width,height",
            "-of", "json",
            path,
        ],
        capture_output=True, text=True,
    )
    data = json.loads(result.stdout)
    stream = data["streams"][0]
    fps = Fraction(stream["r_frame_rate"])
    return {
        "fps": fps,
        "width": stream["width"],
        "height": stream["height"],
    }


def convert_timeline(timeline_path, new_source, output_path, resolution=None):
    with open(timeline_path) as f:
        tl = json.load(f)

    source_tb = Fraction(tl["timebase"])
    target_info = get_file_info(new_source)
    target_fps = target_info["fps"]

    if resolution:
        w, h = resolution.split("x")
        new_res = [int(w), int(h)]
    else:
        new_res = [target_info["width"], target_info["height"]]

    ratio = target_fps / source_tb

    def convert_frame(n):
        return round(float(n * ratio))

    # Rewrite video clips
    for track in tl["v"]:
        for clip in track:
            clip["src"] = new_source
            clip["start"] = convert_frame(clip["start"])
            clip["dur"] = convert_frame(clip["dur"])
            clip["offset"] = convert_frame(clip["offset"])

    # Rewrite audio clips
    for track in tl["a"]:
        for clip in track:
            clip["src"] = new_source
            clip["start"] = convert_frame(clip["start"])
            clip["dur"] = convert_frame(clip["dur"])
            clip["offset"] = convert_frame(clip["offset"])

    tl["timebase"] = f"{target_fps}"
    tl["resolution"] = new_res

    with open(output_path, "w") as f:
        json.dump(tl, f, indent=2)

    # Summary
    total_dur = sum(c["dur"] for c in tl["v"][0])
    duration_secs = total_dur / float(target_fps)
    print(f"Source timebase: {source_tb} fps")
    print(f"Target timebase: {target_fps} fps")
    print(f"Resolution:      {new_res[0]}x{new_res[1]}")
    print(f"Video clips:     {len(tl['v'][0])}")
    print(f"Expected output: {duration_secs:.1f}s ({duration_secs/60:.1f} min)")
    print(f"Written to:      {output_path}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("timeline", help="Source auto-editor JSON timeline")
    parser.add_argument("new_source", help="New source video file")
    parser.add_argument("output", help="Output JSON path")
    parser.add_argument("--resolution", help="Override resolution (WxH)")
    args = parser.parse_args()
    convert_timeline(args.timeline, args.new_source, args.output, args.resolution)
