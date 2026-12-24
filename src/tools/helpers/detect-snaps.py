#!/usr/bin/env python3
"""Find expression snaps: jump cuts where the head stays put but the face changes in one frame.

Descript shortens a pause by cutting out its middle; the head barely moves, so face-bounds misses it,
but the expression jumps from one frame to the next and it reads as a glitch. Per frame: the change
inside the face box (from face-bounds.json, else the centre of the frame), duplicate frames dropped
(webcams at 15 fps repeat every other frame), then a snap is one change that is both large against
the real changes around it and isolated (the changes either side are small). A run of big changes
is the head moving, not a cut; a whole-frame brightness shift is a fade, not a cut.

Usage:
  python src/tools/helpers/detect-snaps.py host.mp4 --out snaps.json [--face-bounds face-bounds.json] [--ratio 4]

Output: {"fps": 29.97, "snaps": [{"frame": 904, "timeMs": 30163, "ratio": 5.5}, ...]}
"""

import argparse
import json

import cv2
import numpy as np

W, H = 960, 540
DUP = 0.3  # mean abs change (0-255) below which a frame is a repeat of the last
FADE = 3.0  # whole-frame mean brightness shift that marks a fade or exposure change...
FADE_EDGE = 1.0  # ...and the smaller shift its first and last frames make
FADE_REACH = 4  # real changes either side of a fade frame that count as part of the fade
NEIGHBOURS = 6  # real changes each side to compare against


def face_box(path: str | None) -> tuple[int, int, int, int]:
    """Median face box over the clip, padded, in W×H pixels; the frame centre when there's none."""
    if path:
        try:
            samples = json.load(open(path))["samples"]
            faces = [s["faces"][0] for s in samples if s.get("faces")]
            if faces:
                x, y, w, h = (float(np.median([f[k] for f in faces])) for k in ("x", "y", "width", "height"))
                x0, x1 = max(0, x - w * 0.3), min(1, x + w * 1.3)
                y0, y1 = max(0, y - h * 0.3), min(1, y + h * 1.3)
                return int(x0 * W), int(y0 * H), int(x1 * W), int(y1 * H)
        except (OSError, KeyError, ValueError):
            pass
    return W // 3, H // 8, W * 2 // 3, H * 2 // 3


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("video")
    ap.add_argument("--out", required=True)
    ap.add_argument("--face-bounds")
    ap.add_argument("--ratio", type=float, default=4.0, help="how many times its neighbours a change must be")
    a = ap.parse_args()

    x0, y0, x1, y1 = face_box(a.face_bounds)
    cap = cv2.VideoCapture(a.video)
    fps = cap.get(cv2.CAP_PROP_FPS)
    prev = None
    changes: list[tuple[int, float]] = []  # (frame index, face change) for real (non-repeat) frames
    shifts: list[float] = []  # whole-frame mean brightness shift, per real change
    k = -1
    while True:
        ok, f = cap.read()
        if not ok:
            break
        k += 1
        g = cv2.cvtColor(cv2.resize(f, (W, H)), cv2.COLOR_BGR2GRAY).astype(np.float32)
        if prev is None:
            prev = g
            continue
        d = g - prev
        face = float(np.abs(d[y0:y1, x0:x1]).mean())
        if face < DUP:
            continue  # a repeat: keep comparing against the last real frame
        changes.append((k, face))
        shifts.append(abs(float(d.mean())))
        prev = g

    vals = np.array([c for _, c in changes])
    # a fade or an exposure jump is not a cut: drop its frames and the soft ones at its edges
    fading = np.array(shifts) > FADE
    for i in range(len(vals)):
        near = fading[max(0, i - FADE_REACH) : i + FADE_REACH + 1].any()
        if shifts[i] > FADE_EDGE or (near and shifts[i] > FADE_EDGE / 4):
            vals[i] = 0.0
    snaps = []
    for i, (frame, _) in enumerate(changes):
        c = vals[i]
        nb = np.r_[vals[max(0, i - NEIGHBOURS) : i], vals[i + 1 : i + 1 + NEIGHBOURS]]
        if len(nb) < 4 or c == 0:
            continue
        ratio = c / (float(np.median(nb)) + 0.05)
        before = vals[i - 1] if i > 0 else 0
        after = vals[i + 1] if i + 1 < len(vals) else 0
        if ratio >= a.ratio and max(before, after) < c * 0.5:
            snaps.append({"frame": frame, "timeMs": round(frame / fps * 1000), "ratio": round(ratio, 1)})

    json.dump({"fps": fps, "snaps": snaps}, open(a.out, "w"), indent=1)
    print(f"{len(changes)} real frame changes, {len(snaps)} snap(s)")


if __name__ == "__main__":
    main()
