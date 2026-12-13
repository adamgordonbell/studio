#!/usr/bin/env -S uv run --quiet --script
# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = ["torch==2.2.2", "transformers==4.44.2", "numpy<2", "pillow", "opencv-python-headless==4.10.0.84"]
# ///
"""collage-surfaces — where in a recording's room a cut-out could rest (docs/image-collage.md § Cut-outs).

src/tools/collage-surfaces.ts runs it once per recording (cached by the picture's hash); it is not a command.

  collage-surfaces.py --video V --times 1000,9000,17000 --json out.json [--depth on|off] [--debug dbg.png]

1. The room: the per-pixel median of a few frames of the recording (so a hand that waves through one frame is gone),
   at 960 px wide, and its depth (Depth Anything V2 Small, CPU; bigger = nearer). The person is what is well in
   front of the room, grown by 3% of the width, and is left out of everything below.
2. Candidates, each a level run at least 4% of the width long, found as the peaks in y of a vertical derivative
   smoothed along the row over 4% of the width:
   - a shelf's board or a sill: a bar darker or lighter than what is over and under it (the picture's second
     derivative, after CLAHE);
   - a step in depth, nearer going down (the lip of a shelf or a desk, the wall or the back of the shelf over it).
   Without depth (--depth off): bars, and OpenCV Hough lines on Canny edges within 3 degrees of level.
3. Each run is scored by how strong a bar it is, its depth step, the picture's edge along it, how even the depth over
   it is (one wall, not a chair arm coming at the camera) and above all its length (a board runs the shelf's width,
   the tops of the books on it come and go). A run that is further away below than above is dropped (the top of a
   thing coming at the camera); runs on one row that nearly meet are joined, and a weaker run just over or under a
   surer one is dropped.
4. The light: the room's brightness left against right (and top against bottom), off the person; a cast shadow goes
   away from the brighter side, always somewhat down and somewhat to one side (down and right when neither side is
   brighter).
5. The focus: how much softer the room is than the person (`soft`, 0–1), so a cut-out standing in it can be as soft.

Writes {version, width, height, surfaces: [{y, x0, x1, score, gap}], light: {dx, dy}, soft} with every position a
share of the recording's width or height; `gap` is the height up to the next surface over it (null at the top).
"""
import argparse, json, subprocess, sys, time
import numpy as np
import cv2

VERSION = "collage-surfaces@6"
W = 960
LEVEL_DEG = 3.0       # within this of level
MIN_LEN = 0.04        # of the width
ROW_MERGE = 0.012     # lines within this share of the height are one edge
BAND = (0.006, 0.04)  # the band above an edge whose depth should be even, shares of the height
JOIN = 0.05           # runs on one row this close (of the width) are one surface
GAP_SCORE = 0.4      # the shelf over a surface, for its gap, is a run at least this sure
SUPPRESS = 0.03       # a weaker run this close (of the height) over or under a surer one is dropped


def probe(video):
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                          "stream=width,height", "-of", "json", video], capture_output=True, text=True, check=True)
    s = json.loads(out.stdout)["streams"][0]
    return s["width"], s["height"]


def frame_at(video, ms, w, h):
    cmd = ["ffmpeg", "-v", "error", "-ss", f"{max(0, ms / 1000):.3f}", "-i", video, "-frames:v", "1",
           "-vf", f"scale={w}:{h}:flags=area", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]
    raw = subprocess.run(cmd, capture_output=True, check=True).stdout
    if len(raw) < w * h * 3:
        return None
    return np.frombuffer(raw[: w * h * 3], np.uint8).reshape(h, w, 3)


def depth_of(rgb):
    import torch  # noqa: F401
    from PIL import Image
    from transformers import pipeline
    pipe = pipeline("depth-estimation", model="depth-anything/Depth-Anything-V2-Small-hf", device="cpu")
    d = pipe(Image.fromarray(rgb))["predicted_depth"].squeeze().numpy().astype(np.float32)
    h, w = rgb.shape[:2]
    d = cv2.resize(d, (w, h), interpolation=cv2.INTER_CUBIC)
    return (d - d.min()) / max(1e-6, float(d.max() - d.min()))  # bigger = nearer


