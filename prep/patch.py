#!/usr/bin/env python3
"""Patch a segment of a video with a re-exported clip.

Usage:
    # Simple mode — no auto-editor, just locate and splice:
    python3 patch.py --simple <full-export.mp4> <patch-clip.mp4> -o <output.mp4>

    # Timeline mode — with auto-editor timeline:
    python3 patch.py <timeline> <raw> <patch> --step 1
    python3 patch.py <timeline> <raw> <patch> --step 2
    python3 patch.py <timeline> <raw> <patch> -o <output>

Simple mode steps:
    1. Locate — find patch position in full video via audio correlation
    2. Splice — replace that segment directly (ffmpeg -c copy)

Timeline mode steps:
    1. Locate — find patch position in raw via audio correlation
    2. Translate — shift timeline to patch source, write new timeline JSON
    3. Render — render shifted timeline via auto-editor
    4. Splice — insert rendered patch into cut file

Requirements:
    pip install numpy scipy
    ffmpeg on PATH (auto-editor only needed for timeline mode)
"""

import argparse
import json
import os
import subprocess
import tempfile
from copy import deepcopy
from fractions import Fraction

import numpy as np
from scipy import signal


# --- Timeline data structure ---

class Timeline:
    """Auto-editor timeline JSON as a data structure."""

    def __init__(self, data):
        self.data = data
        self.timebase = float(Fraction(data["timebase"]))

    @classmethod
    def load(cls, path):
        with open(path) as f:
            return cls(json.load(f))

    def save(self, path):
        with open(path, "w") as f:
            json.dump(self.data, f, indent=2)
        print(f"  Written: {path}")

    @property
    def v_clips(self):
        return self.data["v"][0]

    @property
    def a_clips(self):
        return self.data["a"][0]

    def sec_to_frames(self, seconds):
        return int(round(seconds * self.timebase))

    def frames_to_sec(self, frames):
        return frames / self.timebase

    def raw_to_cut(self, raw_sec):
        """Translate a raw timestamp (seconds) to cut timestamp (seconds).

        Finds the clip containing that raw frame and computes the output position.
        Auto-editor stores offset = round(raw_frame / speed), so
        raw_frame ≈ offset * speed.
        """
        raw_frame = self.sec_to_frames(raw_sec)
        for clip in self.v_clips:
            speed = clip.get("speed", 1.0)
            clip_raw_start = int(clip["offset"] * speed)
            clip_raw_end = clip_raw_start + int(clip["dur"] * speed)
            if clip_raw_start <= raw_frame < clip_raw_end:
                offset_in_clip = (raw_frame - clip_raw_start) / speed
                cut_frame = clip["start"] + offset_in_clip
                return self.frames_to_sec(cut_frame)
        return None

    def shift_source(self, offset_sec):
        """Shift all source offsets by offset_sec. Drops/trims clips that fall off.

        Use positive offset_sec to account for a source file with time removed
        from the front (e.g. 10.0 means the new source starts 10s later).

        Note: auto-editor stores offsets pre-divided by speed
        (real raw frame = offset * speed), so the shift is also divided by speed.
        """
        frame_shift = self.sec_to_frames(offset_sec)
        result = deepcopy(self.data)

        for track_key in ("v", "a"):
            new_clips = []
            for clip in result[track_key][0]:
                speed = clip.get("speed", 1.0)
                # Offset is in speed-scaled space: shift accordingly
                scaled_shift = int(frame_shift / speed)

                clip["offset"] -= scaled_shift

                # Clip starts before new source start — trim
                if clip["offset"] < 0:
                    lost_out = -clip["offset"]  # already in output frames
                    clip["offset"] = 0
                    clip["dur"] -= lost_out
                    clip["start"] += lost_out

                if clip["dur"] > 0:
                    new_clips.append(clip)

            # Repack start positions contiguously
            pos = 0
            for clip in new_clips:
                clip["start"] = pos
                pos += clip["dur"]

            result[track_key][0] = new_clips

        return Timeline(result)


