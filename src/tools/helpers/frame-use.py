#!/usr/bin/env python3
"""How much of the frame a video uses, how often its picture changes, and where there is room.

It reads only the frames, so it works on any video file: a Studio render, or someone else's short.

Use. Each sampled frame is cut into square cells (9 across the short side). A cell is empty when almost none of
its pixels sit on an edge: a flat fill, a soft gradient, a blank panel inside a screen capture. The share of
cells that are not empty is the frame's use.

Change. Each cell is reduced to one average colour, and a second counts as a change when over 4% of the cells
differ from the second before: a cut, a click, a new row, the view moving. A head talking in place barely
registers. With --head (where the head is over time, from a Studio composition) the head's cells are left out
of the change measure while it is a picture-in-picture, and a stretch where the head fills the frame is given a
longer hold before it is reported (a face holds attention longer than a card).

It reports:
  sparse     stretches under --min in use, labelled moving / slow / still by how often they change
  holds      stretches with no change for --hold seconds (--head-hold where the head fills the frame)
  look       the least interesting moments, worst first: use, marked down the longer nothing has changed
  place      with --place W,H (percent of the frame): where a box of that size sits over the least content, as
             one spot for the whole video and as a plan that moves only when another spot is clearly emptier

Usage:
  frame-use.py VIDEO [--every 1.0] [--min 0.55] [--hold 6] [--head-hold 12] [--head head.json]
               [--place W,H]... [--keep-out X,Y,W,H]... [--sheet out.jpg] [--json]

  --head      JSON list of {"t": seconds, "x","y","w","h": fractions of the frame}, the head's box from t on
  --place     may repeat; a name can lead it (captions=84,12), and the only spots allowed can follow it as
              top left corners in percent (captions=78,12@11,12;11,44;11,72). It prints the best single spot for
              the whole video with the stretches where that spot sits over content, and a moving plan
  --keep-out  a box no placement may touch (fractions of the frame); a portrait frame keeps its lower right
              clear by default, where a shorts player draws its buttons
"""
import argparse
import json
import subprocess
import sys

import numpy as np

EDGE = 14        # a soft gradient moves 1-2 levels a pixel; text and lines, 30 or more
EDGE_SHARE = 0.012
COLOUR = 9       # a cell's average colour moved
EVENT = 0.04     # share of cells that makes a second a change
CUT = 0.25       # share of cells, against a stretch's first frame, that makes a new picture


def clock(s: float) -> str:
    minutes, seconds = divmod(round(s, 1), 60)  # rounded first: 59.96 is 1:00.0, not 0:60.0
    return f"{int(minutes)}:{seconds:04.1f}"


def read_frames(video: str, every: float, width: int):
    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", video],
        capture_output=True, text=True,
    ).stdout.strip().split(",")
    if len(probe) < 2 or not probe[0].isdigit():
        sys.exit(f"frame-use: no video stream in {video}")
    w, h = int(probe[0]), int(probe[1])
    cells_x, cells_y = (9, round(9 * h / w)) if h >= w else (round(9 * w / h), 9)
    cell = width // max(cells_x, cells_y) if h < w else width // cells_x
    fw, fh = cells_x * cell, cells_y * cell
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", video, "-vf", f"fps=1/{every},scale={fw}:{fh}", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        capture_output=True,
    ).stdout
    frames = np.frombuffer(raw, np.uint8).reshape(-1, fh, fw, 3)
    if len(frames) < 2:
        sys.exit(f"frame-use: {video} is shorter than two samples at --every {every}")
    return frames, cells_x, cells_y, cell, (w, h)


def used_cells(frame, gx, gy, c):
    g = frame.astype(np.int16).sum(2) // 3
    e = np.zeros_like(g)
    e[:, 1:] = np.abs(np.diff(g, axis=1))
    e[1:, :] = np.maximum(e[1:, :], np.abs(np.diff(g, axis=0)))
    return (e > EDGE).reshape(gy, c, gx, c).mean((1, 3)) > EDGE_SHARE


def bands(u):
    gy, gx = u.shape
    rows, cols = u.mean(1), u.mean(0)

    def run(v):
        n = 0
        for x in v:
            if x > 0.15:
                break
            n += 1
        return n

    out = []
    for name, n, tot in (("top", run(rows), gy), ("bottom", run(rows[::-1]), gy), ("left", run(cols), gx), ("right", run(cols[::-1]), gx)):
        if n / tot >= 0.2:
            out.append(name)
    return out


