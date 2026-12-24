#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = ["numpy", "pillow", "scipy"]
# ///
"""Check a draw list against Remotion: composite a few frames the slow, obvious way and compare.

  renderer/tools/compositor-validate.py --drawlist C.jsonl --public-dir <project> --ref <remotion mp4 | frame folder>
                                 --frames 2400,2485,2605 --out <dir> [--snap] [--src-offset N]

The draw list is the JSONL from `tsx src/compositor/cli.ts` (src/compositor/types.ts). For each asked frame
(absolute composition frame numbers) this reads every op's source frame with ffmpeg (by frame index, RGB through
the file's own matrix and range, VP9 alpha through libvpx; a still through PIL), then with numpy/PIL: grade →
resample crop to dst (→ content blur) → rounded-rect clip → border and shadow → rotation → layer blur → opacity →
over or blend, inside the op's opacity layers. Fills are drawn the same way; caption ops are skipped (no text
here). No GPU, no speed: it is the reference implementation of the draw list's meaning, to show the list is right
before anyone builds a fast compositor on it.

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


def resample(src: np.ndarray, crop: dict, dst: dict, W: int, H: int, offset: tuple[int, int] = (0, 0)) -> np.ndarray:
    """The crop of `src` drawn at dst on a W×H transparent canvas, premultiplied float RGBA. `offset`: where the
    frame's origin is on the canvas (a canvas with a margin around the frame)."""
    out = np.zeros((H, W, 4), np.float32)
    dst = {**dst, "x": dst["x"] + offset[0], "y": dst["y"] + offset[1]}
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


def parse_rgba(c: str) -> tuple[float, float, float, float]:
    """A CSS colour as straight RGBA 0..1 (#rgb, #rrggbb, rgb(), rgba(), a few names)."""
    c = c.strip()
    named = {"black": (0, 0, 0, 1), "white": (1, 1, 1, 1), "transparent": (0, 0, 0, 0)}
    if c in named:
        return named[c]
    m = re.match(r"rgba?\(([^)]+)\)", c)
    if m:
        p = [float(x) for x in re.split(r"[,\s/]+", m.group(1).strip()) if x]
        return (p[0] / 255, p[1] / 255, p[2] / 255, p[3] if len(p) > 3 else 1.0)
    r, g, b = parse_color(c)
    return (r, g, b, 1.0)


def grow(dst: dict, by: float) -> dict:
    return {"x": dst["x"] - by, "y": dst["y"] - by, "w": dst["w"] + 2 * by, "h": dst["h"] + 2 * by}


def flat(mask: np.ndarray, color: str) -> np.ndarray:
    """A coverage mask in a CSS colour, premultiplied RGBA."""
    r, g, b, a = parse_rgba(color)
    out = np.empty(mask.shape + (4,), np.float32)
    out[..., 0], out[..., 1], out[..., 2], out[..., 3] = r * a * mask, g * a * mask, b * a * mask, a * mask
    return out


def over(top: np.ndarray, under: np.ndarray) -> np.ndarray:
    """Premultiplied source-over."""
    return top + under * (1 - top[..., 3:4])


def blend_over(top: np.ndarray, under: np.ndarray, mode: str | None) -> np.ndarray:
    """Premultiplied `top` onto `under` with a CSS mix-blend-mode (normal, screen, multiply)."""
    if not mode or mode == "normal":
        return over(top, under)
    ta, ua = top[..., 3:4], under[..., 3:4]
    with np.errstate(divide="ignore", invalid="ignore"):
        cs = np.where(ta > 0, top[..., :3] / ta, 0)
        cb = np.where(ua > 0, under[..., :3] / ua, 0)
    if mode == "screen":
        mixed = 1 - (1 - cb) * (1 - cs)
    elif mode == "multiply":
        mixed = cb * cs
    else:
        raise SystemExit(f"blend mode {mode} not implemented in the crude compositor")
    # W3C compositing: the source's colour is the blend where there is a backdrop, its own where there is none
    src = (1 - ua) * cs + ua * mixed
    out = np.empty_like(under)
    out[..., :3] = ta * src + (1 - ta) * under[..., :3]
    out[..., 3:4] = ta + ua * (1 - ta)
    return out


def rotate_layer(layer: np.ndarray, deg: float, cx: float, cy: float) -> np.ndarray:
    """The layer turned `deg` clockwise (as on screen, y down) about (cx, cy), bilinear."""
    from scipy.ndimage import affine_transform
    t = np.deg2rad(deg)
    c, s_ = np.cos(t), np.sin(t)
    # output (y, x) → input: rotate back by −deg about the centre; pixel centres are at +0.5
    m = np.array([[c, -s_], [s_, c]])  # rows: y, x
    centre = np.array([cy - 0.5, cx - 0.5])
    offset = centre - m @ centre
    return np.stack([affine_transform(layer[..., k], m, offset=offset, order=1, mode="constant") for k in range(4)], axis=2)