# --- Audio helpers ---

def extract_audio_mono(video_path, sr=16000):
    """Extract audio as mono float32 numpy array."""
    result = subprocess.run(
        ["ffmpeg", "-i", video_path,
         "-ac", "1", "-ar", str(sr), "-f", "f32le", "-vn", "-"],
        capture_output=True,
    )
    if result.returncode != 0:
        raise RuntimeError(f"ffmpeg audio extraction failed")
    return np.frombuffer(result.stdout, dtype=np.float32), sr


def find_offset(raw_audio, patch_audio, sr):
    """Find offset (seconds) of patch within raw via cross-correlation."""
    raw_norm = raw_audio / (np.max(np.abs(raw_audio)) + 1e-10)
    patch_norm = patch_audio / (np.max(np.abs(patch_audio)) + 1e-10)

    corr = signal.fftconvolve(raw_norm, patch_norm[::-1], mode="full")
    peak = np.argmax(corr)
    offset_samples = peak - len(patch_norm) + 1
    offset_seconds = offset_samples / sr
    confidence = corr[peak] / (np.mean(np.abs(corr)) + 1e-10)

    return offset_seconds, confidence


# --- Video helpers ---

def get_duration(video_path):
    result = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=noprint_wrappers=1:nokey=1", video_path],
        capture_output=True, text=True,
    )
    return float(result.stdout.strip())


# --- Steps ---

def step_locate(raw_path, patch_path):
    """Step 1: Find where patch goes in raw via audio correlation."""
    print("Step 1: Locating patch in raw...")
    raw_audio, sr = extract_audio_mono(raw_path)
    patch_audio, _ = extract_audio_mono(patch_path)
    offset_sec, confidence = find_offset(raw_audio, patch_audio, sr)
    patch_duration = len(patch_audio) / sr

    print(f"  Position in raw: {offset_sec:.3f}s - {offset_sec + patch_duration:.3f}s")
    print(f"  Patch duration:  {patch_duration:.3f}s")
    print(f"  Confidence:      {confidence:.1f}x")

    if confidence < 5:
        print(f"  WARNING: Low confidence. Verify manually.")

    return offset_sec, patch_duration


def step_translate(tl, patch_path, offset_sec, patch_duration):
    """Step 2: Shift timeline to patch source, write new timeline JSON."""
    print("Step 2: Translating timeline to patch...")

    # Translate raw range to cut position
    cut_start_sec = tl.raw_to_cut(offset_sec)
    cut_end_sec = tl.raw_to_cut(offset_sec + patch_duration)
    if cut_start_sec is not None and cut_end_sec is not None:
        print(f"  Patch replaces cut: {cut_start_sec:.3f}s - {cut_end_sec:.3f}s "
              f"({cut_end_sec - cut_start_sec:.3f}s)")
    else:
        print(f"  WARNING: Could not map raw range to cut position")

    # Shift so offset 0 = start of patch in raw
    shifted = tl.shift_source(offset_sec)

    # Trim to patch duration (in speed-scaled space)
    patch_end_raw = shifted.sec_to_frames(patch_duration)
    result = deepcopy(shifted.data)

    for track_key in ("v", "a"):
        new_clips = []
        for clip in result[track_key][0]:
            speed = clip.get("speed", 1.0)
            # offset is in scaled space, so patch end is too
            scaled_end = int(patch_end_raw / speed)
            clip_end = clip["offset"] + clip["dur"]

            # Clip starts past patch end — drop
            if clip["offset"] >= scaled_end:
                continue

            # Clip extends past patch end — trim
            if clip_end > scaled_end:
                clip["dur"] = scaled_end - clip["offset"]

            if clip["dur"] > 0:
                new_clips.append(clip)

        # Repack
        pos = 0
        for clip in new_clips:
            clip["start"] = pos
            pos += clip["dur"]

        result[track_key][0] = new_clips

    # Point all clips at the patch file
    abs_patch = os.path.abspath(patch_path)
    for track_key in ("v", "a"):
        for clip in result[track_key][0]:
            clip["src"] = abs_patch

    shifted_tl = Timeline(result)

    total_v = sum(c["dur"] for c in shifted_tl.v_clips)
    print(f"  Clips: {len(shifted_tl.v_clips)} video, {len(shifted_tl.a_clips)} audio")
    print(f"  Output duration: {shifted_tl.frames_to_sec(total_v):.3f}s")

    return shifted_tl, cut_start_sec, cut_end_sec


