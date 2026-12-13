#!/usr/bin/env -S uv run --quiet --script
# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = ["torch==2.2.2", "transformers==4.44.2", "numpy<2", "pillow", "opencv-python-headless==4.10.0.84"]
# ///
"""plate-near — a static object nearer than the person (a mic arm), found on a clean plate (docs/parallax.md § Near).

src/tools/plate.ts runs it at compile, once per plate; it is not a command of its own.

  plate-near.py --plate P.png --coverage C.png --mask M.png --far F.png --json J.json
                [--override user-mask.png] [--inpaint auto|gemini|cv] [--inpaint-cmd CMD] [--min-area 0.01]

1. Depth: Depth Anything V2 Small on the plate (relative, bigger = nearer). Only a near/far split is wanted of it.
2. Near objects: the parts of the plate well in front of the room (past halfway from the room's median depth to its
   nearest), each kept when it is
     - at least --min-area of the frame,
     - seen (coverage > 0 over most of it: not something an image model drew where the person sat), and
     - an object, not a wall coming toward the camera: its depth steps down at its edge (a near wall's ramps).
   `--override` is your own mask (white = near), used as it is.
3. The plate with them painted out (`--far`): the room behind them, filled as the plate's holes are (an image model
   asked to remove the near object, aligned and colour-matched; else OpenCV). The near layer is the plate as built,
   through the mask; the room's own picture of the object is covered by `--far` through the mask grown.

Writes the mask and the far plate only when something near is found (or given); the json says which.
"""
import argparse, importlib.util, json, os, sys, time
import numpy as np
import cv2

VERSION = "plate-near@1"
HERE = os.path.dirname(os.path.abspath(__file__))
PROMPT = ("Remove the microphone, its arm and its mount, and any other object at the very front of the picture; fill in "
          "the background behind them. Keep the camera, framing, lighting, colours, focus and every other object "
          "exactly as they are. Same image size.")
STEP = 0.3       # an object's depth falls by at least this part of the room-to-nearest range across its edge
SEEN = 0.8       # and at least this much of it was seen by the plate's samples


