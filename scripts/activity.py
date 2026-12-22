"""Visual activity over time and screen position: every frame of a video, measured per cell of a grid.

The measurements are descriptive; thresholds belong to the queries that read them (`scan` below), so a new question never needs the video decoded again. After the brief in
docs/architecture.md § Frame use (a field of pixel-level change, after ChatGPT's brief of 2026-11-26).

    activity.py extract <video> <out.npz> [--short 360] [--cell 20] [--sigma 0.7]
    activity.py scan <out.npz> [--toward empty|busy|captions] [-n 5] [--sheet out.jpg] [--json [--raw]]
    activity.py heatmap <out.npz> [--sheet out.jpg] [--json]

Per frame i (presentation time t_i), on the frame scaled to a 360 px short side, blurred (sigma 0.7) and in 0-1 RGB:
  delta      mean over channels of |F_i - F_{i-1}|, a pixel field; per cell: delta_mean, delta_max, changed (share
             of pixels over EPSILON). NaN for the first frame: it has nothing before it.
  lag        the same against the frame shown LAGS seconds earlier (the last one at or before t_i - lag): slow
             fades and drifts that adjacent frames miss. NaN until there is that much history.
  detail     mean Sobel gradient magnitude (per channel, averaged), per cell: something is drawn there.
Cells are CELL px squares of the analysis frame; edge cells keep their true pixel counts.

Activity over an interval is total variation: the sum of delta_mean over the transitions in it, per second. So
000111 scores 1 and 010101 scores 5: flicker counts as more than one change.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys

import cv2
import numpy as np

EPSILON = 0.03
LAGS = (0.25, 1.0, 4.0)
SCHEMA = 3  # 2: 0.1 s bins with peaks; 3: edge share per cell
# a pixel is on an edge when its grey level differs from the next pixel's by more than EDGE (of 255): a soft gradient
# moves 1-2 levels a pixel, text and lines 30 or more (frame-use's test, tuned on reference shorts)
EDGE = 14


def probe(video: str) -> tuple[int, int, np.ndarray]:
    """The video's size and every frame's presentation time (seconds from the first shown frame)."""
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", video],
        capture_output=True, text=True,
    ).stdout.strip().split(",")
    if len(out) < 2 or not out[0].isdigit():
        sys.exit(f"activity: no video stream in {video}")
    pts = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time", "-of", "csv=p=0", video],
        capture_output=True, text=True,
    ).stdout.split()
    t = np.sort(np.array([float(p.strip(",")) for p in pts if p.strip(",") not in ("", "N/A")]))
    return int(out[0]), int(out[1]), t - (t[0] if len(t) else 0)


def cell_edges(n: int, cell: int) -> np.ndarray:
    return np.append(np.arange(0, n, cell), n)


def pool(field: np.ndarray, ye: np.ndarray, xe: np.ndarray, how=np.add) -> np.ndarray:
    """Reduce a 2D field to cells (sum or max) by their pixel edges."""
    rows = how.reduceat(field, ye[:-1], axis=0)
    return how.reduceat(rows, xe[:-1], axis=1)


def detail(img: np.ndarray) -> np.ndarray:
    """Mean over channels of the Sobel gradient magnitude, on the whole image (no edges at cell borders)."""
    mags = []
    for c in range(3):
        gx = cv2.Sobel(img[..., c], cv2.CV_32F, 1, 0, ksize=3)
        gy = cv2.Sobel(img[..., c], cv2.CV_32F, 0, 1, ksize=3)
        # /8: a Sobel kernel's weights sum to 8 a side, so a 0-1 step reads 0.5 and a flat field 0
        mags.append(np.sqrt(gx * gx + gy * gy) / 8)
    return np.mean(mags, axis=0)


class Field:
    """The measurements for a sequence of frames, frame by frame (pure: tests feed arrays)."""

    def __init__(self, h: int, w: int, cell: int, sigma: float, keep: bool = True):
        self.keep = keep
        self.ye, self.xe = cell_edges(h, cell), cell_edges(w, cell)
        self.count = np.outer(np.diff(self.ye), np.diff(self.xe)).astype(np.float32)
        self.sigma = sigma
        self.prev: np.ndarray | None = None
        self.history: list[tuple[float, np.ndarray]] = []  # (t, uint8 frame), back to the longest lag
        self.rows: dict[str, list] = {
            k: [] for k in ("t", "delta_mean", "delta_max", "changed", "detail", "edges", "lag", "lag_s")
        }

    def add(self, t: float, rgb8: np.ndarray) -> dict:
        f = rgb8.astype(np.float32) / 255
        if self.sigma > 0:
            f = cv2.GaussianBlur(f, (0, 0), self.sigma)
        gy, gx = len(self.ye) - 1, len(self.xe) - 1
        nan = np.full((gy, gx), np.nan, np.float32)
        if self.prev is None:
            dm, dx, ch = nan, nan, nan
        else:
            d = np.abs(f - self.prev).mean(-1)
            dm = pool(d, self.ye, self.xe) / self.count
            dx = pool(d, self.ye, self.xe, np.maximum)
            ch = pool((d > EPSILON).astype(np.float32), self.ye, self.xe) / self.count
        lag, lag_s = [], []
        for L in LAGS:
            # the frame on screen at t - L: the last one shown at or before it
            past = [h for h in self.history if h[0] <= t - L + 1e-9]
            if not past:
                lag.append(nan)
                lag_s.append(np.nan)
                continue
            pt, p8 = past[-1]
            p = p8.astype(np.float32) / 255
            if self.sigma > 0:
                p = cv2.GaussianBlur(p, (0, 0), self.sigma)
            lag.append(pool(np.abs(f - p).mean(-1), self.ye, self.xe) / self.count)
            lag_s.append(t - pt)
        self.history.append((t, rgb8))
        # keep one frame at or before t - the longest lag, and everything after it
        cut = 0
        while cut + 1 < len(self.history) and self.history[cut + 1][0] <= t - max(LAGS):
            cut += 1
        del self.history[:cut]
        g = rgb8.astype(np.int16).sum(2) // 3
        e = np.zeros(g.shape, bool)
        e[:, 1:] |= np.abs(np.diff(g, axis=1)) > EDGE
        e[1:, :] |= np.abs(np.diff(g, axis=0)) > EDGE
        m = {"t": t, "delta_mean": dm, "delta_max": dx, "changed": ch,
             "detail": pool(detail(f), self.ye, self.xe) / self.count,
             "edges": pool(e.astype(np.float32), self.ye, self.xe) / self.count, "lag": np.stack(lag), "lag_s": lag_s}
        if self.keep:
            for k, v in m.items():
                self.rows[k].append(v)
        self.prev = f
        return m

    def arrays(self) -> dict[str, np.ndarray]:
        out = {k: np.asarray(v, np.float32 if k != "t" else np.float64) for k, v in self.rows.items()}
        out["ye"], out["xe"], out["cell_pixels"] = self.ye, self.xe, self.count
        return out


class Bins:
    """The frame measurements gathered into fixed bins of BIN_S as they stream in, so a long video keeps no frame
    history: change mass (delta_mean) summed at the time of the frame that brings it, its peak kept, and the state
    measures (detail, lag differences) weighted by how long each frame is on screen, split across bins it spans."""

    def __init__(self, duration: float, gy: int, gx: int, bin_s: float = 0.1):
        self.bin_s, self.duration = bin_s, duration
        nb = max(1, int(np.ceil(duration / bin_s - 1e-9)))
        z = lambda *shape: np.zeros(shape, np.float64)
        self.change, self.peak, self.changed = z(nb, gy, gx), z(nb, gy, gx), z(nb, gy, gx)
        self.trans, self.shown = z(nb), z(nb)
        self.detail = z(nb, gy, gx)
        self.edges = z(nb, gy, gx)
        self.lag, self.lag_shown = z(nb, len(LAGS), gy, gx), z(nb, len(LAGS))
        self.pending: dict | None = None

    def _bin(self, t: float) -> int:
        return min(int(t / self.bin_s + 1e-9), len(self.shown) - 1)

    def _hold(self, m: dict, t0: float, t1: float) -> None:
        """Frame m on screen from t0 to t1: its state measures, weighted by time, into the bins it covers."""
        t = t0
        while t < t1 - 1e-9:
            b = self._bin(t)
            end = min(t1, (b + 1) * self.bin_s) if b < len(self.shown) - 1 else t1
            dt = end - t
            self.shown[b] += dt
            self.detail[b] += m["detail"] * dt
            self.edges[b] += m["edges"] * dt
            for k in range(len(LAGS)):
                if not np.isnan(m["lag"][k]).all():
                    self.lag[b, k] += m["lag"][k] * dt
                    self.lag_shown[b, k] += dt
            t = end

    def add(self, m: dict) -> None:
        t = m["t"]
        if self.pending is not None:
            self._hold(self.pending, self.pending["t"], t)
        if not np.isnan(m["delta_mean"]).all():
            b = self._bin(t)
            self.change[b] += m["delta_mean"]
            self.peak[b] = np.maximum(self.peak[b], m["delta_max"])
            self.changed[b] += m["changed"]
            self.trans[b] += 1
        self.pending = m

    def arrays(self) -> dict[str, np.ndarray]:
        if self.pending is not None:
            self._hold(self.pending, self.pending["t"], self.duration)
            self.pending = None
        f32 = lambda a: a.astype(np.float32)
        with np.errstate(invalid="ignore", divide="ignore"):
            return {
                "t": np.arange(len(self.shown)) * self.bin_s,
                "bin_s": np.diff(np.append(np.arange(len(self.shown)) * self.bin_s, self.duration)),
                "shown": self.shown,
                "change": f32(self.change),  # summed delta_mean: change mass in the bin
                "peak": f32(self.peak),
                "changed": f32(self.changed / np.maximum(self.trans, 1)[:, None, None]),
                "transitions": self.trans,
                "detail": f32(self.detail / self.shown[:, None, None]),
                "edges": f32(self.edges / self.shown[:, None, None]),  # share of the cell's pixels on an edge
                "lag": f32(self.lag / self.lag_shown[:, :, None, None]),
            }


def extract(video: str, out: str, short: int = 360, cell: int = 20, sigma: float = 0.7) -> dict:
    w, h, pts = probe(video)
    s = min(1.0, short / min(w, h))  # never upscale
    aw, ah = max(2, round(w * s / 2) * 2), max(2, round(h * s / 2) * 2)
    proc = subprocess.Popen(
        ["ffmpeg", "-v", "error", "-i", video, "-vf", f"scale={aw}:{ah}:flags=area", "-fps_mode", "passthrough",
         "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        stdout=subprocess.PIPE,
    )
    field = Field(ah, aw, cell, sigma, keep=False)
    duration = float(pts[-1] + (np.median(np.diff(pts)) if len(pts) > 1 else 0))
    bins = Bins(duration, len(field.ye) - 1, len(field.xe) - 1)
    size = aw * ah * 3
    i = 0
    while True:
        buf = proc.stdout.read(size)
        if len(buf) < size:
            break
        if i >= len(pts):
            sys.exit(f"activity: {video} decoded more frames ({i + 1}) than it has timestamps ({len(pts)})")
        bins.add(field.add(float(pts[i]), np.frombuffer(buf, np.uint8).reshape(ah, aw, 3)))
        i += 1
    proc.wait()
    if i != len(pts):
        sys.exit(f"activity: {video}: {i} frames decoded, {len(pts)} timestamps; not measuring on guessed times")
    meta = {"schema": SCHEMA, "video": video, "source": [w, h], "analysis": [aw, ah], "cell": cell, "sigma": sigma,
            "epsilon": EPSILON, "lags": list(LAGS), "frames": i, "duration": duration, "bin_s": bins.bin_s}
    np.savez_compressed(out, meta=json.dumps(meta), ye=field.ye, xe=field.xe, cell_pixels=field.count, **bins.arrays())
    return meta


def load(path: str) -> dict:
    z = np.load(path)
    d = {k: z[k] for k in z.files if k != "meta"}
    d["meta"] = json.loads(str(z["meta"]))
    return d


def binned(d: dict, bin_s: float) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """The stored bins gathered into bins of bin_s (a whole number of them): bin starts, their lengths,
    activity[bin, y, x] (change per second) and drawn[bin, y, x]: the time-weighted share of each cell's pixels on an
    edge. Edge share, not mean edge strength: a cell of flat panel with one text stroke averages like plain background,
    but its stroke pixels still count."""
    k = max(1, round(bin_s / d["meta"]["bin_s"]))
    n = len(d["t"])
    idx = np.arange(0, n, k)
    secs = np.add.reduceat(d["bin_s"], idx)
    act = np.add.reduceat(d["change"].astype(np.float64), idx, axis=0) / secs[:, None, None]
    shown = np.add.reduceat(d["shown"], idx)
    det = np.add.reduceat(np.nan_to_num(d["edges"]) * d["shown"][:, None, None], idx, axis=0) / np.maximum(shown, 1e-9)[:, None, None]
    return d["t"][idx], secs, act, det


def appeared(d: dict, bin_s: float, sigma: float = 1.5, share: float = 0.15) -> np.ndarray:
    """Per bin of bin_s, whether something appears in or right beside each cell: video only, from the peak per-pixel
    change. A slide change shifts a plain background's shade (peaks ~0.02); anything drawn arriving moves some pixels
    by more than APPEAR (captions and content peak 0.2-0.8). Then the neighbourhood: a cell also counts when a
    Gaussian-weighted share (sigma in cells) of the cells around it saw something appear, so a thin strip with change
    on both sides is not empty space, while a wide empty area loses only its edge."""
    k = max(1, round(bin_s / d["meta"]["bin_s"]))
    peak = np.maximum.reduceat(d["peak"], np.arange(0, len(d["t"]), k), axis=0)
    hit = (peak >= APPEAR).astype(np.float32)
    near = np.stack([cv2.GaussianBlur(f, (0, 0), sigma, borderType=cv2.BORDER_REPLICATE) for f in hit])
    return (hit > 0) | (near >= share)


APPEAR = 0.1  # per-pixel change (0-1) that means something arrived, not a shade shift
EMPTY_DETAIL = 0.012  # share of a cell's pixels on an edge under which nothing is drawn there (frame-use's EDGE_SHARE)
# a caption row has something appearing in under half its half-seconds (a word holds), so such a cell-bin costs 10 to
# keep a shape from bridging a caption band to reach empty space beyond it
EMPTY_MOVED = 10.0
MIN_AREA = 0.08  # findings smaller than this share of the frame are dropped: too small to matter
MIN_S = 4.0  # nor shorter than this


# --shorts: where the short-video apps draw over the picture. Shorts, TikTok and Reels lay their interface over the
# bottom (handle, caption, sound row, nav), a column of buttons on the right and tabs along the top. Empty space there
# is not wasted (many fill it, and blank there can look odd; fill it with background, not information), so with
# --shorts an empty cell there counts for less: it can still be found, but ranks below open room elsewhere.
#
# None of the apps publishes these zones for ordinary posts. Third-party guides (Adaptly, reap.video, Socialync,
# Moda, bundle.social, Kapwing, Jon Loomer; read 2026-11-26) disagree: on 1080x1920 the bottom is 300-670 px (15-35%),
# the right column 84-150 px (8-14%) over the lower half, the top 50-190 px (3-10%). So the weight is a ramp across
# that spread, not a line. Editing tools only overlay a picture of the interface for the eye (para-f0's
# ui-overlay.py prototype does the same); none weighs analysis by it.
UI_ZONES = {
    "bottom": (0.70, 0.85, 0.3),  # full weight above 70% of the height, ramping to 0.3 at 85% and below
    "right": (0.88, 0.45, 0.85, 0.5),  # x from 88%, y 45-85%: the button column
    "top": (0.06, 0.5),  # the top 6%: the apps' tabs
}


def ui_weights(d: dict) -> np.ndarray:
    """Per cell, how much an empty cell counts with --shorts: 1 in the open, less under the apps' interface."""
    ye, xe = d["ye"] / d["ye"][-1], d["xe"] / d["xe"][-1]
    yc, xc = (ye[:-1] + ye[1:]) / 2, (xe[:-1] + xe[1:]) / 2
    y0, y1, low = UI_ZONES["bottom"]
    wy = 1 - (1 - low) * np.clip((yc - y0) / (y1 - y0), 0, 1)
    wy = np.where(yc < UI_ZONES["top"][0], np.minimum(wy, UI_ZONES["top"][1]), wy)
    out = np.repeat(wy[:, None], len(xc), 1)
    rx, ry0, ry1, rlow = UI_ZONES["right"]
    col = (xc[None, :] >= rx) & (yc[:, None] >= ry0) & (yc[:, None] <= ry1)
    return np.where(col, np.minimum(out, rlow), out)