def lines_of(gray):
    h, w = gray.shape
    soft = cv2.GaussianBlur(gray, (0, 0), 1.2)
    edges = cv2.Canny(soft, 12, 36)
    found = cv2.HoughLinesP(edges, 1, np.pi / 360, threshold=int(0.03 * w), minLineLength=int(MIN_LEN * w),
                            maxLineGap=int(0.012 * w))
    out = []
    for l in (found if found is not None else []):
        x0, y0, x1, y1 = [int(v) for v in l[0]]
        if abs(np.degrees(np.arctan2(y1 - y0, x1 - x0))) > LEVEL_DEG and \
                abs(np.degrees(np.arctan2(y0 - y1, x0 - x1))) > LEVEL_DEG:
            continue
        if x1 < x0:
            x0, y0, x1, y1 = x1, y1, x0, y0
        out.append((x0, x1, (y0 + y1) / 2))
    return out


def merge_lines(lines, h, w):
    """Lines on one row and touching (or nearly) along it become one edge."""
    lines = sorted(lines, key=lambda l: l[2])
    edges = []
    for x0, x1, y in lines:
        for e in edges:
            if abs(e["y"] - y) <= ROW_MERGE * h and x0 <= e["x1"] + 0.02 * w and x1 >= e["x0"] - 0.02 * w:
                n = e["n"]
                e["y"] = (e["y"] * n + y * (x1 - x0)) / (n + (x1 - x0))
                e["n"] = n + (x1 - x0)
                e["x0"], e["x1"] = min(e["x0"], x0), max(e["x1"], x1)
                break
        else:
            edges.append({"x0": x0, "x1": x1, "y": y, "n": x1 - x0})
    return [(e["x0"], e["x1"], e["y"]) for e in edges]