def plate_lib():
    spec = importlib.util.spec_from_file_location("parallax_plate", os.path.join(HERE, "parallax-plate.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def depth_of(rgb):
    import torch  # noqa: F401  (transformers' pipeline wants it imported)
    from PIL import Image
    from transformers import pipeline
    pipe = pipeline("depth-estimation", model="depth-anything/Depth-Anything-V2-Small-hf", device="cpu")
    d = pipe(Image.fromarray(rgb))["predicted_depth"].squeeze().numpy().astype(np.float32)
    h, w = rgb.shape[:2]
    d = cv2.resize(d, (w, h), interpolation=cv2.INTER_CUBIC)
    return (d - d.min()) / max(1e-6, float(d.max() - d.min()))


def find_near(d, seen, min_area, log):
    h, w = d.shape
    room = float(np.median(d[seen])) if seen.any() else float(np.median(d))
    top = float(np.percentile(d, 99.5))
    span = top - room
    objects, mask = [], np.zeros((h, w), np.uint8)
    if span < 0.3:
        log(f"near: none (nearest {top:.2f} vs the room's {room:.2f})")
        return mask, objects, {"room": round(room, 3), "nearest": round(top, 3)}
    t = room + 0.5 * span
    cand = (d > t).astype(np.uint8)
    cand = cv2.morphologyEx(cand, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)))
    n, lab, stats, _ = cv2.connectedComponentsWithStats(cand, 8)
    band = max(4, round(0.004 * w))
    for i in range(1, n):
        area = stats[i, cv2.CC_STAT_AREA] / (w * h)
        if area < min_area:
            continue
        comp = (lab == i).astype(np.uint8)
        k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * band + 1, 2 * band + 1))
        inner = comp.astype(bool) & ~cv2.erode(comp, k).astype(bool)
        grown = cv2.dilate(comp, k)
        outer = cv2.dilate(grown, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (4 * band + 1, 4 * band + 1))).astype(bool)
        outer &= ~grown.astype(bool)
        step = (float(np.median(d[inner])) - float(np.median(d[outer]))) / span if outer.any() else 0.0
        seen_frac = float(seen[comp.astype(bool)].mean())
        x, y, bw, bh = (int(v) for v in stats[i, :4])
        o = {"area": round(area, 4), "step": round(step, 2), "seen": round(seen_frac, 2), "box": [x, y, bw, bh]}
        keep = step >= STEP and seen_frac >= SEEN
        log(f"near: {'kept' if keep else 'left in the room'}: {area * 100:.1f}% of the frame at {x},{y} "
            f"{bw}×{bh}, edge step {step:.2f}, seen {seen_frac:.2f}")
        if keep:
            objects.append(o)
            mask[comp.astype(bool)] = 255
    return mask, objects, {"room": round(room, 3), "nearest": round(top, 3), "threshold": round(t, 3)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--plate", required=True)
    ap.add_argument("--coverage")
    ap.add_argument("--mask", required=True)
    ap.add_argument("--far", required=True)
    ap.add_argument("--json", required=True)
    ap.add_argument("--override")
    ap.add_argument("--inpaint", default="auto", choices=["auto", "gemini", "cv"])
    ap.add_argument("--inpaint-cmd", default="")
    ap.add_argument("--min-area", type=float, default=0.01)
    a = ap.parse_args()
    log = lambda s: print(f"  {s}", file=sys.stderr, flush=True)
    t0 = time.time()
    rgb = cv2.cvtColor(cv2.imread(a.plate), cv2.COLOR_BGR2RGB)
    h, w = rgb.shape[:2]
    meta = {"version": VERSION, "size": [w, h]}
    secs = {}
    if a.override:
        m = cv2.imread(a.override, cv2.IMREAD_GRAYSCALE)
        m = cv2.resize(m, (w, h), interpolation=cv2.INTER_LINEAR)
        mask = np.where(m > 127, 255, 0).astype(np.uint8)
        objects = [{"area": round(float((mask > 0).mean()), 4), "override": True}] if mask.any() else []
        meta["how"] = "override"
    else:
        cov = cv2.imread(a.coverage, cv2.IMREAD_GRAYSCALE) if a.coverage and os.path.exists(a.coverage) else None
        seen = cov > 0 if cov is not None else np.ones((h, w), bool)
        t = time.time()
        d = depth_of(rgb)
        secs["depth"] = round(time.time() - t, 1)
        mask, objects, stats = find_near(d, seen, a.min_area, log)
        meta.update(stats)
        meta["how"] = "depth"
    meta["objects"] = objects
    meta["found"] = bool(objects)
    if objects:
        lib = plate_lib()
        # the room behind: a little past the mask (the depth edge is soft, an arm's struts are thin)
        holes = cv2.dilate((mask > 0).astype(np.uint8), lib.disc(0.01 * w)) > 0
        plate = rgb.astype(np.float32)
        plate[holes] = np.nan
        cmd = [a.inpaint_cmd, "--prompt", PROMPT] if a.inpaint_cmd else []
        t = time.time()
        far, how, info = lib.fill_holes(plate, ~holes, rgb, a.inpaint, cmd, log)
        secs["fill"] = round(time.time() - t, 1)
        meta.update({"filled": how, **info, "holes": round(float(holes.mean()), 4)})
        # the mask's edge: soft by a px, as a matte's is
        soft = cv2.GaussianBlur(mask.astype(np.float32), (0, 0), 1.0)
        cv2.imwrite(a.mask, np.clip(soft, 0, 255).astype(np.uint8))
        cv2.imwrite(a.far, cv2.cvtColor(np.clip(far, 0, 255).astype(np.uint8), cv2.COLOR_RGB2BGR))
    secs["total"] = round(time.time() - t0, 1)
    meta["seconds"] = secs
    with open(a.json, "w") as f:
        json.dump(meta, f, indent=1)
        f.write("\n")


if __name__ == "__main__":
    main()
