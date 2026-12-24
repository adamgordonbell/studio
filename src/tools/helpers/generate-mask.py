#!/usr/bin/env python3
"""Generate a foreground-only video (person with transparent background).

Pipeline:
  1. MediaPipe Image Segmenter → grayscale mask frames
  2. Encode mask as mask.mp4
  3. ffmpeg alphamerge: original video + mask → foreground.webm (VP9 + alpha)

Usage:
  python src/tools/helpers/generate-mask.py examples/my-video/host.mp4
  python src/tools/helpers/generate-mask.py host.mp4 --out examples/my-video/out --name wide

Output lands in --out (default: out/ beside the input, following symlinks):
  examples/my-video/out/mask.mp4
  examples/my-video/out/foreground.webm

--name <n> suffixes both files (mask-<n>.mp4, foreground-<n>.webm) so one out dir
can hold a mask per video.

Requires:
  pip install mediapipe opencv-python
  Model auto-downloads on first run to src/tools/helpers/selfie_segmenter.tflite
"""

import argparse
import subprocess
import sys
import urllib.request
from pathlib import Path

import cv2
import numpy as np

MODEL_URL = "https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite"
SCRIPT_DIR = Path(__file__).resolve().parent
MODEL_PATH = SCRIPT_DIR / "selfie_segmenter.tflite"


def ensure_model():
    """Download the selfie segmenter model if not present."""
    if MODEL_PATH.exists():
        return
    print(f"  downloading model to {MODEL_PATH}...")
    urllib.request.urlretrieve(MODEL_URL, MODEL_PATH)
    print(f"  downloaded ({MODEL_PATH.stat().st_size // 1024}KB)")


def generate_mask_video(video_path: Path, mask_path: Path) -> Path:
    """Read video, run selfie segmentation, write a grayscale mask video to mask_path."""
    from mediapipe.tasks.python import BaseOptions
    from mediapipe.tasks.python.vision import (
        ImageSegmenter,
        ImageSegmenterOptions,
        RunningMode,
    )
    import mediapipe as mp

    ensure_model()

    options = ImageSegmenterOptions(
        base_options=BaseOptions(model_asset_path=str(MODEL_PATH)),
        running_mode=RunningMode.VIDEO,
        output_confidence_masks=True,
        output_category_mask=False,
    )
    segmenter = ImageSegmenter.create_from_options(options)

    cap = cv2.VideoCapture(str(video_path))
    if not cap.isOpened():
        sys.exit(f"Cannot open video: {video_path}")

    fps = cap.get(cv2.CAP_PROP_FPS)
    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))

    fourcc = cv2.VideoWriter_fourcc(*"mp4v")
    writer = cv2.VideoWriter(str(mask_path), fourcc, fps, (width, height), False)

    frame_num = 0
    while True:
        ok, frame = cap.read()
        if not ok:
            break

        rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
        mp_image = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
        timestamp_ms = int(frame_num * 1000 / fps)
        result = segmenter.segment_for_video(mp_image, timestamp_ms)

        # confidence_masks[0] is the person mask (float 0..1)
        confidence = result.confidence_masks[0].numpy_view()
        mask = (confidence > 0.5).astype(np.uint8) * 255
        writer.write(mask)

        frame_num += 1
        if frame_num % 100 == 0:
            print(f"  mask: {frame_num}/{total}")

    cap.release()
    writer.release()
    segmenter.close()
    print(f"  wrote {mask_path} ({frame_num} frames)")
    return mask_path


def alphamerge(video_path: Path, mask_path: Path, fg_path: Path) -> Path:
    """Merge original video with mask into a VP9+alpha foreground video at fg_path."""
    cmd = [
        "ffmpeg", "-y",
        "-i", str(video_path),
        "-i", str(mask_path),
        "-filter_complex", "[0][1]alphamerge",
        "-c:v", "libvpx-vp9",
        "-pix_fmt", "yuva420p",
        "-an",
        "-b:v", "2M",
        str(fg_path),
    ]
    print(f"  running: {' '.join(cmd)}")
    subprocess.run(cmd, check=True)
    print(f"  wrote {fg_path}")
    return fg_path


def main():
    parser = argparse.ArgumentParser(description="Generate foreground mask video")
    parser.add_argument("video", type=Path, help="Path to host.mp4")
    parser.add_argument(
        "--out",
        type=Path,
        help="Directory for mask/foreground (default: out/ beside the video's real file)",
    )
    parser.add_argument(
        "--name",
        help="Video name: writes mask-<name>.mp4 and foreground-<name>.webm instead of the bare names",
    )
    args = parser.parse_args()

    video_path = args.video.resolve()
    if not video_path.exists():
        sys.exit(f"Video not found: {video_path}")

    out_dir = args.out if args.out is not None else video_path.parent / "out"
    out_dir.mkdir(parents=True, exist_ok=True)
    suffix = f"-{args.name}" if args.name else ""
    mask_path = out_dir / f"mask{suffix}.mp4"
    fg_path = out_dir / f"foreground{suffix}.webm"

    print("Step 1: Generating segmentation mask...")
    generate_mask_video(video_path, mask_path)

    print(f"Step 2: Alpha-merging to {fg_path.name}...")
    alphamerge(video_path, mask_path, fg_path)

    print("Done!")


if __name__ == "__main__":
    main()