def person_of(depth):
    """The person (and anything as near), from depth: well in front of the room, grown a little."""
    h, w = depth.shape
    room = float(np.median(depth[: h // 3]))
    near = float(np.percentile(depth, 99.5))
    if near - room < 0.25:
        return np.zeros((h, w), bool)
    m = (depth > room + 0.5 * (near - room)).astype(np.uint8)
    m = cv2.dilate(m, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (int(0.03 * w) | 1, int(0.03 * w) | 1)))
    return m > 0


def ridges(signal, h, w, rel=0.18):
    """Level runs where `signal` (a vertical derivative, smoothed along the row) peaks in y: (x0, x1, y) in px."""
    k = max(3, int(0.04 * w))
    sm = cv2.blur(signal, (k, 1))
    top = float(np.percentile(sm, 99.8))
    if top <= 1e-6:
        return []
    up = np.roll(sm, 1, axis=0)
    dn = np.roll(sm, -1, axis=0)
    up2 = np.roll(sm, 2, axis=0)
    dn2 = np.roll(sm, -2, axis=0)
    peak = (sm >= up) & (sm >= dn) & (sm >= up2) & (sm >= dn2) & (sm > rel * top)
    peak[:3] = False
    peak[-3:] = False
    m = cv2.dilate(peak.astype(np.uint8), cv2.getStructuringElement(cv2.MORPH_RECT, (int(0.02 * w) | 1, 3)))
    n, lab, stats, _ = cv2.connectedComponentsWithStats(m, 8)
    out = []
    for i in range(1, n):
        x, y, cw, ch = stats[i][:4]
        if cw < MIN_LEN * w or ch > 0.025 * h:
            continue
        ys, xs = np.nonzero((lab == i) & peak)
        if not len(ys):
            continue
        out.append((int(xs.min()), int(xs.max()), float(np.median(ys))))
    return out


def detect(room, depth):
    """The surfaces of a room picture (RGB, 960 wide) and its depth (bigger = nearer), or None: shares of the frame."""
    h, w = room.shape[:2]
    gray = cv2.cvtColor(room, cv2.COLOR_RGB2GRAY)
    cl = cv2.createCLAHE(clipLimit=3.0, tileGridSize=(8, 8)).apply(gray)
    gy = np.abs(cv2.Sobel(cv2.GaussianBlur(cl, (0, 0), 1.2).astype(np.float32), cv2.CV_32F, 0, 1, ksize=3)) / 255
    k = max(3, int(0.04 * w))
    gys = cv2.blur(gy, (k, 1))
    person = person_of(depth) if depth is not None else np.zeros((h, w), bool)
    # a shelf's board or a sill: a long level bar, darker (or lighter) than what is over and under it
    b = cv2.GaussianBlur(cl.astype(np.float32) / 255, (0, 0), 2.0)
    d2 = cv2.Sobel(b, cv2.CV_32F, 0, 2, ksize=5)
    bar = np.abs(d2)
    bar[person] = 0
    bars = cv2.blur(bar, (k, 1))
    bscale = float(np.percentile(bars, 99.8))
    found = ridges(bar, h, w, rel=0.25)
    dscale = 0.0
    if depth is not None:
        # a surface's edge in depth: nearer below (the lip), further above (the wall, the back of the shelf)
        dy = cv2.Sobel(cv2.GaussianBlur(depth, (0, 0), 1.2), cv2.CV_32F, 0, 1, ksize=3)
        dy[person] = 0
        dys = cv2.blur(np.maximum(dy, 0), (k, 1))
        dscale = float(np.percentile(dys, 99.8))
        found += ridges(np.maximum(dy, 0), h, w)
    else:
        found += merge_lines(lines_of(gray), h, w)
    b0, b1 = max(2, int(BAND[0] * h)), max(int(BAND[0] * h) + 3, int(BAND[1] * h))
    near = lambda m, y, x0, x1, r: float(max(m[min(h - 1, max(0, y + d)), x0:x1].mean() for d in range(-r, r + 1)))
    out = []
    for x0, x1, y in found:
        y = int(round(y))
        if y - b1 < 0 or y + 3 >= h:
            continue
        cols = ~person[y, x0:x1 + 1]
        if cols.mean() < 0.7:
            continue
        # the run off the person, from its first to its last free column
        free = np.nonzero(cols)[0]
        x0, x1 = x0 + int(free[0]), x0 + int(free[-1])
        if x1 - x0 < MIN_LEN * w:
            continue
        strength = near(gys, y, x0, x1, 2)
        board = min(1.0, near(bars, y, x0, x1, 2) / max(1e-6, bscale))
        if depth is not None:
            da = depth[y - b1:y - b0, x0:x1]
            step = min(1.0, near(dys, y, x0, x1, 3) / max(1e-6, dscale))
            # further away below than above: the top of a thing coming at the camera, not a surface
            if float(np.median(depth[y + b0:y + b1, x0:x1]) - np.median(da)) < -0.08:
                continue
            flat = 1 - min(1.0, float(da.std()) / 0.08)
        else:
            above = gray[y - b1:y - b0, x0:x1].astype(np.float32) / 255
            flat = 1 - min(1.0, float(above.std()) / 0.25)
            step = 0.0
        sure = 0.45 * board + 0.3 * step + 0.25 * min(1.0, strength / 0.08)
        # long runs above all: a shelf's board runs the unit's width, the tops of the books on it come and go
        score = sure * min(1.0, (x1 - x0) / (0.15 * w)) ** 1.5 * (0.5 + 0.5 * flat)
        if score < 0.1:
            continue
        out.append({"y": round(y / h, 4), "x0": round(x0 / w, 4), "x1": round(x1 / w, 4), "score": round(score, 3),
                    "board": round(board, 3), "step": round(step, 3), "flat": round(flat, 3)})
    # one edge per row: runs on the same row that overlap or nearly meet (a shelf broken by the books on it) are
    # one, at the surer one's row and score
    out.sort(key=lambda s: -s["score"])
    kept = []
    for s in out:
        o = next((o for o in kept if abs(o["y"] - s["y"]) < ROW_MERGE and o["x0"] < s["x1"] + JOIN
                  and o["x1"] > s["x0"] - JOIN), None)
        if o:
            o["x0"], o["x1"] = min(o["x0"], s["x0"]), max(o["x1"], s["x1"])
            continue
        # a weaker edge just over or under a surer one (the board's other side, a row of books on it) is that one
        if any(abs(o["y"] - s["y"]) < SUPPRESS and min(o["x1"], s["x1"]) - max(o["x0"], s["x0"])
               > 0.5 * (s["x1"] - s["x0"]) for o in kept):
            continue
        kept.append(s)
    # the height up to the next surface over each one (the shelf above: how tall a thing on it can stand)
    for s in kept:
        over = [o["y"] for o in kept if o["y"] < s["y"] - 0.04 and o["x0"] < s["x1"] and o["x1"] > s["x0"]
                and o["score"] >= GAP_SCORE]
        s["gap"] = round(s["y"] - max(over), 4) if over else None
    return kept, person


def light_of(gray, person):
    """Where a cast shadow falls, a unit vector in the picture: away from the brighter side of the room."""
    h, w = gray.shape
    g = gray.astype(np.float32) / 255
    room = ~person
    def mean(sl):
        m = room[sl]
        return float(g[sl][m].mean()) if m.any() else 0.0
    left = mean(np.s_[:, : w // 2])
    right = mean(np.s_[:, w // 2:])
    top = mean(np.s_[: h // 2, :])
    bot = mean(np.s_[h // 2:, :])
    lx = right - left           # > 0: brighter to the right, so the light is from the right
    ly = bot - top              # > 0: brighter below (rare)
    # a cast shadow goes away from the light, and always somewhat down (a room's light is from above)
    # and always a little to one side, or a shadow cut off at the surface would not show
    dx = -lx
    if abs(lx) < 0.02:          # no clear side: down and to the right
        dx = 0.5
    dx = float(np.sign(dx)) * max(0.5, min(1.0, abs(dx) * 5))
    dy = max(0.6, 1 - ly)
    n = float(np.hypot(dx, dy))
    return {"dx": round(dx / n, 3), "dy": round(dy / n, 3), "slope": [round(lx, 3), round(ly, 3)]}


def soft_of(gray, person):
    """How out of focus the room is beside the person: 0 as sharp as the person, 1 far softer. Sharpness is the
    second derivative against the first (a blurred edge is wider, so its curvature is smaller for its slope), which
    a dim room's low contrast does not change."""
    if not person.any() or person.all():
        return 0.0
    g = gray.astype(np.float32) / 255
    lap = np.abs(cv2.Laplacian(g, cv2.CV_32F, ksize=3))
    grad = np.hypot(cv2.Sobel(g, cv2.CV_32F, 1, 0, ksize=3), cv2.Sobel(g, cv2.CV_32F, 0, 1, ksize=3))
    inner = cv2.erode(person.astype(np.uint8), np.ones((15, 15), np.uint8)) > 0
    def sharp(m):
        e = grad[m] > 0.02
        return float(lap[m][e].mean() / max(1e-6, grad[m][e].mean())) if e.sum() > 50 else 0.0
    sp, sr = sharp(inner), sharp(~person)
    if sp <= 0:
        return 0.0
    return round(float(np.clip((1 - sr / sp) / 0.5, 0, 1)), 3)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--video", required=True)
    ap.add_argument("--times", required=True)
    ap.add_argument("--json", required=True)
    ap.add_argument("--depth", default="on")
    ap.add_argument("--debug")
    a = ap.parse_args()
    t0 = time.time()
    vw, vh = probe(a.video)
    w = W
    h = int(round(W * vh / vw / 2) * 2)
    frames = [f for f in (frame_at(a.video, float(t), w, h) for t in a.times.split(",")) if f is not None]
    if not frames:
        print(json.dumps({"error": "no frames"}))
        sys.exit(1)
    room = np.median(np.stack(frames), axis=0).astype(np.uint8)
    gray = cv2.cvtColor(room, cv2.COLOR_RGB2GRAY)
    depth = depth_of(room) if a.depth == "on" else None
    out, person = detect(room, depth)
    # the focus from one frame (the median of several softens whatever moves: the person)
    soft = soft_of(cv2.cvtColor(frames[len(frames) // 2], cv2.COLOR_RGB2GRAY), person)
    # the light from the room alone (the person, lit from the front, says little)
    res = {"version": VERSION, "width": vw, "height": vh, "surfaces": out, "light": light_of(gray, person), "soft": soft,
           "seconds": round(time.time() - t0, 1)}
    with open(a.json, "w") as f:
        json.dump(res, f)
    if a.debug:
        dbg = cv2.cvtColor(room, cv2.COLOR_RGB2BGR)
        for s in out:
            c = (0, 255, 0) if s["score"] > 0.3 else (0, 200, 255)
            cv2.line(dbg, (int(s["x0"] * w), int(s["y"] * h)), (int(s["x1"] * w), int(s["y"] * h)), c, 2)
            cv2.putText(dbg, f'{s["score"]:.2f}', (int(s["x0"] * w), int(s["y"] * h) - 4), cv2.FONT_HERSHEY_SIMPLEX,
                        0.4, c, 1)
        cv2.imwrite(a.debug, dbg)
    print(json.dumps({"surfaces": len(out), "seconds": res["seconds"]}))


if __name__ == "__main__":
    main()
