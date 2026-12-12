#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "pillow", "scipy"]
# ///
"""Check a draw list against Remotion: composite a few frames the slow, obvious way and compare.

  scripts/compositor-validate.py --drawlist C.jsonl --public-dir <project> --ref <remotion mp4 | frame folder>
                                 --frames 2400,2485,2605 --out <dir> [--snap] [--src-offset N]

The draw list is the JSONL from `tsx src/compositor/cli.ts` (src/compositor/types.ts). For each asked frame
(absolute composition frame numbers) this reads every op's source frame with ffmpeg (by frame index, RGB through
the file's own matrix and range, VP9 alpha through libvpx), then with numpy/PIL: grade → resample crop to dst →
rounded-rect clip → layer blur → opacity → over. No GPU, no speed: it is the reference implementation of the draw
list's meaning, to show the list is right before anyone builds a fast compositor on it.

The Remotion frame is frame (n − header.fromFrame) of --ref. Reports SSIM (All, RGB planes) and PSNR per frame via
ffmpeg's filters, and writes <out>/f<n>-crude.png, f<n>-ref.png and f<n>-sheet.png (ref | crude | diff × 8).

--snap: snap the dst of an op with no motion (no layer blur, opacity 1) to whole pixels. Off by default: against
Remotion's frames the fractional position fits better (a region box at x = 1.3 px is drawn there, not at 1).
--src-offset N: read source frame srcFrame + N for non-30fps sources (to test the frame-pick rule).
--nudge dx,dy: shift every op but the full-frame video and over pass (to probe sub-pixel placement).
--exact-colour: keep 10-bit sources at 10 bits and the grade in float. The default matches Remotion: 10-bit
Y'CbCr cut to 8 bits before the matrix, and the grade's result rounded down.
"""
import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter

IMG = {".png", ".jpg", ".jpeg"}
# --nudge dx,dy: move every op that is not the full-frame video or over pass by this much (to probe pixel snapping)
NUDGE = (0.0, 0.0)
# --exact-colour: keep a 10-bit source at 10 bits and the grade in float (what a compositor would naturally do)
TEN_BIT_EXACT = False
GRADE_FLOAT = False


def run(cmd: list[str]) -> subprocess.CompletedProcess:
    r = subprocess.run(cmd, capture_output=True)
    if r.returncode != 0:
        sys.exit(f"{' '.join(cmd[:6])}… failed:\n{r.stderr.decode()[-1500:]}")
    return r


def stream_info(path: Path) -> dict:
    out = run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
               "stream=width,height,color_space,color_range,pix_fmt,avg_frame_rate", "-of", "json", str(path)]).stdout
    return json.loads(out)["streams"][0]


def read_source_frame(path: Path, index: int, fps: float, alpha: bool) -> np.ndarray:
    """Frame `index` of a CFR file as float RGBA 0..1 (straight alpha)."""
    info = stream_info(path)
    w, h = info["width"], info["height"]
    # the matrix and range the file is tagged with; untagged HD is taken as BT.709 limited, as Chrome does
    matrix = {"bt709": "bt709", "bt470bg": "bt601", "smpte170m": "bt601"}.get(info.get("color_space", ""), "bt709")
    rng = "pc" if info.get("color_range") == "pc" or info.get("pix_fmt", "").startswith("yuvj") else "tv"
    pix = "rgba" if alpha else "rgb24"
    # -ss before -i decodes from the keyframe before and drops frames earlier than the time: half a frame before
    # the one we want, so its own timestamp is the first at or after it
    ss = max(0.0, (index - 0.5) / fps)
    to_rgb = f"scale=in_color_matrix={matrix}:in_range={rng}:out_range=pc:flags=bilinear+accurate_rnd+full_chroma_int,format={pix}"
    seek = ["ffmpeg", "-v", "error", "-nostdin", *(["-c:v", "libvpx-vp9"] if alpha else []), "-ss", f"{ss:.6f}", "-i", str(path), "-frames:v", "1"]
    m10 = re.match(r"yuv(420|422|444)p10", info.get("pix_fmt", ""))
    if m10 and not TEN_BIT_EXACT:
        # A 10-bit file: Remotion's frames match the 10-bit Y'CbCr values cut to 8 bits (>> 2), not rounded, before
        # the matrix (measured on the temporal proxy: rounding leaves the picture ~1 level too bright, R and B more)
        fmt8 = f"yuv{m10.group(1)}p"
        raw10 = run([*seek, "-f", "rawvideo", "-pix_fmt", f"{fmt8}10le", "-"]).stdout
        raw8 = (np.frombuffer(raw10, np.uint16) >> 2).astype(np.uint8).tobytes()
        r8 = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-f", "rawvideo", "-pix_fmt", fmt8, "-s", f"{w}x{h}", "-i", "-",
                             "-frames:v", "1", "-vf", to_rgb, "-f", "rawvideo", "-pix_fmt", pix, "-"], input=raw8, capture_output=True)
        if r8.returncode != 0:
            sys.exit(r8.stderr.decode()[-800:])
        raw = r8.stdout
    else:
        raw = run([*seek, "-vf", to_rgb, "-f", "rawvideo", "-pix_fmt", pix, "-"]).stdout
    n = 4 if alpha else 3
    if len(raw) != w * h * n:
        sys.exit(f"{path} frame {index}: got {len(raw)} bytes, wanted {w * h * n}")
    a = np.frombuffer(raw, np.uint8).reshape(h, w, n).astype(np.float32) / 255
    if not alpha:
        a = np.concatenate([a, np.ones((h, w, 1), np.float32)], axis=2)
    return a