def step_render(mini_tl, output_path):
    """Step 3: Render timeline via auto-editor."""
    print("Step 3: Rendering...")
    with tempfile.NamedTemporaryFile(mode="w", suffix=".json", delete=False) as f:
        json.dump(mini_tl.data, f, indent=2)
        tl_path = f.name

    try:
        subprocess.run(
            ["auto-editor", tl_path, "--video-bitrate", "8M", "--scale", "1",
             "-o", output_path],
            check=True,
        )
    finally:
        os.unlink(tl_path)

    print(f"  Rendered: {output_path} ({get_duration(output_path):.3f}s)")


def _get_video_encoding(video_path):
    """Detect video codec, pixel format, and bitrate for re-encode matching."""
    result = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0",
         "-show_entries", "stream=codec_name,pix_fmt,bit_rate",
         "-of", "json", video_path],
        capture_output=True, text=True,
    )
    info = json.loads(result.stdout)["streams"][0]
    return {
        "codec": info.get("codec_name", "h264"),
        "pix_fmt": info.get("pix_fmt", "yuv420p"),
        "bitrate": info.get("bit_rate", "8000000"),
    }


def step_splice(cut_path, rendered_path, cut_start_sec, cut_end_sec, output_path):
    """Step 4: Splice rendered patch into cut file via filtergraph concat.

    Uses the ffmpeg concat filter (not demuxer) so that segment boundaries
    are re-encoded to sample-accurate positions, avoiding the audio drift
    that -c copy introduces when cutting on mismatched keyframe/audio
    packet boundaries.
    """
    print("Step 4: Splicing...")
    cut_duration = get_duration(cut_path)
    enc = _get_video_encoding(cut_path)

    # Build inputs and filter graph
    inputs = []
    filter_parts = []
    n_segments = 0

    has_before = cut_start_sec > 0.1
    has_after = cut_end_sec < cut_duration - 0.1

    # Input 0: the source file (used for before and/or after segments)
    inputs.extend(["-i", cut_path])
    # Input 1: the rendered patch
    inputs.extend(["-i", rendered_path])

    src_idx = 0
    patch_idx = 1
    next_label = 0

    if has_before:
        label = next_label
        filter_parts.append(
            f"[{src_idx}:v]trim=0:{cut_start_sec},setpts=PTS-STARTPTS[bv{label}];"
            f"[{src_idx}:a]atrim=0:{cut_start_sec},asetpts=PTS-STARTPTS[ba{label}]"
        )
        next_label += 1

    # Patch segment — use the whole rendered file
    patch_label = next_label
    filter_parts.append(
        f"[{patch_idx}:v]setpts=PTS-STARTPTS[bv{patch_label}];"
        f"[{patch_idx}:a]asetpts=PTS-STARTPTS[ba{patch_label}]"
    )
    next_label += 1

    if has_after:
        label = next_label
        filter_parts.append(
            f"[{src_idx}:v]trim={cut_end_sec},setpts=PTS-STARTPTS[bv{label}];"
            f"[{src_idx}:a]atrim={cut_end_sec},asetpts=PTS-STARTPTS[ba{label}]"
        )
        next_label += 1

    n_segments = next_label

    # Concat all segments
    v_labels = "".join(f"[bv{i}]" for i in range(n_segments))
    a_labels = "".join(f"[ba{i}]" for i in range(n_segments))
    filter_parts.append(
        f"{v_labels}{a_labels}concat=n={n_segments}:v=1:a=1[outv][outa]"
    )

    filter_graph = ";".join(filter_parts)

    # Choose encoder: match source codec
    if enc["codec"] in ("h264", "avc"):
        v_enc = ["-c:v", "libx264", "-preset", "medium",
                 "-b:v", enc["bitrate"], "-pix_fmt", enc["pix_fmt"]]
    elif enc["codec"] in ("hevc", "h265"):
        v_enc = ["-c:v", "libx265", "-preset", "medium",
                 "-b:v", enc["bitrate"], "-pix_fmt", enc["pix_fmt"]]
    else:
        v_enc = ["-c:v", "libx264", "-preset", "medium",
                 "-b:v", enc["bitrate"], "-pix_fmt", enc["pix_fmt"]]

    cmd = [
        "ffmpeg", "-y",
        *inputs,
        "-filter_complex", filter_graph,
        "-map", "[outv]", "-map", "[outa]",
        *v_enc,
        "-c:a", "aac", "-b:a", "192k",
        output_path,
    ]

    subprocess.run(cmd, check=True, capture_output=True)

    output_dur = get_duration(output_path)
    cut_dur = get_duration(cut_path)
    diff = abs(output_dur - cut_dur)
    print(f"  Original: {cut_dur:.3f}s  Patched: {output_dur:.3f}s  Diff: {diff:.3f}s")
    print(f"\nDone: {output_path}")