def box_cells(box, gx, gy):
    """Grid mask of the cells a fractional box touches."""
    m = np.zeros((gy, gx), bool)
    x0, y0 = int(np.floor(box[0] * gx + 1e-6)), int(np.floor(box[1] * gy + 1e-6))
    x1, y1 = int(np.ceil((box[0] + box[2]) * gx - 1e-6)), int(np.ceil((box[1] + box[3]) * gy - 1e-6))
    m[max(y0, 0) : min(y1, gy), max(x0, 0) : min(x1, gx)] = True
    return m


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("video")
    ap.add_argument("--every", type=float, default=1.0)
    ap.add_argument("--min", type=float, default=0.55)
    ap.add_argument("--hold", type=float, default=6)
    ap.add_argument("--head-hold", type=float, default=12)
    ap.add_argument("--head")
    ap.add_argument("--place", action="append", default=[])
    ap.add_argument("--keep-out", action="append", default=[])
    ap.add_argument("--sheet")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()

    frames, gx, gy, c, (vw, vh) = read_frames(a.video, a.every, 270)
    n = len(frames)
    t = [i * a.every for i in range(n)]
    used = np.array([used_cells(f, gx, gy, c) for f in frames])           # n, gy, gx
    use = used.mean((1, 2))
    mean = frames.astype(np.int16).reshape(n, gy, c, gx, c, 3).mean((2, 4))

    # where the head is, per sample: a mask while it is a picture-in-picture, a flag while it fills the frame
    head_mask = np.zeros((n, gy, gx), bool)
    head_full = np.zeros(n, bool)
    head_box = [None] * n
    if a.head:
        keys = sorted(json.load(open(a.head)), key=lambda k: k["t"])
        for i in range(n):
            # the box in force through the whole sample second: a morph in progress counts as both its ends
            now = [k for k in keys if k["t"] <= t[i] + a.every]
            if not now:
                continue
            k = now[-1]
            if k.get("w", 0) <= 0 or k.get("h", 0) <= 0:
                continue
            if k["w"] * k["h"] >= 0.5:
                head_full[i] = True
            else:
                head_box[i] = (k["x"], k["y"], k["w"], k["h"])
                head_mask[i] = box_cells(head_box[i], gx, gy)

    def moved(i, j):
        keep = ~(head_mask[i] | head_mask[j])
        if keep.sum() == 0:
            return 0.0
        return float(((np.abs(mean[i] - mean[j]).max(2) > COLOUR) & keep).sum() / keep.sum())

    step = [0.0] + [moved(i - 1, i) for i in range(1, n)]

    # stretches of one picture: until over a quarter of the cells differ from the stretch's first frame
    cuts = [0]
    for i in range(1, n):
        if moved(cuts[-1], i) > CUT:
            cuts.append(i)
    pictures = [(cuts[k], (cuts[k + 1] if k + 1 < len(cuts) else n) - 1) for k in range(len(cuts))]

    def pace(i, j):
        k = sum(1 for x in range(i, j + 1) if step[x] > EVENT)
        return (j - i + 1) * a.every / k if k else None

    def word(p):
        return "still" if p is None or p > 5 else "slow" if p > 3 else "moving"

    sparse = []
    i = 0
    while i < n:
        if use[i] < a.min:
            j = i
            while j + 1 < n and use[j + 1] < a.min:
                j += 1
            if j > i:
                p = pace(i, j)
                sides = sorted({b for k in range(i, j + 1) for b in bands(used[k])})
                sparse.append({"fromS": t[i], "toS": t[j] + a.every, "use": round(float(use[i : j + 1].mean()), 3), "pace": word(p),
                               "secondsPerChange": None if p is None else round(p, 1), "empty": sides,
                               "head": bool(head_full[i : j + 1].mean() > 0.5)})
            i = j + 1
        else:
            i += 1

    holds = []
    i = 1
    while i < n:
        if step[i] <= EVENT:
            j = i
            while j + 1 < n and step[j + 1] <= EVENT:
                j += 1
            length = (j - i + 2) * a.every
            is_head = bool(head_full[i - 1 : j + 1].mean() > 0.5)
            if length >= (a.head_hold if is_head else a.hold):
                holds.append({"fromS": t[i - 1], "toS": t[j] + a.every, "seconds": length, "use": round(float(use[i - 1 : j + 1].mean()), 3), "head": is_head})
            i = j + 1
        else:
            i += 1

    since = [0.0] * n
    for k in range(1, n):
        since[k] = 0.0 if step[k] > EVENT else since[k - 1] + a.every
    score = [float(use[k]) * (1 - 0.4 * min(since[k], 6) / 6) * (1.25 if head_full[k] else 1) for k in range(n)]
    look = []
    for k in sorted(range(n), key=lambda k: score[k]):
        if all(abs(k - o) * a.every >= 4 for o in look):
            look.append(k)
        if len(look) == 10:
            break
    look_out = [{"atS": t[k], "use": round(float(use[k]), 3), "sinceChangeS": since[k], "head": bool(head_full[k])} for k in look]

    # placements: for each picture, the spot of the asked size that covers the least content through all of it
    keep_out = [tuple(float(v) for v in k.split(",")) for k in a.keep_out]
    if vh > vw and not a.keep_out:
        keep_out = [(0.8, 0.55, 0.2, 0.35), (0.0, 0.88, 1.0, 0.12)]     # a shorts player's buttons, and its title
    blocked = np.zeros((gy, gx), bool)
    for k in keep_out:
        blocked |= box_cells(k, gx, gy)
    # what a placed box must not cover: content, and the head. Where the head fills the frame every cell has
    # edges (the room behind it), so content there is the head and shoulders: the upper 58% of the frame
    content = used | head_mask
    upper = np.zeros((gy, gx), bool)
    upper[: int(np.ceil(0.58 * gy))] = True
    content[head_full] = upper
    placements = {}
    for spec in a.place:
        name, _, rest = spec.rpartition("=")
        size, _, at = rest.partition("@")
        pw, ph = (float(v) / 100 for v in size.split(","))
        name = name or f"{round(pw * 100)}x{round(ph * 100)}"
        cw, ch = max(1, round(pw * gx)), max(1, round(ph * gy))
        if at:                                                       # only these spots: x,y;x,y (percent, top left)
            spots = [(min(gx - cw, round(float(q.split(",")[0]) / 100 * gx)), min(gy - ch, round(float(q.split(",")[1]) / 100 * gy))) for q in at.split(";")]
        else:
            spots = [(x, y) for y in range(gy - ch + 1) for x in range(gx - cw + 1)]
        spots = [(x, y) for (x, y) in spots if not blocked[y : y + ch, x : x + cw].any()]

        def cover(i, j, x, y):                                       # share of the box over content, frames i..j; the head counts
            return float(content[i : j + 1, y : y + ch, x : x + cw].mean())

        # one spot for the whole video, and how it does picture by picture
        fixed = min(spots, key=lambda q: cover(0, n - 1, *q)) if spots else None
        moves, prev = [], None
        for (i, j) in pictures:
            if not spots:
                break
            best = min(spots, key=lambda q: cover(i, j, *q))
            cov = cover(i, j, *best)
            if prev is not None:                                     # stay put unless the new spot is clearly emptier,
                stay = cover(i, j, *prev)                            # and never move for a picture under 4 s
                if stay <= cov + 0.15 or ((j - i + 1) * a.every < 4 and stay < 0.5):
                    best, cov = prev, stay
            entry = {"fromS": t[i], "toS": t[j] + a.every, "x": round(best[0] / gx, 3), "y": round(best[1] / gy, 3), "covers": round(cov, 3)}
            if moves and (moves[-1]["x"], moves[-1]["y"]) == (entry["x"], entry["y"]):
                last = moves[-1]
                span, add = last["toS"] - last["fromS"], entry["toS"] - entry["fromS"]
                last["covers"] = round((last["covers"] * span + cov * add) / (span + add), 3)
                last["toS"] = entry["toS"]
            else:
                moves.append(entry)
            prev = best
        bad = []
        if fixed:
            for (i, j) in pictures:
                cov = cover(i, j, *fixed)
                if cov > 0.3:
                    if bad and abs(bad[-1]["toS"] - t[i]) < 1e-6:
                        bad[-1]["toS"] = t[j] + a.every
                        bad[-1]["covers"] = max(bad[-1]["covers"], round(cov, 3))
                    else:
                        bad.append({"fromS": t[i], "toS": t[j] + a.every, "covers": round(cov, 3)})
        placements[name] = {
            "w": round(cw / gx, 3), "h": round(ch / gy, 3),
            "fixed": None if not fixed else {"x": round(fixed[0] / gx, 3), "y": round(fixed[1] / gy, 3), "covers": round(cover(0, n - 1, *fixed), 3), "overContent": bad},
            "moving": moves,
            "movingCovers": round(sum(m["covers"] * (m["toS"] - m["fromS"]) for m in moves) / (n * a.every), 3) if moves else None,
        }

    result = {
        "video": a.video, "size": [vw, vh], "grid": [gx, gy], "seconds": n * a.every, "use": round(float(use.mean()), 3),
        "pictures": len(pictures), "secondsPerPicture": round(n * a.every / len(pictures), 1),
        "changes": sum(1 for s in step if s > EVENT), "sparse": sparse, "holds": holds, "look": look_out, "placements": placements,
    }

    if a.sheet:
        from PIL import Image, ImageDraw

        picked = sorted(look)
        fw, fh = gx * c, gy * c
        sheet = Image.new("RGB", (len(picked) * (fw + 6), fh + 26), "white")
        for k, idx in enumerate(picked):
            im = Image.fromarray(frames[idx])
            d = ImageDraw.Draw(im, "RGBA")
            for y in range(gy):
                for x in range(gx):
                    if not used[idx, y, x]:
                        d.rectangle([x * c, y * c, x * c + c - 1, y * c + c - 1], fill=(255, 150, 0, 70))
                        d.line([x * c, y * c + c - 1, x * c + c - 1, y * c], fill=(255, 150, 0, 230), width=1)
            if head_box[idx]:
                b = head_box[idx]
                d.rectangle([b[0] * fw, b[1] * fh, (b[0] + b[2]) * fw, (b[1] + b[3]) * fh], outline=(60, 140, 255, 255), width=2)
            for name, pl in placements.items():
                for m in pl["moving"]:
                    if m["fromS"] <= t[idx] < m["toS"]:
                        d.rectangle([m["x"] * fw, m["y"] * fh, (m["x"] + pl["w"]) * fw - 1, (m["y"] + pl["h"]) * fh - 1], outline=(255, 255, 255, 255), width=2)
                        d.text((m["x"] * fw + 4, m["y"] * fh + 3), name, fill=(255, 255, 255, 255))
            sheet.paste(im, (k * (fw + 6), 26))
            ImageDraw.Draw(sheet).text((k * (fw + 6) + 4, 7), f"{clock(t[idx])}  {round(100 * use[idx])}% used", fill="black")
        sheet.save(a.sheet, quality=88)
        result["sheet"] = a.sheet

    if a.json:
        print(json.dumps(result))
        return

    print(f"{result['seconds']:.0f} s, {vw}x{vh}, {gx}x{gy} cells. In use on average: {100 * result['use']:.0f}% of the frame. "
          f"A new picture every {result['secondsPerPicture']} s, {result['changes']} changes in all.")
    print(f"\nsparse stretches (under {round(100 * a.min)}% in use). Sparse and still is the problem; sparse and moving reads fine:")
    for s in sparse:
        p = "no change" if s["secondsPerChange"] is None else f"a change every {s['secondsPerChange']} s"
        print(f"  {clock(s['fromS']):>6} - {clock(s['toS']):>6}   {100 * s['use']:3.0f}% used   {s['pace']:6} ({p}){'   head' if s['head'] else ''}   empty: {', '.join(s['empty']) or 'scattered'}")
    if not sparse:
        print("  none")
    print(f"\nholds: nothing changing for {a.hold:g} s or more ({a.head_hold:g} s where the head fills the frame)")
    for h in holds:
        print(f"  {clock(h['fromS']):>6} - {clock(h['toS']):>6}   {h['seconds']:4.0f} s   {100 * h['use']:3.0f}% used{'   head' if h['head'] else ''}")
    if not holds:
        print("  none")
    print("\nlook at these first (least in the frame, longest unchanged):")
    for k in look_out:
        print(f"  {clock(k['atS']):>6}   {100 * k['use']:3.0f}% used, {k['sinceChangeS']:.0f} s since a change{'   head' if k['head'] else ''}")
    for name, pl in placements.items():
        print(f"\nroom for {name} ({round(100 * pl['w'])}% x {round(100 * pl['h'])}% of the frame; positions are its top left corner):")
        f = pl["fixed"]
        if not f:
            print("  no allowed spot")
            continue
        print(f"  one spot for the whole video: x {100 * f['x']:.0f}%  y {100 * f['y']:.0f}%, over content {100 * f['covers']:.0f}% of the time-area")
        for b in f["overContent"]:
            print(f"      over content there: {clock(b['fromS']):>6} - {clock(b['toS']):>6}   {100 * b['covers']:3.0f}%")
        print(f"  moving ({len(pl['moving'])} spots, over content {100 * pl['movingCovers']:.0f}%):")
        for m in pl["moving"]:
            print(f"      {clock(m['fromS']):>6} - {clock(m['toS']):>6}   x {100 * m['x']:3.0f}%  y {100 * m['y']:3.0f}%   over content {100 * m['covers']:3.0f}%")
    if a.sheet:
        print(f"\nsheet: {a.sheet}")


if __name__ == "__main__":
    main()