def grade(rgba: np.ndarray, g: dict) -> np.ndarray:
    """out = (in × gain − black) × scale + 6 on 8-bit values, clipped (renderer/grade.tsx)."""
    out = rgba.copy()
    v = out[..., :3] * 255
    v = (v * np.array(g["gain"], np.float32) - g["black"]) * g["scale"] + 6
    # the SVG filter's result lands on whole levels rounded down (measured: floor fits Remotion's frames, round is
    # half a level bright)
    out[..., :3] = np.clip(v if GRADE_FLOAT else np.floor(v + 1e-4), 0, 255) / 255
    return out


def resample(src: np.ndarray, crop: dict, dst: dict, W: int, H: int) -> np.ndarray:
    """The crop of `src` drawn at dst on a W×H transparent canvas, premultiplied float RGBA."""
    out = np.zeros((H, W, 4), np.float32)
    x0, y0 = int(np.floor(dst["x"])), int(np.floor(dst["y"]))
    x1, y1 = int(np.ceil(dst["x"] + dst["w"])), int(np.ceil(dst["y"] + dst["h"]))
    # the whole-pixel box around dst, and the (slightly larger) crop that maps onto it
    kx, ky = crop["w"] / dst["w"], crop["h"] / dst["h"]
    box = (crop["x"] + (x0 - dst["x"]) * kx, crop["y"] + (y0 - dst["y"]) * ky,
           crop["x"] + (x1 - dst["x"]) * kx, crop["y"] + (y1 - dst["y"]) * ky)
    bw, bh = x1 - x0, y1 - y0
    if bw <= 0 or bh <= 0:
        return out
    pm = src.copy()
    pm[..., :3] *= pm[..., 3:4]
    sh, sw = src.shape[:2]
    identity = bw == sw and bh == sh and all(abs(a - b) < 1e-6 for a, b in zip(box, (0, 0, sw, sh)))
    if identity:
        piece = pm
    else:
        # PIL's resize is a proper (antialiased) bilinear over a float box; edge pixels repeat outside the picture
        pad = int(np.ceil(max(kx, ky))) + 1
        pm = np.pad(pm, ((pad, pad), (pad, pad), (0, 0)), mode="edge")
        box = tuple(v + pad for v in box)
        chans = [Image.fromarray(pm[..., c]).resize((bw, bh), Image.BILINEAR, box=box) for c in range(4)]
        piece = np.stack([np.asarray(c) for c in chans], axis=2)
    cx0, cy0, cx1, cy1 = max(0, x0), max(0, y0), min(W, x1), min(H, y1)
    if cx1 > cx0 and cy1 > cy0:
        out[cy0:cy1, cx0:cx1] = piece[cy0 - y0:cy1 - y0, cx0 - x0:cx1 - x0]
    return out


