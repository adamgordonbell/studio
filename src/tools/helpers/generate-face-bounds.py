#!/usr/bin/env python3
"""Detect face bounding boxes and write normalized coordinates to JSON.

Pipeline:
  host.mp4 → MediaPipe FaceDetector (VIDEO mode) → out/face-bounds.json

Samples five frames a second. ffmpeg decodes, picks the samples and scales them to 640 px (the
detector's input is 128 px), in 60 s pieces, a few at a time. Measurements: docs/render-performance.md.
Coordinates are normalized 0-1 relative to frame dimensions.

Usage:
  python src/tools/helpers/generate-face-bounds.py examples/my-video/host.mp4

Output:
  examples/my-video/out/face-bounds.json

Requires:
  pip install mediapipe opencv-python
"""

import argparse
import json
import os
import sys
from pathlib import Path

import cv2

MODEL_URL = "https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/latest/blaze_face_short_range.tflite"
SCRIPT_DIR = Path(__file__).resolve().parent
MODEL_PATH = SCRIPT_DIR / "blaze_face_short_range.tflite"

DEFAULT_SAMPLE_INTERVAL_MS = 200  # 5 samples per second


def ensure_model():
    """Download the blaze face short range model if not present."""
    if MODEL_PATH.exists():
        return
    import urllib.request
    print(f"  downloading model to {MODEL_PATH}...")
    urllib.request.urlretrieve(MODEL_URL, MODEL_PATH)
    print(f"  downloaded ({MODEL_PATH.stat().st_size // 1024}KB)")


def keep_spans(msm: Path, fps: float, total: int, pad: float) -> list[tuple[int, int]]:
    """Frame ranges [a, b) covering the .edits.msm keeps (sourceStartMs-sourceEndMs) + pad, merged."""
    spans = []
    for line in msm.read_text().splitlines():
        line = line.split("#")[0].strip()
        if line:
            a, b = (int(x) for x in line.split("-"))
            spans.append((max(0, int((a / 1000 - pad) * fps)), min(total, int((b / 1000 + pad) * fps) + 1)))
    spans.sort()
    merged: list[list[int]] = []
    for a, b in spans:
        if merged and a <= merged[-1][1] + 3 * fps:
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])
    return [(a, b) for a, b in merged]


