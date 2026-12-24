"""Deck layout check: deck content in the caption lane, and deck content under a hole.

Reads a compiled script's deck track as captured (deck.mp4, which holds the slides alone: no camera, no shots,
no captions, and no <Over> content, which is drawn in its own pass), the holes the slides leave
(deck.regions.json), the clicks (clicks.json) and the composition (where the captions sit, when they are on, and
when the deck is the picture). For each deck state it looks at one frame, just before the next click, when the state has settled, and reports:

  type   text smaller than 1.5% of the frame's height (once per slide) (or --min-text px), from <name>.text.json (studio lint writes it)
  lane   content (text, lines, shapes: anything with edges) in the caption lane while captions are on: the
         captions' region when caption-style pos=region:<id> and the slide shows it, else y= ±6%
  hole   content inside a hole, which the camera or a shot covers, so it never shows in the video

Content is found the way frame-use finds it: edges, so a flat fill or soft gradient is empty. A hole's own edge
is left out (the hole is shrunk a little before looking inside it).

    deck-layout.py <out dir> [--lane TOP,BOTTOM] [--settle 0.25] [--sheet out.jpg] [--json]
"""

import argparse
import json
import os
import subprocess
import sys

import numpy as np

EDGE = 14  # as frame-use
CELL = 12  # px on the 540-wide sample
SHARE = 0.03  # share of a cell's pixels on an edge for the cell to hold content
INSET = 0.08  # a hole is shrunk by this share of its size on each side before looking inside it
# type shorter than this share of the frame's height is too small: 29 px on 9:16 (about 10 pt on a phone), 16 px on
# 1080p. Set on three shorts: their 31-33 px labels read on a phone, the 26-27 px text did not.
MIN_TEXT = 0.015
LANE_HALF = 6.0  # percent of the height either side of the captions' centre, when --lane is not given
SAMPLE_W = 540
SETTLED_MS = 900  # a state shorter than this is still moving (a slide change's crossfade, a hole's morph)


def clock(s: float) -> str:
    minutes, seconds = divmod(round(s, 1), 60)  # rounded first: 59.96 is 1:00.0, not 0:60.0
    return f"{int(minutes)}:{seconds:04.1f}"


def frame_at(video: str, t: float, w: int, h: int) -> np.ndarray:
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-ss", f"{t:.3f}", "-i", video, "-frames:v", "1", "-vf", f"scale={w}:{h}",
         "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        capture_output=True,
    ).stdout
    if len(raw) < w * h * 3:
        return None
    return np.frombuffer(raw[: w * h * 3], np.uint8).reshape(h, w, 3)


def edges(frame: np.ndarray) -> np.ndarray:
    g = frame.astype(np.int16).sum(2) // 3
    e = np.zeros_like(g)
    e[:, 1:] = np.abs(np.diff(g, axis=1))
    e[1:, :] = np.maximum(e[1:, :], np.abs(np.diff(g, axis=0)))
    return e > EDGE


def content_cells(mask: np.ndarray) -> np.ndarray:
    h, w = mask.shape
    gy, gx = h // CELL, w // CELL
    return mask[: gy * CELL, : gx * CELL].reshape(gy, CELL, gx, CELL).mean((1, 3)) > SHARE


def bbox(cells: np.ndarray):
    """The cells' bounding box as fractions of the frame, or None."""
    ys, xs = np.nonzero(cells)
    if not len(ys):
        return None
    gy, gx = cells.shape
    return (xs.min() / gx, ys.min() / gy, (xs.max() + 1) / gx, (ys.max() + 1) / gy)


def round_hole(r) -> bool:
    """A hole drawn as a circle or an ellipse (a border-radius of 40% or more): its box's corners are slide."""
    rad = r.get("r")
    if isinstance(rad, str) and rad.endswith("%"):
        try:
            return float(rad[:-1]) >= 40
        except ValueError:
            return False
    return False