def rounded_mask(dst: dict, rx: float, ry: float, W: int, H: int, ss: int = 4) -> np.ndarray:
    """Coverage 0..1 of the rounded rect dst (elliptical corners), supersampled ss×."""
    mask = np.zeros((H, W), np.float32)
    x0, y0 = max(0, int(np.floor(dst["x"]))), max(0, int(np.floor(dst["y"])))
    x1, y1 = min(W, int(np.ceil(dst["x"] + dst["w"]))), min(H, int(np.ceil(dst["y"] + dst["h"])))
    if x1 <= x0 or y1 <= y0:
        return mask
    xs = (np.arange((x1 - x0) * ss) + 0.5) / ss + x0
    ys = (np.arange((y1 - y0) * ss) + 0.5) / ss + y0
    X, Y = np.meshgrid(xs, ys)
    l, t, r, b = dst["x"], dst["y"], dst["x"] + dst["w"], dst["y"] + dst["h"]
    inside = (X >= l) & (X < r) & (Y >= t) & (Y < b)
    if rx > 0 and ry > 0:
        # distance into the corner zones, normalised by the radii: outside the ellipse there is outside the box
        dx = np.maximum(np.maximum(l + rx - X, X - (r - rx)), 0) / rx
        dy = np.maximum(np.maximum(t + ry - Y, Y - (b - ry)), 0) / ry
        inside &= (dx * dx + dy * dy) <= 1
    cov = inside.reshape(y1 - y0, ss, x1 - x0, ss).mean(axis=(1, 3))
    mask[y0:y1, x0:x1] = cov
    return mask


def parse_color(c: str) -> tuple[float, float, float]:
    c = c.strip()
    if c.startswith("#"):
        h = c[1:]
        if len(h) == 3:
            h = "".join(ch * 2 for ch in h)
        return tuple(int(h[i:i + 2], 16) / 255 for i in (0, 2, 4))
    m = re.match(r"rgba?\(([^)]+)\)", c)
    if m:
        p = [float(x) for x in m.group(1).split(",")[:3]]
        return (p[0] / 255, p[1] / 255, p[2] / 255)
    return (0, 0, 0)


def composite(header: dict, dl: dict, public: Path, snap: bool, src_offset: int, cache: dict) -> np.ndarray:
    W, H = header["width"], header["height"]
    canvas = np.empty((H, W, 3), np.float32)
    canvas[:] = parse_color(header["background"])
    pending_group = None  # (group id, accumulated premultiplied layer, blur)
    notes = []

    def flush(group):
        nonlocal canvas
        _gid, layer, blur = group
        layer = gaussian_filter(layer, sigma=(blur["sigmaY"], blur["sigmaX"], 0), mode="constant")
        canvas = layer[..., :3] + canvas * (1 - layer[..., 3:4])

    for op in dl["ops"]:
        info = header["sources"][op["src"]]
        idx = op["srcFrame"] + (src_offset if abs(info["fps"] - header["fps"]) > 1e-6 else 0)
        key = (op["src"], idx)
        if key not in cache:
            cache[key] = read_source_frame(public / op["src"], idx, info["fps"], bool(info.get("alpha")))
        src = cache[key]
        layer_blur = None
        for e in op["effects"]:
            if e["type"] == "grade":
                src = grade(src, e)
            elif e["type"] == "blur" and e["stage"] == "layer":
                layer_blur = e
            elif e["type"] == "blur":
                notes.append("content blur not implemented in the crude compositor")
        dst = dict(op["dst"])
        if NUDGE != (0.0, 0.0) and op["component"] != "video" and op["component"] != "deck-over":
            dst["x"] += NUDGE[0]
            dst["y"] += NUDGE[1]
        still = layer_blur is None and op["opacity"] == 1
        if snap and still:
            x, y = round(dst["x"]), round(dst["y"])
            dst = {"x": x, "y": y, "w": round(op["dst"]["x"] + dst["w"]) - x, "h": round(op["dst"]["y"] + dst["h"]) - y}
        layer = resample(src, op["crop"], dst, W, H)
        r = op["cornerRadius"]
        fractional = any(abs(dst[k] - round(dst[k])) > 1e-6 for k in "xywh")
        if r["rx"] > 0 or r["ry"] > 0 or fractional:
            layer *= rounded_mask(dst, r["rx"], r["ry"], W, H)[..., None]
        if op.get("border") or op.get("shadow") or op.get("blend"):
            notes.append("border/shadow/blend not implemented in the crude compositor")
        group = layer_blur.get("group") if layer_blur else None
        if pending_group and (group is None or group != pending_group[0]):
            flush(pending_group)
            pending_group = None
        if group:
            if pending_group:
                acc = pending_group[1]
                pending_group = (group, layer + acc * (1 - layer[..., 3:4]), layer_blur)
            else:
                pending_group = (group, layer, layer_blur)
            continue
        if layer_blur:
            layer = gaussian_filter(layer, sigma=(layer_blur["sigmaY"], layer_blur["sigmaX"], 0), mode="constant")
        layer *= op["opacity"]
        canvas = layer[..., :3] + canvas * (1 - layer[..., 3:4])
    if pending_group:
        flush(pending_group)
    for n in sorted(set(notes)):
        print(f"  note: {n}", file=sys.stderr)
    return np.clip(canvas * 255 + 0.5, 0, 255).astype(np.uint8)