def draw_ui(dr, width: int, h: int) -> None:
    """The --shorts zones as thin white outlines on a sheet: the bottom ramp's two edges, the button column, the top."""
    y0, y1, _ = UI_ZONES["bottom"]
    rx, ry0, ry1, _ = UI_ZONES["right"]
    line = (255, 255, 255, 170)
    for y in (y0, y1):
        dr.line([0, y * h, width, y * h], fill=line, width=1)
    dr.rectangle([rx * width, ry0 * h, width - 1, ry1 * h], outline=line, width=1)
    dr.line([0, UI_ZONES["top"][0] * h, width, UI_ZONES["top"][0] * h], fill=line, width=1)


def scan(d: dict, n: int = 5, bin_s: float = 0.5, ui: np.ndarray | None = None) -> list[dict]:
    """The n places where the frame stays empty longest, ranked by area x time. Each cell-bin scores +1 when empty
    (nothing appears in or beside it, nothing drawn), -1 when something is drawn there, -EMPTY_MOVED when something
    appears. The seed is the best rectangle over every rectangle of cells and stretch of bins (prefix sums: per
    rectangle, the best stretch is the largest rise of the running sum); the finding is the connected shape of cells
    mostly empty over that stretch. Found shapes are taken out before looking again, so the n do not overlap.
    ui (--shorts, ui_weights): an empty cell-bin scores its weight instead of 1; the costs stay."""
    starts, secs, _, det = binned(d, bin_s)
    T, gy, gx = det.shape
    w = (d["cell_pixels"] / d["cell_pixels"].mean())[None]
    score = np.where(appeared(d, bin_s), -EMPTY_MOVED, np.where(det < EMPTY_DETAIL, 1.0 if ui is None else ui[None], -1.0))
    score = score * w * secs[:, None, None] / bin_s
    ye, xe = d["ye"] / d["ye"][-1], d["xe"] / d["xe"][-1]
    area = d["cell_pixels"] / d["cell_pixels"].sum()
    pairs = [(a, b) for a in range(gx) for b in range(a + 1, gx + 1)]
    xa, xb = np.array([p[0] for p in pairs]), np.array([p[1] for p in pairs])
    found = []
    for _ in range(n):
        rows = np.concatenate([np.zeros((T, 1, gx)), np.cumsum(score, 1)], 1)  # (T, gy+1, gx)
        best = (0.0, None)
        for y0 in range(gy):
            for y1 in range(y0 + 1, gy + 1):
                strip = rows[:, y1] - rows[:, y0]  # (T, gx)
                cx = np.concatenate([np.zeros((T, 1)), np.cumsum(strip, 1)], 1)
                rect = cx[:, xb] - cx[:, xa]  # (T, pairs): each rectangle's score per bin
                P = np.concatenate([np.zeros((1, len(pairs))), np.cumsum(rect, 0)], 0)
                low = np.minimum.accumulate(P[:-1], 0)
                gain = P[1:] - low  # best stretch ending at each bin
                t1, p = np.unravel_index(np.argmax(gain), gain.shape)
                if gain[t1, p] > best[0]:
                    t0 = int(np.argmin(P[: t1 + 1, p]))
                    best = (float(gain[t1, p]), (y0, y1, int(xa[p]), int(xb[p]), t0, int(t1) + 1))
        if best[1] is None:
            break
        y0, y1, x0, x1, t0, t1 = best[1]
        shape = np.zeros((gy, gx), bool)
        shape[y0:y1, x0:x1] = True
        # the rectangle is the seed; the finding is the whole shape it belongs to: every cell mostly empty over the
        # same span that touches it, so a U round the captions is one finding, not three
        good = (score[t0:t1].mean(0) > 0.5 * w[0]).astype(np.uint8)
        _, lab = cv2.connectedComponents(good | shape.astype(np.uint8), connectivity=4)
        shape = np.isin(lab, np.unique(lab[shape]))
        ys, xs = np.nonzero(shape)
        shape_area = float(area[shape].sum())
        plain = det[t0:t1][:, shape].mean(0) < EMPTY_DETAIL
        found.append({
            # ranked by the grown shape, not the seed rectangle: an irregular area's best rectangle is small
            "toward": "empty",
            "score": round(float(score[t0:t1][:, shape].sum()), 1),
            "from": round(float(starts[t0]), 2), "to": round(float(starts[t1 - 1] + secs[t1 - 1]), 2),
            "box": [round(float(xe[xs.min()]), 3), round(float(ye[ys.min()]), 3),
                    round(float(xe[xs.max() + 1]), 3), round(float(ye[ys.max() + 1]), 3)],
            "area": round(shape_area, 3),
            "empty": round(float(area[shape][plain].sum() / shape_area), 2),
            "cells": [[float(ye[y]), float(xe[x]), float(ye[y + 1]), float(xe[x + 1])] for y, x in zip(ys, xs)],
        })
        score[t0:t1][:, shape] = -1e6  # taken: the next finding looks elsewhere
    found.sort(key=lambda f: -f["score"])
    return found