def inner_mask(r, shape):
    """The cells well inside a hole: its box inset by INSET, or for a round hole the ellipse inset the same, so the
    ring a slide draws around a circle and the corners outside it are not counted as hidden."""
    gy, gx = shape
    m = np.zeros(shape, dtype=bool)
    if round_hole(r):
        cy, cx = (np.arange(gy) + 0.5) / gy, (np.arange(gx) + 0.5) / gx
        # a circle loses more to its edge (antialiasing, a ring drawn against it) than a box does
        ry, rx = r["h"] / 2 * (1 - 4 * INSET), r["w"] / 2 * (1 - 4 * INSET)
        dy = (cy[:, None] - (r["y"] + r["h"] / 2)) / ry
        dx = (cx[None, :] - (r["x"] + r["w"] / 2)) / rx
        return dy * dy + dx * dx <= 1
    ix, iy = r["w"] * INSET, r["h"] * INSET
    m[int(np.ceil((r["y"] + iy) * gy)) : int(np.floor((r["y"] + r["h"] - iy) * gy)),
      int(np.ceil((r["x"] + ix) * gx)) : int(np.floor((r["x"] + r["w"] - ix) * gx))] = True
    return m


def regions_at(keys: list, frame: int) -> dict:
    """deck.regions.json holds changes only: the last key at or before the frame."""
    cur = {}
    for k in keys:
        if k["f"] > frame:
            break
        cur = k["regions"]
    return {name: r for name, r in cur.items() if r.get("o", 1) >= 0.5 and r["w"] > 0.02 and r["h"] > 0.02}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("out")
    ap.add_argument("--min-text", type=float, help="smallest type in px (default: 1.5%% of the frame's height)")
    ap.add_argument("--lane", help="TOP,BOTTOM in percent of the height (default: the captions' centre ±6)")
    ap.add_argument("--settle", type=float, default=0.25, help="seconds before the next click to look (or the state's middle)")
    ap.add_argument("--sheet")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()

    comp = json.load(open(os.path.join(a.out, "composition.json")))
    decks = sorted(d for d in os.listdir(a.out) if d.startswith("deck-") and os.path.isdir(os.path.join(a.out, d)))
    if not decks:
        sys.exit("deck-layout: this script has no deck track")
    W, H = comp["width"], comp["height"]
    sw, sh = SAMPLE_W, round(SAMPLE_W * H / W) // 2 * 2

    video_layer = next((l for l in comp["layers"] if l["name"] == "video"), {"entries": []})
    captions = next((l for l in comp["layers"] if l["name"] == "captions"), {"entries": []})["entries"]

    def lane_at(ms, holes):
        """Where the captions are at ms: (top, bottom, left, right) as fractions, and the slide region holding them
        (caption-style pos=region:<id>, while the slide shows it), else None."""
        for e in captions:
            if e["startMs"] <= ms < e["endMs"]:
                if a.lane:
                    top, bottom = (float(v) for v in a.lane.split(","))
                    return (top / 100, bottom / 100, 0.0, 1.0), None
                pos = e["props"].get("pos") or ""
                r = holes.get(pos[len("region:"):]) if pos.startswith("region:") else None
                if r and r.get("o", 1) > 0.5:
                    return (r["y"], r["y"] + r["h"], r["x"], r["x"] + r["w"]), pos[len("region:"):]
                y = e["props"].get("y")
                if y is None:
                    return None, None  # the style's own place: give --lane to check it
                return ((y - LANE_HALF) / 100, (y + LANE_HALF) / 100, 0.0, 1.0), None
        return None, None

    findings, sheet_tiles = [], []
    typed_slides = set()
    for deck in decks:
        d = os.path.join(a.out, deck)
        name = deck[len("deck-"):]  # the deck's VIDEO name: deck-<name>/<name>.mp4
        video = os.path.join(d, f"{name}.mp4")
        if not os.path.exists(video):
            continue
        src_suffix = f"{deck}/{name}.mp4"
        shown = [(e["startMs"], e["endMs"]) for e in video_layer["entries"] if e["props"].get("src", "").endswith(src_suffix)]
        clicks = json.load(open(os.path.join(d, "clicks.json")))
        regions_file = os.path.join(d, f"{name}.regions.json")
        rkeys = json.load(open(regions_file)) if os.path.exists(regions_file) else {"fps": 30, "keys": []}
        fps = rkeys.get("fps", 30)
        text_file = os.path.join(d, f"{name}.text.json")
        text = {}
        if os.path.exists(text_file):
            for st in json.load(open(text_file))["states"]:
                text[f"{st['slide']}:{st['click']}"] = st["runs"]
        min_px = a.min_text or MIN_TEXT * H
        for i, c in enumerate(clicks):
            start = c["atMs"]
            end = clicks[i + 1]["atMs"] if i + 1 < len(clicks) else comp["durationMs"]
            if end - start < SETTLED_MS:
                continue  # over before a slide change's transition is: never seen settled
            # the end of the state, when a slide change's crossfade and a hole's move are over
            t_ms = max(end - a.settle * 1000, (start + end) / 2)
            if not any(s <= t_ms < e for s, e in shown):
                continue  # the deck is not the picture here
            frame = frame_at(video, t_ms / 1000, sw, sh)
            if frame is None:
                continue
            cells = content_cells(edges(frame))
            gy, gx = cells.shape
            holes = regions_at(rkeys["keys"], int(t_ms / 1000 * fps))
            lane, cap_region = lane_at(t_ms, holes)
            # the captions' own region is where the captions go, not a hole a video plays in
            if cap_region:
                holes = {k: v for k, v in holes.items() if k != cap_region}
            hole_mask = np.zeros_like(cells)
            state = f"{c['slide']}:{c['click']}"
            def outer(r, grow=0.0):
                m = np.zeros_like(cells)
                gw, gh = r["w"] * grow, r["h"] * grow
                m[max(int(np.floor((r["y"] - gh) * gy)), 0) : int(np.ceil((r["y"] + r["h"] + gh) * gy)),
                  max(int(np.floor((r["x"] - gw) * gx)), 0) : int(np.ceil((r["x"] + r["w"] + gw) * gx))] = True
                return m

            for r in holes.values():
                hole_mask |= outer(r)
            for name, r in holes.items():
                # another hole inside this one (the head's corner inside a full-frame capture) is not content:
                # its outline and shadow are left out with a margin around it
                others = np.zeros_like(cells)
                for n2, r2 in holes.items():
                    if n2 != name:
                        others |= outer(r2, 0.12)
                inner = inner_mask(r, cells.shape)
                hit = cells & inner & ~others
                b = bbox(hit)
                if b:
                    findings.append({"t": t_ms / 1000, "state": state, "kind": "hole", "hole": name, "box": b,
                                     "cells": int(hit.sum())})
            if lane:
                band = np.zeros_like(cells)
                band[int(np.floor(lane[0] * gy)) : int(np.ceil(lane[1] * gy)),
                     int(np.floor(lane[2] * gx)) : int(np.ceil(lane[3] * gx))] = True
                hit = cells & band & ~hole_mask
                b = bbox(hit)
                if b:
                    findings.append({"t": t_ms / 1000, "state": state, "kind": "lane", "lane": lane, "box": b,
                                     "cells": int(hit.sum())})
            # type too small to read on the frame, outside the holes (text under a hole is reported above)
            def in_hole(run):
                cx, cy = run["x"] + run["w"] / 2, run["y"] + run["h"] / 2
                return any(r["x"] <= cx <= r["x"] + r["w"] and r["y"] <= cy <= r["y"] + r["h"] for r in holes.values())
            small = [r for r in text.get(state, []) if r["px"] < min_px and not in_hole(r)]
            slide = state.split(":")[0]
            if small and slide in typed_slides:
                small = []  # said once per slide: its later clicks show the same type
            if small:
                typed_slides.add(slide)
                smallest = min(small, key=lambda r: r["px"])
                xs = [r["x"] for r in small] + [r["x"] + r["w"] for r in small]
                ys = [r["y"] for r in small] + [r["y"] + r["h"] for r in small]
                findings.append({"t": t_ms / 1000, "state": state, "kind": "type", "px": round(smallest["px"]),
                                 "min": round(min_px), "text": smallest["text"], "runs": len(small),
                                 "box": [min(xs), min(ys), max(xs), max(ys)], "cells": 0})
            if a.sheet and any(f["t"] == t_ms / 1000 for f in findings):
                sheet_tiles.append((t_ms / 1000, state, frame, holes, lane,
                                    [f for f in findings if f["t"] == t_ms / 1000]))

    if a.json:
        print(json.dumps({"findings": findings}))
    else:
        if not findings:
            print("deck layout: nothing in the caption lane or under a hole, no type too small")
        for f in findings:
            x0, y0, x1, y1 = (round(v * 100) for v in f["box"])
            where = f"x {x0}–{x1}%, y {y0}–{y1}%"
            if f["kind"] == "type":
                more = f" and {f['runs'] - 1} more" if f["runs"] > 1 else ""
                print(f"{clock(f['t']):>7}  slide {f['state']:<6} type too small: {f['px']} px \"{f['text']}\"{more}"
                      f" (smallest that reads: {f['min']} px)")
            elif f["kind"] == "lane":
                lt, lb = (round(v * 100) for v in f["lane"][:2])
                print(f"{clock(f['t']):>7}  slide {f['state']:<6} content in the caption lane ({lt}–{lb}%): {where}")
            else:
                print(f"{clock(f['t']):>7}  slide {f['state']:<6} content under the {f['hole']} hole, never seen: {where}"
                      " (draw it in <Over> or move it)")

    if a.sheet and sheet_tiles:
        from PIL import Image, ImageDraw, ImageFont

        try:
            font = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 22)
        except OSError:
            font = ImageFont.load_default()

        tiles = []
        for t, state, frame, holes, lane, fs in sheet_tiles:
            im = Image.fromarray(frame).convert("RGB")
            dr = ImageDraw.Draw(im, "RGBA")
            if lane:
                dr.rectangle([lane[2] * sw, lane[0] * sh, lane[3] * sw, lane[1] * sh], outline=(80, 160, 255, 255), fill=(80, 160, 255, 40), width=2)
            for r in holes.values():
                dr.rectangle([r["x"] * sw, r["y"] * sh, (r["x"] + r["w"]) * sw, (r["y"] + r["h"]) * sh],
                             outline=(255, 255, 255, 200), width=2)
            for f in fs:
                x0, y0, x1, y1 = f["box"]
                dr.rectangle([x0 * sw, y0 * sh, x1 * sw, y1 * sh], outline=(255, 150, 0, 255), width=4)
            label = Image.new("RGB", (sw, 36), (34, 34, 34))
            ImageDraw.Draw(label).text((8, 8), f"{clock(t)}  slide {state}  " + " + ".join(sorted({f['kind'] for f in fs})),
                                       fill=(255, 255, 255), font=font)
            tile = Image.new("RGB", (sw, sh + 36))
            tile.paste(im, (0, 0))
            tile.paste(label, (0, sh))
            tiles.append(tile.resize((sw * 2 // 3, (sh + 36) * 2 // 3)))
        cols = min(len(tiles), 6)
        rows = (len(tiles) + cols - 1) // cols
        tw, th = tiles[0].size
        sheet = Image.new("RGB", (cols * (tw + 6), rows * (th + 6)), (34, 34, 34))
        for i, tile in enumerate(tiles):
            sheet.paste(tile, ((i % cols) * (tw + 6), (i // cols) * (th + 6)))
        sheet.save(a.sheet, quality=88)
        if not a.json:
            print(f"→ {a.sheet}  (blue: caption lane, white: holes, orange: what was found)")


if __name__ == "__main__":
    main()