def ref_frame(ref: Path, k: int, out: Path, n: int) -> None:
    if ref.is_dir():
        files = sorted(f for f in ref.iterdir() if f.suffix.lower() in IMG)
        # a folder of frames named by absolute frame number (Remotion's element-<n>.png, or stills): by name;
        # otherwise the k-th file
        named = [f for f in files if re.search(rf"(^|[^0-9])0*{n}$", f.stem)]
        Image.open(named[0] if named else files[k]).convert("RGB").save(out)
    else:
        run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", str(ref), "-vf", f"select=eq(n\\,{k}),format=gbrp",
             "-frames:v", "1", "-update", "1", str(out)])


def metrics(a: Path, b: Path) -> dict:
    r = subprocess.run(["ffmpeg", "-hide_banner", "-nostdin", "-i", str(a), "-i", str(b), "-filter_complex",
                        "[0:v]format=gbrp[x];[1:v]format=gbrp,split[y1][y2];[x][y1]ssim[s];[s][y2]psnr[o]",
                        "-map", "[o]", "-f", "null", "-"], capture_output=True, text=True)
    s = re.search(r"SSIM .*All:([\d.]+)", r.stderr)
    p = re.search(r"PSNR .*average:([\d.inf]+)", r.stderr)
    return {"ssim": float(s.group(1)) if s else None, "psnr": float(p.group(1)) if p and p.group(1) != "inf" else None}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--drawlist", type=Path, required=True)
    ap.add_argument("--public-dir", type=Path, required=True)
    ap.add_argument("--ref", type=Path, required=True)
    ap.add_argument("--frames", required=True, help="absolute composition frames, comma separated")
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--snap", action="store_true")
    ap.add_argument("--src-offset", type=int, default=0)
    ap.add_argument("--nudge", default="0,0")
    ap.add_argument("--exact-colour", action="store_true")
    a = ap.parse_args()
    global NUDGE, TEN_BIT_EXACT, GRADE_FLOAT
    TEN_BIT_EXACT = GRADE_FLOAT = a.exact_colour
    NUDGE = tuple(float(v) for v in a.nudge.split(","))
    a.out.mkdir(parents=True, exist_ok=True)
    want = [int(x) for x in a.frames.split(",")]
    header, lists = None, {}
    with open(a.drawlist) as f:
        for i, line in enumerate(f):
            if i == 0:
                header = json.loads(line)
                continue
            n = header["fromFrame"] + i - 1
            if n in want:
                lists[n] = json.loads(line)
    results, cache = [], {}
    for n in want:
        if n not in lists:
            print(f"frame {n}: not in the draw list ({header['fromFrame']}..{header['toFrame'] - 1})")
            continue
        img = composite(header, lists[n], a.public_dir, a.snap, a.src_offset, cache)
        crude, ref, sheet = a.out / f"f{n:05d}-crude.png", a.out / f"f{n:05d}-ref.png", a.out / f"f{n:05d}-sheet.png"
        Image.fromarray(img).save(crude)
        ref_frame(a.ref, n - header["fromFrame"], ref, n)
        m = metrics(crude, ref)
        r_, c_ = np.asarray(Image.open(ref).convert("RGB")).astype(np.int16), img.astype(np.int16)
        diff = np.clip(np.abs(r_ - c_) * 8, 0, 255).astype(np.uint8)
        Image.fromarray(np.concatenate([r_.astype(np.uint8), img, diff], axis=1)).resize((img.shape[1] * 3 // 2, img.shape[0] // 2)).save(sheet)
        ops = "+".join(o["component"] + ("~" if any(e["type"] == "blur" for e in o["effects"]) else "") for o in lists[n]["ops"])
        m.update(frame=n, tMs=lists[n]["tMs"], ops=ops, meanAbsDiff=round(float(np.abs(r_ - c_).mean()), 3))
        results.append(m)
        print(f"frame {n:6d}  t {lists[n]['tMs'] / 1000:8.3f}s  ssim {m['ssim']:.5f}  psnr {m['psnr'] or float('inf'):.2f} dB  mean|d| {m['meanAbsDiff']:.3f}  {ops}")
    (a.out / "validate.json").write_text(json.dumps({"ref": str(a.ref), "snap": a.snap, "srcOffset": a.src_offset, "frames": results}, indent=2))


if __name__ == "__main__":
    main()