DETECT_WIDTH = 640  # the detector's own input is 128 px: 4K frames only cost decode, pipe and resize time
CHUNK_S = 60        # a span is read in pieces this long, WORKERS at a time
# 4K decode already fills a laptop's cores (2, 4 and 12 workers all took 11 s on an M3 Pro); a
# many-core render box has room for more
WORKERS = max(2, min(8, (os.cpu_count() or 4) // 6))


def sampled_frames_in(video_path: Path, a: int, b: int, step: int, fps: float, dw: int, dh: int):
    """(frame_num, rgb at dw x dh) for every sampled frame (frame_num % step == 0) in frames [a, b).
    One exact-seek ffmpeg decode, so the rest of the file is never decoded; ffmpeg scales the picked
    frames down, so no full-size frame crosses the pipe."""
    import subprocess
    import numpy as np
    nbytes = dw * dh * 3
    first = -(-a // step) * step
    if first >= b:
        return
    dec = subprocess.Popen(
        ["ffmpeg", "-v", "error", "-ss", f"{(a - 0.5) / fps:.6f}", "-i", str(video_path),
         "-vf", f"select=not(mod(n+{a}\\,{step})),scale={dw}:{dh}:flags=area", "-fps_mode", "passthrough",
         "-frames:v", str(len(range(first, b, step))), "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], stdout=subprocess.PIPE)
    for f in range(first, b, step):
        buf = dec.stdout.read(nbytes)
        if len(buf) < nbytes:
            break
        yield f, np.frombuffer(buf, np.uint8).reshape(dh, dw, 3)
    dec.stdout.close()
    dec.wait()


def generate_face_bounds(video_path: Path, out_dir: Path, output_name: str | None = None, sample_fps: float | None = None,
                         keep: Path | None = None, pad: float = 2.0) -> Path:
    """Sample video at given fps (default 5 a second), detect faces, write face-bounds.json."""
    from concurrent.futures import ThreadPoolExecutor
    import mediapipe as mp
    from mediapipe.tasks.python import BaseOptions
    from mediapipe.tasks.python.vision import (
        FaceDetector,
        FaceDetectorOptions,
        RunningMode,
    )

    ensure_model()

    cap = cv2.VideoCapture(str(video_path))
    if not cap.isOpened():
        sys.exit(f"Cannot open video: {video_path}")
    fps = cap.get(cv2.CAP_PROP_FPS)
    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    cap.release()
    duration_s = total / fps if fps > 0 else 0

    print(f"  video: {width}x{height} @ {fps:.1f}fps, {duration_s:.1f}s ({total} frames)")

    # Calculate which frames to sample
    interval_ms = int(1000 / sample_fps) if sample_fps else DEFAULT_SAMPLE_INTERVAL_MS
    step = max(1, int(fps * interval_ms / 1000))
    dw = min(width, DETECT_WIDTH)
    dh = max(2, round(height * dw / width / 2) * 2)

    # only the cut: samples inside the keep ranges (+pad), none elsewhere — a mostly-unused take (and a
    # grade-whiten --keep file, black outside the cut) would otherwise be mostly faceless
    spans = [(0, total)]
    if keep is not None:
        spans = keep_spans(keep, fps, total, pad)
        print(f"  keep: {len(spans)} spans, {sum(b - a for a, b in spans) / fps:.0f}s of {duration_s:.0f}s")
    chunk = max(step, int(CHUNK_S * fps) // step * step)
    chunks = [(c, min(c + chunk, b)) for a, b in spans for c in range(a, b, chunk)]

    def detect(span: tuple[int, int]) -> list[dict]:
        # one detector per chunk (they aren't shared across threads); IMAGE mode: each sample stands alone
        detector = FaceDetector.create_from_options(FaceDetectorOptions(
            base_options=BaseOptions(model_asset_path=str(MODEL_PATH)), running_mode=RunningMode.IMAGE,
            min_detection_confidence=0.5))
        out = []
        for frame_num, rgb in sampled_frames_in(video_path, *span, step, fps, dw, dh):
            result = detector.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb))
            out.append({"timeMs": int(frame_num * 1000 / fps), "faces": [
                {"x": round(bb.origin_x / dw, 4), "y": round(bb.origin_y / dh, 4),
                 "width": round(bb.width / dw, 4), "height": round(bb.height / dh, 4)}
                for bb in (d.bounding_box for d in result.detections)]})
        detector.close()
        return out

    with ThreadPoolExecutor(WORKERS) as pool:
        samples = [s for part in pool.map(detect, chunks) for s in part]

    out_path = out_dir / (output_name or "face-bounds.json")
    data = {
        "sampleIntervalMs": interval_ms,
        "samples": samples,
    }
    out_path.write_text(json.dumps(data, indent=2))

    face_count = sum(len(s["faces"]) for s in samples)
    print(f"  {len(samples)} samples, {face_count} face detections")
    print(f"  wrote {out_path}")
    return out_path


def main():
    parser = argparse.ArgumentParser(description="Generate face bounding boxes from video")
    parser.add_argument("video", type=Path, help="Path to host.mp4")
    parser.add_argument("--output", type=str, default=None, help="Output filename (default: face-bounds.json)")
    parser.add_argument("--out-dir", type=Path, default=None, help="Output directory (default: <video_dir>/out)")
    parser.add_argument("--fps", type=float, default=None, help="Sample rate in fps (default: 5)")
    parser.add_argument("--keep", type=Path, default=None, help="an .edits.msm: sample only its keep ranges (+--pad)")
    parser.add_argument("--pad", type=float, default=2.0, help="seconds either side of each keep (default 2)")
    args = parser.parse_args()

    video_path = args.video.resolve()
    if not video_path.exists():
        sys.exit(f"Video not found: {video_path}")

    out_dir = args.out_dir.resolve() if args.out_dir else video_path.parent / "out"
    out_dir.mkdir(exist_ok=True)

    if args.fps:
        print(f"Detecting faces at {args.fps}fps...")
    else:
        print("Detecting faces...")
    generate_face_bounds(video_path, out_dir, output_name=args.output, sample_fps=args.fps,
                         keep=args.keep.resolve() if args.keep else None, pad=args.pad)
    print("Done!")


if __name__ == "__main__":
    main()
