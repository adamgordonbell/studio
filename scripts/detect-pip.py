#!/usr/bin/env python3
"""Detect a static PIP (picture-in-picture) region in a screenshare video.

Approach:
  1. Sample N frames spread across the video
  2. Compute per-pixel temporal variance (high variance = PIP webcam region)
  3. Threshold + find the largest stable contour
  4. Output a foreground.webm mask (same format as generate-mask.py)

Usage:
  python scripts/detect-pip.py examples/my-video/short/host.mp4

Output:
  examples/my-video/short/out/pip-bounds.json   (x, y, w, h in 0-1)
  examples/my-video/short/out/foreground.webm   (VP9+alpha mask)
"""

import argparse
import json
import subprocess
import sys
from pathlib import Path

import cv2
import numpy as np


def sample_frames(video_path: Path, n_samples: int = 120) -> tuple[list[np.ndarray], float, int, int]:
    """Grab N evenly-spaced frames from the video."""
    cap = cv2.VideoCapture(str(video_path))
    if not cap.isOpened():
        sys.exit(f"Cannot open video: {video_path}")

    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    fps = cap.get(cv2.CAP_PROP_FPS)
    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))

    indices = np.linspace(0, total - 1, n_samples, dtype=int)
    frames = []
    for idx in indices:
        cap.set(cv2.CAP_PROP_POS_FRAMES, int(idx))
        ok, frame = cap.read()
        if ok:
            frames.append(cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY).astype(np.float32))

    cap.release()
    print(f"  sampled {len(frames)} frames from {total} total")
    return frames, fps, width, height


def compute_motion_consistency(frames: list[np.ndarray]) -> np.ndarray:
    """Per-pixel fraction of frame pairs that show motion. PIP moves every frame; screen doesn't."""
    motion_count = np.zeros_like(frames[0], dtype=np.float32)
    n_pairs = len(frames) - 1
    for i in range(n_pairs):
        diff = np.abs(frames[i + 1] - frames[i])
        motion_count += (diff > 10).astype(np.float32)  # pixel changed by >10 levels
    return motion_count / n_pairs  # 0-1: fraction of pairs with motion