def shade(dr, d: dict, share: np.ndarray, width: int, h: int) -> None:
    """Shade each cell by its band: solid 95%+, medium 80-95%, faint 60-80%, nothing under."""
    ye, xe = d["ye"] / d["ye"][-1], d["xe"] / d["xe"][-1]
    for y, x in zip(*np.nonzero(share >= BANDS[-1][0])):
        alpha = next(al for lo, al, _ in BANDS if share[y, x] >= lo)
        dr.rectangle([xe[x] * width, ye[y] * h, xe[x + 1] * width - 1, ye[y + 1] * h - 1], fill=(60, 140, 255, alpha))


BAND_KEY = "blue: share of the span each cell is empty. solid 95%+, medium 80-95%, faint 60-80%, none under 60%"


def sheet(video: str, d: dict, found: list[dict], out: str, width: int = 360, shorts: bool = False) -> None:
    """One tile per empty finding: the frame halfway through its span, shaded by how empty each cell is over the
    span (blue bands), with its time and the share of the frame empty throughout/mostly under it."""
    from PIL import Image, ImageDraw, ImageFont

    try:
        font = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 15)
    except OSError:
        font = ImageFont.load_default()
    tiles = []
    for i, f in enumerate(found):
        mid = (f["from"] + f["to"]) / 2
        raw = subprocess.run(
            ["ffmpeg", "-v", "error", "-ss", f"{mid:.3f}", "-i", video, "-frames:v", "1", "-vf", f"scale={width}:-2",
             "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True).stdout
        h = len(raw) // (width * 3)
        if not h:
            continue
        img = Image.frombytes("RGB", (width, h), raw[: width * h * 3]).convert("RGBA")
        over = Image.new("RGBA", img.size)
        dr = ImageDraw.Draw(over)
        shade(dr, d, empty_share(d, f["from"], f["to"]), width, h)
        if shorts:
            draw_ui(dr, width, h)
        img = Image.alpha_composite(img, over).convert("RGB")
        tile = Image.new("RGB", (width, h + 58), (24, 24, 24))
        tile.paste(img, (0, 0))
        td = ImageDraw.Draw(tile)
        mark = f["toward"].upper()  # the word, not just the colour
        td.text((6, h + 4), f"{i + 1}. {mark}  {clock(f['from'])}–{clock(f['to'])}  ({f['to'] - f['from']:.1f} s)", fill=(235, 235, 235), font=font)
        fr = f["worst"]["frame"]
        td.text((6, h + 24), f"empty throughout: {fr['throughout']:.0%} of frame · mostly: {fr['mostly']:.0%}",
                fill=(190, 190, 190), font=font)
        tiles.append(tile)
    if not tiles:
        return
    cols = min(len(tiles), 5)
    th = max(t.height for t in tiles)
    rows = (len(tiles) + cols - 1) // cols
    key = True
    key_text = BAND_KEY + ("; white lines: where the apps draw (empty counts less there)" if shorts else "")
    page = Image.new("RGB", (cols * (width + 6), rows * (th + 6) + (30 if key else 0)), (12, 12, 12))
    for i, t in enumerate(tiles):
        page.paste(t, ((i % cols) * (width + 6), (i // cols) * (th + 6)))
    if key:
        ImageDraw.Draw(page).text((8, rows * (th + 6) + 6), key_text, fill=(220, 220, 220), font=font)
    page.save(out, quality=88)


def describe(cells: list) -> str:
    """A shape in words, from its cells: which bands of the frame it spans and whether it fills its box."""
    ys = sorted({round((c[0] + c[2]) / 2, 3) for c in cells})
    box = (max(c[3] for c in cells) - min(c[1] for c in cells)) * (max(c[2] for c in cells) - min(c[0] for c in cells))
    fill = sum((c[2] - c[0]) * (c[3] - c[1]) for c in cells) / box
    band = lambda y: "top" if y < 1 / 3 else "middle" if y < 2 / 3 else "bottom"
    where = sorted({band(y) for y in ys}, key=["top", "middle", "bottom"].index)
    shape = "a rectangle" if fill > 0.9 else "an irregular shape" if fill > 0.6 else "a ragged shape (fills " + f"{fill:.0%} of its box)"
    return f"{shape} in the {' and '.join(where)} of the frame"


def clock(s: float) -> str:
    minutes, seconds = divmod(round(s, 1), 60)  # rounded first: 59.96 is 1:00.0, not 0:60.0
    return f"{int(minutes)}:{seconds:04.1f}"


# How empty a cell must be over a span to matter: 20% empty says little, 80% a lot. The sheets shade these bands
# (solid, medium, faint) and nothing under the lowest; the text and JSON name the regions at each of the top two.
BANDS = ((0.95, 200, "throughout"), (0.8, 130, "mostly"), (0.6, 60, "often"))


def empty_share(d: dict, t0: float = 0.0, t1: float | None = None, bin_s: float = 0.5) -> np.ndarray:
    """Per cell, the share of t0..t1 (default the whole video) it is empty: nothing appears in or beside it and
    nothing is drawn there."""
    starts, secs, _, drawn = binned(d, bin_s)
    empty = ~appeared(d, bin_s) & (drawn < EMPTY_DETAIL)
    end = d["meta"]["duration"] if t1 is None else t1
    span = (starts >= t0 - 1e-6) & (starts < end - 1e-6)
    if not span.any():
        span[np.argmin(np.abs(starts - t0))] = True
    return np.average(empty[span], axis=0, weights=secs[span])


def worst(d: dict, share: np.ndarray) -> dict:
    """What an agent needs from a share grid: how much of the frame sits in each band, and the regions at the top two
    bands (connected cells, largest first), each with its box and a one-line description."""
    area = d["cell_pixels"] / d["cell_pixels"].sum()
    out = {"frame": {name: round(float(area[share >= lo].sum()), 3) for lo, _, name in BANDS}, "regions": []}
    for lo, _, name in BANDS[:2]:
        for r in underused(d, share, lo):
            out["regions"].append({"level": name, "at_least": lo, **{k: v for k, v in r.items() if k != "cells"}})
    return out


def underused(d: dict, share: np.ndarray, at_least: float = 0.5, min_area: float = 0.02) -> list[dict]:
    """The regions empty for at least `at_least` of the span the share is over: connected cells, largest first."""
    area = d["cell_pixels"] / d["cell_pixels"].sum()
    ye, xe = d["ye"] / d["ye"][-1], d["xe"] / d["xe"][-1]
    n, lab = cv2.connectedComponents((share >= at_least).astype(np.uint8), connectivity=4)
    out = []
    for k in range(1, n):
        m = lab == k
        if area[m].sum() < min_area:
            continue
        ys, xs = np.nonzero(m)
        cells = [[float(ye[y]), float(xe[x]), float(ye[y + 1]), float(xe[x + 1])] for y, x in zip(ys, xs)]
        out.append({
            "area": round(float(area[m].sum()), 3),
            "empty_share": round(float(np.average(share[m], weights=area[m])), 2),
            "box": [round(float(xe[xs.min()]), 3), round(float(ye[ys.min()]), 3),
                    round(float(xe[xs.max() + 1]), 3), round(float(ye[ys.max() + 1]), 3)],
            "where": describe(cells),
            "cells": cells,
        })
    return sorted(out, key=lambda r: -r["area"])


def heatmap_image(video: str, d: dict, share: np.ndarray, out: str, width: int = 540, shorts: bool = False) -> None:
    """The share drawn over the average of 30 frames (left) and alone with its numbers (right). Blue: faint is a
    quarter of the video, solid all of it; none under a quarter."""
    from PIL import Image, ImageDraw, ImageFont

    dur = d["meta"]["duration"]
    frames = []
    for t in np.linspace(min(1.0, dur / 4), max(0.0, dur - 1), 30):
        raw = subprocess.run(["ffmpeg", "-v", "error", "-ss", f"{t:.2f}", "-i", video, "-frames:v", "1", "-vf",
                              f"scale={width}:-2", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True).stdout
        h = len(raw) // (width * 3)
        if h:
            frames.append(np.frombuffer(raw[: width * h * 3], np.uint8).reshape(h, width, 3).astype(float))
    if not frames:
        return
    h = frames[0].shape[0]
    bg = Image.fromarray(np.mean([f for f in frames if f.shape[0] == h], 0).astype(np.uint8)).convert("RGBA")
    try:
        small = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 13)
        big = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 17)
    except OSError:
        small = big = ImageFont.load_default()
    ye, xe = d["ye"] / d["ye"][-1], d["xe"] / d["xe"][-1]

    def panel(over_frame: bool):
        base = bg.copy() if over_frame else Image.new("RGBA", bg.size, (20, 20, 28, 255))
        layer = Image.new("RGBA", base.size)
        dr = ImageDraw.Draw(layer)
        shade(dr, d, share, width, h)
        if shorts:
            draw_ui(dr, width, h)
        img = Image.alpha_composite(base, layer)
        if not over_frame:
            dt = ImageDraw.Draw(img)
            for y, x in zip(*np.nonzero(share >= 0.5)):
                if x % 2 == 0 and y % 2 == 0:
                    dt.text((xe[x] * width + 3, ye[y] * h + 3), f"{share[y, x] * 100:.0f}", fill=(255, 255, 255), font=small)
        return img.convert("RGB")

    page = Image.new("RGB", (2 * width + 12, h + 70), (12, 12, 12))
    page.paste(panel(True), (0, 0))
    page.paste(panel(False), (width + 12, 0))
    dr = ImageDraw.Draw(page)
    dr.text((8, h + 10), f"Where the frame stays empty, 0:00–{clock(dur)}: the share of the video each cell is empty",
            fill=(235, 235, 235), font=big)
    dr.text((8, h + 38), BAND_KEY.replace("the span", "the video") + ".  left: over the average frame; right: alone, "
            "% on every other cell", fill=(170, 170, 170), font=small)
    page.save(out, quality=90)


def busy_mask(d: dict, bin_s: float = 0.5) -> tuple[np.ndarray, np.ndarray]:
    """Per half second and cell, whether something new appears there (a pixel moves APPEAR or more; no neighbour
    blend: busy is about the cell itself). Returns the bin starts and the mask."""
    k = max(1, round(bin_s / d["meta"]["bin_s"]))
    idx = np.arange(0, len(d["t"]), k)
    return d["t"][idx], np.maximum.reduceat(d["peak"], idx, axis=0) >= APPEAR


def caption_band(d: dict, busy: np.ndarray) -> tuple[int, int] | None:
    """The caption line, from the video alone: the rows that change far more of the time than the rest (each word
    is new). The busiest row must change at least twice as often as the median row; the band is the rows around it
    changing at least half as often as it. Captions also run the whole video and are a line, not an area, so the
    band must be busy (15%+) in at least 6 of the video's 10 tenths and at most 15% of the frame tall: a screen
    recording busy for one stretch, or a talking head, is not a caption band. None when nothing qualifies."""
    rows = busy.mean(0).mean(1)
    top = int(np.argmax(rows))
    if rows[top] < 2 * np.median(rows) or rows[top] < 0.15:
        return None
    b0 = b1 = top
    while b0 > 0 and rows[b0 - 1] >= 0.5 * rows[top]:
        b0 -= 1
    while b1 < len(rows) - 1 and rows[b1 + 1] >= 0.5 * rows[top]:
        b1 += 1
    if (b1 + 1 - b0) > 0.15 * len(rows):
        return None
    tenths = np.array_split(busy[:, b0: b1 + 1].mean((1, 2)), 10)
    if sum(t.mean() >= 0.15 for t in tenths if len(t)) < 6:
        return None
    return b0, b1 + 1


CAPTION_BUSY = 0.25  # share of the band's surroundings changing: slides read <0.1, a screen recording 0.3-0.6


def caption_moments(d: dict, at_least: float = CAPTION_BUSY, min_s: float = 3.0, bin_s: float = 0.5) -> dict:
    """When the captions sit over moving content: the three rows above the caption band and two below it, and how
    much of them changes each half second, averaged over 2 s. A stretch counts while that holds at `at_least` or
    more for min_s or more; ranked by share x seconds."""
    starts, busy = busy_mask(d, bin_s)
    band = caption_band(d, busy)
    if band is None:
        return {"band": None, "moments": []}
    b0, b1 = band
    area = d["cell_pixels"] / d["cell_pixels"].sum()
    around = np.zeros(busy.shape[1:], bool)
    around[max(0, b0 - 3): b0] = True
    around[b1: b1 + 2] = True
    raw = (busy[:, around] * area[around]).sum(1) / area[around].sum()
    level = np.convolve(raw, np.ones(4) / 4, "same")  # over 2 s: a screen recording changes in bursts
    on = level >= at_least
    moments, i = [], 0
    while i < len(on):
        if not on[i]:
            i += 1
            continue
        j = i
        while j < len(on) and on[j]:
            j += 1
        if (j - i) * bin_s >= min_s:
            moments.append({"toward": "captions", "from": round(float(starts[i]), 2),
                            "to": round(float(min(starts[j - 1] + bin_s, d["meta"]["duration"])), 2),
                            "around_busy": round(float(level[i:j].mean()), 2), "around_peak": round(float(level[i:j].max()), 2),
                            "score": round(float(level[i:j].sum() * bin_s), 2)})
        i = j
    ye = d["ye"] / d["ye"][-1]
    return {"band": [round(float(ye[b0]), 3), round(float(ye[b1]), 3)], "moments": sorted(moments, key=lambda m: -m["score"])}


def busy_moments(d: dict, n: int = 5, min_s: float = 4.0, bin_s: float = 0.5) -> list[dict]:
    """The stretches of min_s where the most of the frame is changing, not overlapping, busiest first."""
    starts, busy = busy_mask(d, bin_s)
    area = d["cell_pixels"] / d["cell_pixels"].sum()
    frac = (busy * area[None]).sum((1, 2))
    win = max(1, int(round(min_s / bin_s)))
    if len(frac) < win:
        return []
    roll = np.convolve(frac, np.ones(win) / win, "valid")
    picks: list[int] = []
    for i in np.argsort(-roll):
        if all(abs(int(i) - j) >= win for j in picks):
            picks.append(int(i))
        if len(picks) == n:
            break
    return [{"toward": "busy", "from": round(float(starts[i]), 2),
             "to": round(float(min(starts[i + win - 1] + bin_s, d["meta"]["duration"])), 2),
             "changing": round(float(roll[i]), 2)} for i in picks]


def busy_share(d: dict, t0: float, t1: float, bin_s: float = 0.5) -> np.ndarray:
    """Per cell, the share of t0..t1 something new appears there."""
    starts, busy = busy_mask(d, bin_s)
    span = (starts >= t0 - 1e-6) & (starts < t1 - 1e-6)
    if not span.any():
        span[np.argmin(np.abs(starts - t0))] = True
    return busy[span].mean(0)


def band_sheet(video: str, d: dict, found: list[dict], out: str, band: list | None = None, width: int = 360) -> None:
    """Busy and caption findings: per tile, the span's busy share in orange bands (BUSY in the caption, not only the
    colour), and the caption band outlined in blue when there is one."""
    from PIL import Image, ImageDraw, ImageFont

    try:
        font = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", 15)
    except OSError:
        font = ImageFont.load_default()
    ye, xe = d["ye"] / d["ye"][-1], d["xe"] / d["xe"][-1]
    tiles = []
    for i, f in enumerate(found):
        raw = subprocess.run(["ffmpeg", "-v", "error", "-ss", f"{(f['from'] + f['to']) / 2:.3f}", "-i", video, "-frames:v", "1",
                              "-vf", f"scale={width}:-2", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True).stdout
        h = len(raw) // (width * 3)
        if not h:
            continue
        img = Image.frombytes("RGB", (width, h), raw[: width * h * 3]).convert("RGBA")
        layer = Image.new("RGBA", img.size)
        dr = ImageDraw.Draw(layer)
        share = busy_share(d, f["from"], f["to"])
        for y, x in zip(*np.nonzero(share >= BANDS[-1][0])):
            alpha = next(al for lo, al, _ in BANDS if share[y, x] >= lo)
            dr.rectangle([xe[x] * width, ye[y] * h, xe[x + 1] * width - 1, ye[y + 1] * h - 1], fill=(255, 150, 40, alpha))
        if band:
            dr.rectangle([1, band[0] * h, width - 2, band[1] * h], outline=(80, 160, 255, 255), width=2)
        img = Image.alpha_composite(img, layer).convert("RGB")
        tile = Image.new("RGB", (width, h + 50), (24, 24, 24))
        tile.paste(img, (0, 0))
        td = ImageDraw.Draw(tile)
        td.text((6, h + 4), f"{i + 1}. {f['toward'].upper()}  {clock(f['from'])}–{clock(f['to'])}  ({f['to'] - f['from']:.1f} s)",
                fill=(235, 235, 235), font=font)
        note = (f"around the captions: {f['around_busy']:.0%} changing (peak {f['around_peak']:.0%})" if "around_busy" in f
                else f"nothing new; moving: {', '.join(f['moving']) or 'nothing'}"[:58] if f["toward"] == "wait"
                else f"{f['changing']:.0%} of the frame changing each half second")
        td.text((6, h + 26), note, fill=(190, 190, 190), font=font)
        tiles.append(tile)
    if not tiles:
        return
    cols = min(len(tiles), 5)
    th = max(t.height for t in tiles)
    rows = (len(tiles) + cols - 1) // cols
    page = Image.new("RGB", (max(cols * (width + 6), 900), rows * (th + 6) + 30), (12, 12, 12))  # wide enough for the key
    for i, t in enumerate(tiles):
        page.paste(t, ((i % cols) * (width + 6), (i // cols) * (th + 6)))
    key = "orange: share of the span something new appears in the cell. solid 95%+, medium 80-95%, faint 60-80%"
    if band:
        key += ";  blue outline: the caption band"
    ImageDraw.Draw(page).text((8, rows * (th + 6) + 6), key, fill=(220, 220, 220), font=font)
    page.save(out, quality=88)


def busy_worst(d: dict, f: dict) -> dict:
    """The regions changing throughout (95%+) and mostly (80%+) of a busy or caption finding's span."""
    share = busy_share(d, f["from"], f["to"])
    area = d["cell_pixels"] / d["cell_pixels"].sum()
    out = {"frame": {name: round(float(area[share >= lo].sum()), 3) for lo, _, name in BANDS}, "regions": []}
    for lo, _, name in BANDS[:2]:
        for r in underused(d, share, lo, min_area=0.01):
            out["regions"].append({"level": name, "at_least": lo, **{k: v for k, v in r.items() if k not in ("cells", "empty_share")},
                                   "busy_share": r["empty_share"]})
    return out


# ---------------------------------------------------------------------------------------------------------------------
# Pace: how long the video makes the viewer wait for something new.
#
# A BEAT is a half second in which something new appears in at least BEAT_SHARE (4%) of the frame, counting only
# cells that were not already changing the half second before, and leaving out the caption band when there is one.
#   - "Something new", not "a lot changes": diagram explainers (Confluent, ByteByteGo) build a picture one arrow or
#     box at a time, 1-5% of the frame per step. A first try counted a beat only when 15% of the frame changed at once;
#     it read those videos as 2-3 minute holds, which they are not to a viewer.
#   - "Not already changing": a talking mouth or a handheld camera changes every half second; that is motion, not
#     news. Fresh change is what the eye reads as a new thing.
#   - Captions are left out because each word is fresh: counted, every captioned video would pass.
# A WAIT is the time between beats.
#
# The profiles below were backed out on 2026-11-26 from reference videos measured with this file (720p downloads and
# the motion-graphics-critique set; the measurements live in the activity cache by picture hash):
#
#   style              videos                                      beat     longest wait  4 s+ waits/min  8 s+/min
#   short              Fireship x3, Vercel x3 (608x1080, 20-60 s)  1-1.5 s  1-4.5 s       0-1             0
#   fast (long-form)   Fireship x2 (5-6 min), Computerphile,       1-1.5 s  6-7 s         0.4-1.7         ~0
#                      Tom Scott (talking head with cut-ins)
#   slow (long-form)   Confluent "Dual Write", ByteByteGo          3.5 s    17-38 s       3.6-4.0         1.6-1.7
#                      "HTTP vs HTTPS" (narration over a building diagram)
#
# The author's own videos were measured too and left out on
# purpose: not all of them are good, and they land between fast and slow (11-14 s holds the fast outside channels do
# not have). Tom Scott's 37 s sign-off shot is left out of the fast range: an ending, not a hold.
#
# Caveats: two videos per long-form style, so the ranges are rough; caption detection (caption_band) misses captions
# on a talking head or over busy content, so references with captions may count caption words as beats, which
# flatters them a little. A flagged wait is a place to look, not a rule: good videos have the odd one.
#
# Profile fields: flag = a wait at least this long is listed; per_min = the most 4 s+ waits per minute the
# references show (more reads as many small pauses even when no single one is long).
PACE = {
    "short": {"flag": 4.5, "per_min": 1.0, "about": "tech shorts (Fireship, Vercel)"},
    "fast": {"flag": 7.5, "per_min": 1.7, "about": "long-form talking head with cut-ins (Fireship, Computerphile, Tom Scott)"},
    "slow": {"flag": 20.0, "per_min": 4.0, "about": "long-form diagram explainers (Confluent, ByteByteGo)"},
}
BEAT_SHARE = 0.04


def pace_profile(d: dict) -> str:
    """short for a vertical video under 3 minutes, else fast."""
    w, h = d["meta"].get("analysis", [16, 9])
    return "short" if h > w and d["meta"]["duration"] < 180 else "fast"


def pace(d: dict, profile: str, bin_s: float = 0.5) -> dict:
    """The waits between beats (see the comment above), the ones at least the profile's flag long with what is still
    moving during them, and how often 4 s+ waits come against the profile."""
    p = PACE[profile]
    starts, busy = busy_mask(d, bin_s)
    area = d["cell_pixels"] / d["cell_pixels"].sum()
    band = caption_band(d, busy)
    keep = np.ones(area.shape, bool)
    if band:
        keep[band[0]: band[1]] = False
    fresh = busy.copy()
    fresh[1:] &= ~busy[:-1]
    news = (fresh * (area * keep)[None]).sum((1, 2))
    dur = d["meta"]["duration"]
    edges = np.r_[-1, np.nonzero(news >= BEAT_SHARE)[0], len(news)]
    spans = [(int(edges[i]) + 1, int(edges[i + 1])) for i in range(len(edges) - 1) if edges[i + 1] - edges[i] > 1]
    lens = np.array([(j - i) * bin_s for i, j in spans]) if spans else np.zeros(1)
    ye = d["ye"] / d["ye"][-1]
    waits = []
    for i, j in spans:
        if (j - i) * bin_s < p["flag"]:
            continue
        share = busy[i:j].mean(0)
        moving = []
        if band:
            cap = (share[band[0]: band[1]] * area[band[0]: band[1]]).sum() / area[band[0]: band[1]].sum()
            if cap >= 0.2:
                moving.append("captions")
        for r in underused(d, share, 0.5, min_area=0.01)[:3]:
            if band and r["box"][1] >= ye[band[0]] - 0.02 and r["box"][3] <= ye[band[1]] + 0.04:
                continue  # the captions again
            x0, y0, x1, y1 = (round(v * 100) for v in r["box"])
            moving.append(f"{r['area']:.0%} of the frame at x {x0}-{x1}%, y {y0}-{y1}%")
        t0, t1 = float(starts[i]), float(min(starts[j - 1] + bin_s, dur))
        waits.append({"toward": "wait", "from": round(t0, 2), "to": round(t1, 2), "seconds": round(t1 - t0, 1),
                      "moving": moving, "beat_near": round((t0 + t1) / 2, 1)})
    waits.sort(key=lambda w: -w["seconds"])
    per_min = float((lens >= 4).sum() / max(dur / 60, 1e-9))
    return {"profile": profile, "about": p["about"], "flag_s": p["flag"], "beat_every": round(float(np.median(lens) + bin_s), 1),
            "longest": round(float(lens.max()), 1), "waits_4s_per_min": round(per_min, 1), "per_min_max": p["per_min"],
            "caption_band": [round(float(ye[band[0]]), 3), round(float(ye[band[1]]), 3)] if band else None, "waits": waits}


def merge(found: list[dict]) -> list[dict]:
    """One moment, one finding: two findings sharing at least half of the longer one's time are the same stretch
    found twice (the top and the bottom of one slide), and each finding's worst regions already cover its whole span.
    Keep the higher-ranked one, widened to both spans and both shapes. A short finding inside a long one stays: it
    is a moment the long one averages away."""
    out: list[dict] = []
    for f in found:
        cells = {tuple(c) for c in f["cells"]}
        for g in out:
            both = min(f["to"], g["to"]) - max(f["from"], g["from"])
            gc = {tuple(c) for c in g["cells"]}
            if f["toward"] == g["toward"] and both >= 0.5 * max(f["to"] - f["from"], g["to"] - g["from"]):
                g["from"], g["to"] = min(f["from"], g["from"]), max(f["to"], g["to"])
                g["cells"] = sorted(gc | cells)
                g["area"] = round(g["area"] + f["area"] * (1 - len(cells & gc) / len(cells)), 3)
                g["box"] = [min(g["box"][0], f["box"][0]), min(g["box"][1], f["box"][1]),
                            max(g["box"][2], f["box"][2]), max(g["box"][3], f["box"][3])]
                break
        else:
            out.append(f)
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    x = sub.add_parser("extract")
    x.add_argument("video")
    x.add_argument("out")
    x.add_argument("--short", type=int, default=360)
    x.add_argument("--cell", type=int, default=20)
    x.add_argument("--sigma", type=float, default=0.7)
    q = sub.add_parser("scan")
    q.add_argument("npz")
    q.add_argument("--toward", choices=["empty", "busy", "captions", "pace"], default="empty")
    q.add_argument("--profile", choices=["auto", *PACE], default="auto", help="--toward pace: which standard")
    q.add_argument("-n", type=int, default=5)
    q.add_argument("--shorts", action="store_true", help="empty under the short apps' interface counts for less")
    q.add_argument("--json", action="store_true")
    q.add_argument("--raw", action="store_true", help="with --json: each finding's share grid, and the grid's edges")
    q.add_argument("--sheet", help="a contact sheet of the findings (needs --video)")
    q.add_argument("--video", help="the video the npz was measured from, for --sheet (default: the one it names)")
    hm = sub.add_parser("heatmap")
    hm.add_argument("npz")
    hm.add_argument("--json", action="store_true")
    hm.add_argument("--shorts", action="store_true", help="outline where the short apps draw")
    hm.add_argument("--sheet", help="the heat map image")
    hm.add_argument("--video", help="the video the npz was measured from (default: the one it names)")
    a = ap.parse_args()
    if a.cmd == "heatmap":
        d = load(a.npz)
        share = empty_share(d)
        regions = underused(d, share, 0.5)
        if a.sheet:
            heatmap_image(a.video or d["meta"]["video"], d, share, a.sheet, shorts=a.shorts)
        if a.json:
            ye, xe = d["ye"] / d["ye"][-1], d["xe"] / d["xe"][-1]
            print(json.dumps({
                "duration": round(d["meta"]["duration"], 2),
                "grid": {"rows": [round(float(v), 4) for v in ye], "cols": [round(float(v), 4) for v in xe]},
                "empty_share": [[round(float(v), 2) for v in row] for row in share],
                "frame_empty": {f"{q:g}": round(float((share >= q).mean()), 3) for q in (0.25, 0.5, 0.75, 0.9)},
                "underused": [{k: v for k, v in r.items() if k != "cells"} for r in regions],
                "at_least": 0.5,
            }))
            return
        print(f"empty share of the frame: {(share >= 0.75).mean():.0%} of it is empty 3/4 of the video or more, "
              f"{(share >= 0.5).mean():.0%} half or more")
        print("underused regions (empty half the video or more), largest first:")
        for i, r in enumerate(regions, 1):
            x0, y0, x1, y1 = (round(v * 100) for v in r["box"])
            print(f"{i}. {r['area']:.0%} of the frame, empty {r['empty_share']:.0%} of the video on average")
            print(f"   {r['where']}, within x {x0}–{x1}%, y {y0}–{y1}%")
        if not regions:
            print("   none")
        return
    if a.cmd == "extract":
        print(json.dumps(extract(a.video, a.out, a.short, a.cell, a.sigma)))
        return
    d = load(a.npz)
    if a.toward == "pace":
        got = pace(d, pace_profile(d) if a.profile == "auto" else a.profile)
        if a.sheet and got["waits"]:
            band_sheet(a.video or d["meta"]["video"], d, got["waits"][: max(a.n, 1) * 2], a.sheet, got["caption_band"])
        if a.json:
            print(json.dumps({"duration": round(d["meta"]["duration"], 2), **got}))
            return
        print(f"pace against {got['profile']}: {got['about']}")
        print(f"   a beat (something new in 4%+ of the frame, captions aside) every {got['beat_every']} s typically; "
              f"longest wait {got['longest']} s")
        busy_note = "more than the references" if got["waits_4s_per_min"] > got["per_min_max"] else "within the references"
        print(f"   waits of 4 s+: {got['waits_4s_per_min']} a minute ({busy_note}: up to {got['per_min_max']:g})")
        if not got["waits"]:
            print(f"no wait of {got['flag_s']:g}+ s")
        else:
            print(f"{len(got['waits'])} wait(s) of {got['flag_s']:g}+ s, longest first:")
        for w in got["waits"]:
            print(f"  {clock(w['from'])}–{clock(w['to'])} ({w['seconds']} s): nothing new appears")
            print(f"     moving: {', '.join(w['moving']) or 'nothing'}")
            print(f"     split it: a beat near {clock(w['beat_near'])} (a cut, a zoom, the next build step)")
        return
    if a.toward in ("busy", "captions"):
        band = None
        if a.toward == "captions":
            got = caption_moments(d)
            band, found = got["band"], got["moments"][: a.n]
        else:
            found = busy_moments(d, a.n)
        for f in found:
            f["worst"] = busy_worst(d, f)
        if a.sheet:
            band_sheet(a.video or d["meta"]["video"], d, found, a.sheet, band)
        if a.json:
            print(json.dumps({"duration": round(d["meta"]["duration"], 2), "caption_band": band,
                              "bands": {n: lo for lo, _, n in BANDS}, "findings": found}))
            return
        if a.toward == "captions":
            if band is None:
                print("no caption band: no rows change much more often than the rest")
                return
            print(f"caption band: y {band[0] * 100:.0f}–{band[1] * 100:.0f}% (the rows that change most)")
            if not found:
                print("no stretch of 3+ s where the area around the captions is busy")
        for i, f in enumerate(found, 1):
            what = (f"around the captions {f['around_busy']:.0%} changing (peak {f['around_peak']:.0%})" if "around_busy" in f
                    else f"{f['changing']:.0%} of the frame changing each half second")
            print(f"{i}. {clock(f['from'])}–{clock(f['to'])} ({f['to'] - f['from']:.1f} s)  {what}")
            fr = f["worst"]["frame"]
            print(f"   busy throughout (95%+): {fr['throughout']:.0%} of the frame; mostly (80%+): {fr['mostly']:.0%}")
            for r in [r for r in f["worst"]["regions"] if r["level"] == "mostly"][:2]:
                rx0, ry0, rx1, ry1 = (round(v * 100) for v in r["box"])
                print(f"     mostly: {r['area']:.0%}, {r['where']}, x {rx0}–{rx1}%, y {ry0}–{ry1}%")
        return
    # look further than n, then keep the n that pass the floors (a small finding can outrank a big one); merged
    # first, so -n counts moments
    ui = ui_weights(d) if a.shorts else None
    found = merge([f for f in scan(d, a.n * 3, ui=ui) if f["area"] >= MIN_AREA and f["to"] - f["from"] >= MIN_S])[: a.n]
    if ui is not None:
        # merge widened spans and shapes: the share under the apps' interface is worked out on the final shape
        area = d["cell_pixels"] / d["cell_pixels"].sum()
        ye, xe = d["ye"] / d["ye"][-1], d["xe"] / d["xe"][-1]
        for f in found:
            mask = np.zeros(ui.shape, bool)
            for cy0, cx0, _, _ in f["cells"]:
                mask[int(np.argmin(np.abs(ye[:-1] - cy0))), int(np.argmin(np.abs(xe[:-1] - cx0)))] = True
            f["under_ui"] = round(float(area[mask & (ui < 1)].sum() / max(area[mask].sum(), 1e-9)), 2)
    for f in found:
        share = empty_share(d, f["from"], f["to"])
        f["worst"] = worst(d, share)
        if a.raw:
            f["empty_share"] = [[round(float(v), 2) for v in row] for row in share]
    if a.sheet:
        sheet(a.video or d["meta"]["video"], d, found, a.sheet, shorts=a.shorts)
    if a.json:
        ye, xe = d["ye"] / d["ye"][-1], d["xe"] / d["xe"][-1]
        out = {"duration": round(d["meta"]["duration"], 2), "bands": {n: lo for lo, _, n in BANDS},
               "findings": [{k: v for k, v in f.items() if k != "cells"} for f in found]}
        if a.raw:
            out["grid"] = {"rows": [round(float(v), 4) for v in ye], "cols": [round(float(v), 4) for v in xe]}
        print(json.dumps(out))
        return
    if not found:
        print(f"no empty region of {MIN_AREA:.0%}+ of the frame for {MIN_S:g}+ s")
        return
    for i, f in enumerate(found, 1):
        x0, y0, x1, y1 = (round(v * 100) for v in f["box"])
        print(f"{i}. {clock(f['from'])}–{clock(f['to'])} ({f['to'] - f['from']:.1f} s)  {f['toward']}, {f['area']:.0%} of the frame")
        print(f"   {describe(f['cells'])}, within x {x0}–{x1}%, y {y0}–{y1}%")
        if f.get("under_ui"):
            print(f"   {f['under_ui']:.0%} of it under the apps' interface: fill with background there, not information")
        if "worst" in f:
            fr = f["worst"]["frame"]
            print(f"   empty throughout (95%+): {fr['throughout']:.0%} of the frame; mostly (80%+): {fr['mostly']:.0%}")
            for r in [r for r in f["worst"]["regions"] if r["level"] == "throughout"][:2]:
                rx0, ry0, rx1, ry1 = (round(v * 100) for v in r["box"])
                print(f"     throughout: {r['area']:.0%}, {r['where']}, x {rx0}–{rx1}%, y {ry0}–{ry1}%")


if __name__ == "__main__":
    main()