def box_dressing(op: dict, dst: dict, W: int, H: int) -> tuple[np.ndarray | None, np.ndarray | None]:
    """The op's shadow (to go under it) and border ring (over it), premultiplied, or None (types.ts Border, Shadow)."""
    r = op["cornerRadius"]
    border, shadow = op.get("border"), op.get("shadow")
    bw = border["width"] if border else 0
    outer = grow(dst, bw)
    orx, ory = (r["rx"] + bw if r["rx"] > 0 or bw else 0), (r["ry"] + bw if r["ry"] > 0 or bw else 0)
    if r["rx"] == 0 and r["ry"] == 0:
        orx = ory = 0
    ring = None
    outer_mask = rounded_mask(outer, orx, ory, W, H) if (border or shadow) else None
    if border:
        ring = flat(np.clip(outer_mask - rounded_mask(dst, r["rx"], r["ry"], W, H), 0, 1), border["color"])
    under = None
    if shadow:
        moved = rounded_mask({**outer, "x": outer["x"] + shadow["dx"], "y": outer["y"] + shadow["dy"]}, orx, ory, W, H)
        soft = gaussian_filter(moved, sigma=shadow["blur"] / 2, mode="constant") if shadow["blur"] > 0 else moved
        under = flat(soft * (1 - outer_mask), shadow["color"])
    return under, ring


def op_layer(op: dict, header: dict, public: Path, snap: bool, src_offset: int, cache: dict, notes: list) -> tuple[np.ndarray | None, dict | None]:
    """One op as a premultiplied W×H layer, before its layer blur and opacity; and its layer blur, if any."""
    W, H = header["width"], header["height"]
    kind = op.get("kind", "picture")
    if kind == "caption":
        notes.append("caption ops are not drawn by the crude compositor (it has no text)")
        return None, None
    dst = dict(op["dst"])
    r = op["cornerRadius"]
    layer_blur = None
    if kind == "fill":
        layer = flat(rounded_mask(dst, r["rx"], r["ry"], W, H), op["color"])
    else:
        info = header["sources"][op["src"]]
        if op.get("still") or info.get("still"):
            key = (op["src"], 0)
            if key not in cache:
                cache[key] = np.asarray(Image.open(public / op["src"]).convert("RGBA")).astype(np.float32) / 255
        else:
            idx = op["srcFrame"] + (src_offset if abs(info["fps"] - header["fps"]) > 1e-6 else 0)
            key = (op["src"], idx)
            if key not in cache:
                cache[key] = read_source_frame(public / op["src"], idx, info["fps"], bool(info.get("alpha")))
        src = cache[key]
        content_blur = None
        for e in op["effects"]:
            if e["type"] == "grade":
                src = grade(src, e)
            elif e["type"] == "blur" and e["stage"] == "layer":
                layer_blur = e
            elif e["type"] == "blur":
                content_blur = e
        if NUDGE != (0.0, 0.0) and op["component"] != "video" and op["component"] != "deck-over":
            dst["x"] += NUDGE[0]
            dst["y"] += NUDGE[1]
        still = layer_blur is None and op["opacity"] == 1
        if snap and still:
            x, y = round(dst["x"]), round(dst["y"])
            dst = {"x": x, "y": y, "w": round(op["dst"]["x"] + dst["w"]) - x, "h": round(op["dst"]["y"] + dst["h"]) - y}
        if content_blur:
            # the picture is blurred before the box clips it: resample a margin of the source around the crop (the
            # picture goes on past dst), blur, then clip
            m = int(np.ceil(3 * max(content_blur["sigmaX"], content_blur["sigmaY"])))
            kx, ky = op["crop"]["w"] / dst["w"], op["crop"]["h"] / dst["h"]
            sh_, sw_ = src.shape[:2]
            # the margin, as far as the source has picture (past its edge the element is transparent, as in CSS)
            cx0, cy0 = max(0.0, op["crop"]["x"] - m * kx), max(0.0, op["crop"]["y"] - m * ky)
            cx1 = min(float(sw_), op["crop"]["x"] + op["crop"]["w"] + m * kx)
            cy1 = min(float(sh_), op["crop"]["y"] + op["crop"]["h"] + m * ky)
            wide_crop = {"x": cx0, "y": cy0, "w": cx1 - cx0, "h": cy1 - cy0}
            wide_dst = {"x": dst["x"] + (cx0 - op["crop"]["x"]) / kx, "y": dst["y"] + (cy0 - op["crop"]["y"]) / ky,
                        "w": (cx1 - cx0) / kx, "h": (cy1 - cy0) / ky}
            layer = resample(src, wide_crop, wide_dst, W + 2 * m, H + 2 * m, offset=(m, m))
            layer = gaussian_filter(layer, sigma=(content_blur["sigmaY"], content_blur["sigmaX"], 0), mode="constant")
            layer = layer[m:m + H, m:m + W]
            layer = layer * rounded_mask(dst, r["rx"], r["ry"], W, H)[..., None]
        else:
            layer = resample(src, op["crop"], dst, W, H)
            fractional = any(abs(dst[k] - round(dst[k])) > 1e-6 for k in "xywh")
            if r["rx"] > 0 or r["ry"] > 0 or fractional:
                layer *= rounded_mask(dst, r["rx"], r["ry"], W, H)[..., None]
        clip = op.get("clip")
        if clip:
            layer *= rounded_mask(clip, clip["rx"], clip["ry"], W, H)[..., None]
    under, ring = box_dressing(op, dst, W, H)
    if ring is not None:
        layer = over(ring, layer)
    if under is not None:
        layer = over(layer, under)
    if op.get("rotation"):
        layer = rotate_layer(layer, op["rotation"], op["dst"]["x"] + op["dst"]["w"] / 2, op["dst"]["y"] + op["dst"]["h"] / 2)
    return layer, layer_blur