def find_motion_seed(frames: list[np.ndarray]) -> tuple[int, int, int, int]:
    """Find the motion blob (webcam area inside PIP)."""
    consistency = compute_motion_consistency(frames)
    var_norm = (consistency * 255).astype(np.uint8)
    _, binary = cv2.threshold(var_norm, 100, 255, cv2.THRESH_BINARY)
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (15, 15))
    binary = cv2.morphologyEx(binary, cv2.MORPH_CLOSE, kernel)
    binary = cv2.morphologyEx(binary, cv2.MORPH_OPEN, kernel)
    contours, _ = cv2.findContours(binary, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not contours:
        sys.exit("No PIP region detected — no motion found")
    c = max(contours, key=cv2.contourArea)
    return cv2.boundingRect(c)


def detect_pip_via_diff(video_path: Path, width: int, height: int) -> tuple[int, int, int, int] | None:
    """If a .screenstudio project exists alongside the video, diff composite vs screen-only."""
    import glob
    parent = video_path.parent
    projects = glob.glob(str(parent / "*.screenstudio"))
    if not projects:
        return None

    # Look for the screen-only channel
    for proj in projects:
        display = Path(proj) / "recording" / "channel-1-display-0.mp4"
        if display.exists():
            print(f"  found ScreenStudio project, diffing against {display.name}")
            cap_comp = cv2.VideoCapture(str(video_path))
            cap_screen = cv2.VideoCapture(str(display))

            # Sample a frame from the middle
            total = int(cap_comp.get(cv2.CAP_PROP_FRAME_COUNT))
            cap_comp.set(cv2.CAP_PROP_POS_FRAMES, total // 2)
            cap_screen.set(cv2.CAP_PROP_POS_FRAMES, total // 2)

            ok1, frame_comp = cap_comp.read()
            ok2, frame_screen = cap_screen.read()
            cap_comp.release()
            cap_screen.release()

            if not ok1 or not ok2:
                return None

            # Resize screen to match composite if needed
            if frame_screen.shape[:2] != frame_comp.shape[:2]:
                frame_screen = cv2.resize(frame_screen, (width, height))

            diff = cv2.absdiff(
                cv2.cvtColor(frame_comp, cv2.COLOR_BGR2GRAY),
                cv2.cvtColor(frame_screen, cv2.COLOR_BGR2GRAY),
            )
            _, binary = cv2.threshold(diff, 25, 255, cv2.THRESH_BINARY)
            kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (11, 11))
            binary = cv2.morphologyEx(binary, cv2.MORPH_CLOSE, kernel)

            contours, _ = cv2.findContours(binary, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
            if contours:
                c = max(contours, key=cv2.contourArea)
                return cv2.boundingRect(c)
    return None


def detect_pip_region(
    frames: list[np.ndarray], width: int, height: int, video_path: Path,
    padding: float = 0.15,
) -> tuple[int, int, int, int, int]:
    """Find PIP box.

    Strategy:
      1. If .screenstudio project exists, diff composite vs screen-only (exact).
      2. Otherwise, find motion blob and expand by padding factor.

    Returns (x, y, w, h, corner_radius).
    """
    # Try exact diff first
    diff_result = detect_pip_via_diff(video_path, width, height)
    if diff_result is not None:
        x, y, w, h = diff_result
        radius = int(min(w, h) * 0.06)
        print(f"  PIP box (via diff): {w}x{h} at ({x},{y}), radius≈{radius}px")
        return x, y, w, h, radius

    # Fallback: motion blob + padding
    sx, sy, sw, sh = find_motion_seed(frames)
    print(f"  motion seed: {sw}x{sh} at ({sx},{sy})")

    # Expand outward by padding fraction
    pad_x = int(sw * padding)
    pad_y = int(sh * padding)
    x = max(0, sx - pad_x)
    y = max(0, sy - pad_y)
    w = min(width - x, sw + 2 * pad_x)
    h = min(height - y, sh + 2 * pad_y)
    radius = int(min(w, h) * 0.06)

    print(f"  PIP box (motion+{padding:.0%} padding): {w}x{h} at ({x},{y}), radius≈{radius}px")
    return x, y, w, h, radius


def draw_rounded_rect_mask(width: int, height: int, pip_rect: tuple[int, int, int, int, int]) -> np.ndarray:
    """Draw a white rounded-rect on a black image."""
    x, y, w, h, radius = pip_rect
    mask = np.zeros((height, width), dtype=np.uint8)
    r = radius
    cv2.rectangle(mask, (x + r, y), (x + w - r, y + h), 255, -1)
    cv2.rectangle(mask, (x, y + r), (x + w, y + h - r), 255, -1)
    cv2.circle(mask, (x + r, y + r), r, 255, -1)
    cv2.circle(mask, (x + w - r, y + r), r, 255, -1)
    cv2.circle(mask, (x + r, y + h - r), r, 255, -1)
    cv2.circle(mask, (x + w - r, y + h - r), r, 255, -1)
    return mask


def generate_foreground(video_path: Path, out_dir: Path, pip_rect: tuple[int, int, int, int, int]) -> Path:
    """Generate foreground.webm using a static PNG mask — no frame-by-frame Python loop."""
    cap = cv2.VideoCapture(str(video_path))
    width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
    height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    cap.release()

    # Write a single mask PNG
    mask = draw_rounded_rect_mask(width, height, pip_rect)
    mask_path = out_dir / "pip-mask.png"
    cv2.imwrite(str(mask_path), mask)
    print(f"  wrote {mask_path}")

    # Single ffmpeg command: loop the mask image as a video stream, alphamerge
    fg_path = out_dir / "foreground.webm"
    cmd = [
        "ffmpeg", "-y",
        "-i", str(video_path),
        "-loop", "1", "-i", str(mask_path),
        "-filter_complex", "[0][1]alphamerge",
        "-c:v", "libvpx-vp9",
        "-pix_fmt", "yuva420p",
        "-an",
        "-b:v", "2M",
        "-shortest",
        str(fg_path),
    ]
    print(f"  running alphamerge (static mask → foreground.webm)...")
    subprocess.run(cmd, check=True)
    print(f"  wrote {fg_path}")
    return fg_path


def main():
    parser = argparse.ArgumentParser(description="Detect PIP region in screenshare video")
    parser.add_argument("video", type=Path, help="Path to screenshare video")
    parser.add_argument("--mask", action="store_true", help="Also generate foreground.webm mask")
    parser.add_argument("--padding", type=float, default=0.15, help="Padding factor around motion blob (default 0.15)")
    parser.add_argument("--debug", action="store_true", help="Save variance heatmap for inspection")
    args = parser.parse_args()

    video_path = args.video.resolve()
    if not video_path.exists():
        sys.exit(f"Video not found: {video_path}")

    out_dir = video_path.parent / "out"
    out_dir.mkdir(exist_ok=True)

    print("Step 1: Sampling frames...")
    frames, fps, width, height = sample_frames(video_path)

    if args.debug:
        consistency = compute_motion_consistency(frames)
        debug_img = (consistency * 255).astype(np.uint8)
        debug_path = out_dir / "pip-variance.png"
        cv2.imwrite(str(debug_path), debug_img)
        print(f"  debug: wrote motion consistency map to {debug_path}")

    print("Step 2: Detecting PIP region...")
    x, y, w, h, radius = detect_pip_region(frames, width, height, video_path, padding=args.padding)

    bounds = {
        "x": round(x / width, 4),
        "y": round(y / height, 4),
        "width": round(w / width, 4),
        "height": round(h / height, 4),
        "cornerRadius": radius,
        "pixels": {"x": x, "y": y, "width": w, "height": h, "cornerRadius": radius},
    }
    bounds_path = out_dir / "pip-bounds.json"
    bounds_path.write_text(json.dumps(bounds, indent=2))
    print(f"  wrote {bounds_path}")

    if args.mask:
        print("Step 3: Generating foreground.webm...")
        generate_foreground(video_path, out_dir, (x, y, w, h, radius))

    print("Done!")


if __name__ == "__main__":
    main()