# --- Main ---

def simple_patch(full_path, patch_path, output_path):
    """Simple mode: locate patch in full video via audio, then splice directly."""
    # Step 1: Locate
    offset_sec, patch_duration = step_locate(full_path, patch_path)

    # Step 2: Splice patch directly into full video
    cut_start_sec = offset_sec
    cut_end_sec = offset_sec + patch_duration
    step_splice(full_path, patch_path, cut_start_sec, cut_end_sec, output_path)


def main():
    parser = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("--simple", action="store_true",
                        help="Simple mode: locate and splice, no auto-editor")
    parser.add_argument("positional", nargs="+",
                        help="Simple: <full> <patch>. Timeline: <timeline> <raw> <patch>")
    parser.add_argument("-o", "--output", help="Output file")
    parser.add_argument("--cut", help="Auto-edited video to splice into (timeline mode step 4)")
    parser.add_argument("--step", type=int, choices=[1, 2, 3, 4],
                        help="Stop after step (timeline mode only)")
    args = parser.parse_args()

    if args.simple:
        if len(args.positional) != 2:
            parser.error("Simple mode requires exactly 2 args: <full> <patch>")
        if not args.output:
            parser.error("-o/--output is required for simple mode")
        simple_patch(args.positional[0], args.positional[1], args.output)
        return

    # Timeline mode
    if len(args.positional) != 3:
        parser.error("Timeline mode requires exactly 3 args: <timeline> <raw> <patch>")

    timeline_path, raw_path, patch_path = args.positional
    max_step = args.step or 4

    tl = Timeline.load(timeline_path)

    # Step 1
    offset_sec, patch_duration = step_locate(raw_path, patch_path)
    if max_step == 1:
        return

    # Step 2
    mini_tl, cut_start_sec, cut_end_sec = step_translate(
        tl, patch_path, offset_sec, patch_duration,
    )
    if max_step == 2:
        if args.output:
            mini_tl.save(args.output)
        return

    # Step 3
    if not args.output:
        parser.error("-o/--output is required for step 3+")

    with tempfile.NamedTemporaryFile(suffix=".mp4", delete=False) as f:
        rendered_path = f.name
    if max_step == 3:
        rendered_path = args.output
    step_render(mini_tl, rendered_path)
    if max_step == 3:
        return

    # Step 4
    if not args.cut:
        parser.error("--cut is required for step 4 (splice)")

    try:
        step_splice(args.cut, rendered_path, cut_start_sec, cut_end_sec, args.output)
    finally:
        if rendered_path != args.output and os.path.exists(rendered_path):
            os.unlink(rendered_path)


if __name__ == "__main__":
    main()