def composite(header: dict, dl: dict, public: Path, snap: bool, src_offset: int, cache: dict) -> np.ndarray:
    W, H = header["width"], header["height"]
    r, g, b = parse_color(header["background"])
    canvas = np.empty((H, W, 4), np.float32)
    canvas[:] = (r, g, b, 1)
    # the open opacity layers (types.ts OpLayer), outermost first: [id, opacity, buffer]; stack[0] is the frame
    stack: list[list] = [["", 1.0, canvas]]
    pending_group = None  # (group id, accumulated premultiplied layer, blur): a push switch, blurred as one
    notes: list[str] = []

    def put(layer: np.ndarray, blend: str | None = None):
        stack[-1][2] = blend_over(layer, stack[-1][2], blend)

    def close_to(depth: int):
        while len(stack) - 1 > depth:
            _id, opacity, buf = stack.pop()
            put(buf * opacity)

    def flush(group):
        _gid, layer, blur = group
        put(gaussian_filter(layer, sigma=(blur["sigmaY"], blur["sigmaX"], 0), mode="constant"))

    for op in dl["ops"]:
        layer, layer_blur = op_layer(op, header, public, snap, src_offset, cache, notes)
        if layer is None:
            continue
        group = layer_blur.get("group") if layer_blur else None
        if pending_group and (group is None or group != pending_group[0]):
            flush(pending_group)
            pending_group = None
        # open and close opacity layers so the stack is this op's
        want = op.get("layers") or []
        keep = 0
        while keep < len(want) and keep + 1 < len(stack) and stack[keep + 1][0] == want[keep]["id"]:
            keep += 1
        close_to(keep)
        for l in want[keep:]:
            stack.append([l["id"], l["opacity"], np.zeros((H, W, 4), np.float32)])
        if group:
            acc = pending_group[1] if pending_group else None
            pending_group = (group, layer if acc is None else over(layer, acc), layer_blur)
            continue
        if layer_blur:
            layer = gaussian_filter(layer, sigma=(layer_blur["sigmaY"], layer_blur["sigmaX"], 0), mode="constant")
        put(layer * op["opacity"], op.get("blend"))
    if pending_group:
        flush(pending_group)
    close_to(0)
    for n in sorted(set(notes)):
        print(f"  note: {n}", file=sys.stderr)
    return np.clip(stack[0][2][..., :3] * 255 + 0.5, 0, 255).astype(np.uint8)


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
            # each line names its frame (a dump of chosen frames is not a contiguous range)
            m = re.match(r'\{"frame":(\d+)', line)
            n = int(m.group(1)) if m else header["fromFrame"] + i - 1
            if n in want:
                lists[n] = json.loads(line)
    results, cache = [], {}
    for n in want:
        if n not in lists:
            print(f"frame {n}: not in the draw list")
            continue
        img = composite(header, lists[n], a.public_dir, a.snap, a.src_offset, cache)
        crude, ref, sheet = a.out / f"f{n:05d}-crude.png", a.out / f"f{n:05d}-ref.png", a.out / f"f{n:05d}-sheet.png"
        Image.fromarray(img).save(crude)
        ref_frame(a.ref, n - header["fromFrame"], ref, n)
        m = metrics(crude, ref)
        r_, c_ = np.asarray(Image.open(ref).convert("RGB")).astype(np.int16), img.astype(np.int16)
        diff = np.clip(np.abs(r_ - c_) * 8, 0, 255).astype(np.uint8)
        Image.fromarray(np.concatenate([r_.astype(np.uint8), img, diff], axis=1)).resize((img.shape[1] * 3 // 2, img.shape[0] // 2)).save(sheet)
        ops = "+".join(o["component"] + ("~" if any(e["type"] == "blur" and e["stage"] == "layer" for e in o.get("effects", [])) else "")
                       for o in lists[n]["ops"])
        m.update(frame=n, tMs=lists[n]["tMs"], ops=ops, meanAbsDiff=round(float(np.abs(r_ - c_).mean()), 3))
        results.append(m)
        print(f"frame {n:6d}  t {lists[n]['tMs'] / 1000:8.3f}s  ssim {m['ssim']:.5f}  psnr {m['psnr'] or float('inf'):.2f} dB  mean|d| {m['meanAbsDiff']:.3f}  {ops}")
    (a.out / "validate.json").write_text(json.dumps({"ref": str(a.ref), "snap": a.snap, "srcOffset": a.src_offset, "frames": results}, indent=2))


if __name__ == "__main__":
    main()
