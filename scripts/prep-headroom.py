#!/usr/bin/env python3
"""Headroom: the same recording on a taller canvas, with the person's clipped cap completed into the new rows.
`just prep headroom` runs this. docs/headroom.md has when to use it, what it writes and its limits.

  prep-headroom.py head.mp4 head-hr.mp4 --keep camera.edits.msm      # the cut only (+2 s each side)
  prep-headroom.py head.mp4 check.mp4 --range 1858-1868 --debug      # a preview clip and a debug sheet
  prep-headroom.py head.mp4 head-hr.mp4 --top 300 --no-blur          # 300 px on top, the drawn cap sharp

  1. The person matte of the stretches processed (scripts/person-matte.swift, Apple Vision .balanced, the helper
     Studio's own matte uses), or --matte <grey video> frame for frame with the input.
  2. Pass 1, at the matte's size (1920 wide): the head's silhouette per frame (scripts/headroom.py profile); the bank
     of unclipped outlines; the hidden top of every clipped frame; smoothing over time; the head's motion.
  3. Pass 2, at full size: the band (the frame's top rows stretched up), the drawn cap over it (motion blurred along
     the head's motion unless --no-blur), the feather into the real rows; encoded like `prep whiten`.

The output keeps the input's frame count, frame rate, sound and timecode, so a cut's keep ranges and transcript line
up with it; only the height changes (+ --top). Beside it: OUTPUT.headroom.json (source, settings, the frames
redrawn, the fit per frame, timings and the argv to run it again) and, with --keep, OUTPUT.keeps.json, which
studio's compile replays when the cut grows past what was processed (ensureKeepCoverage).

--keep works as `prep whiten --keep` does: only the keep ranges (+--pad) are processed; every other frame is black
(one encoded black frame, copied), never decoded. Each stretch is its own encode, kept in OUTPUT.parts/, so a re-run
against a grown cut encodes only the new stretches.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import time
from fractions import Fraction
from pathlib import Path

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import headroom as hr  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
MATTE_SRC = ROOT / "scripts" / "person-matte.swift"
VERSION = 3  # 2, 3: a frame whose seam is not cap (cut below the crown) keeps the plain band
AW = 1920  # analysis width (the matte's)
THREADS = "4"


def probe(path: str) -> dict:
    out = subprocess.check_output(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
         "stream=width,height,r_frame_rate,duration,nb_frames:stream_tags=timecode", "-show_entries",
         "format=duration:format_tags=timecode", "-of", "json", path])
    j = json.loads(out)
    s = j["streams"][0]
    dur = float(j["format"]["duration"])
    f = float(Fraction(s["r_frame_rate"]))
    n = round(float(s.get("duration") or dur) * f)
    if s.get("nb_frames") and abs(int(s["nb_frames"]) - n) < f / 2:
        n = int(s["nb_frames"])
    tc = (s.get("tags") or {}).get("timecode") or (j["format"].get("tags") or {}).get("timecode")
    has_audio = bool(json.loads(subprocess.check_output(
        ["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "json", path]))
        .get("streams"))
    return dict(w=s["width"], h=s["height"], rate=s["r_frame_rate"], dur=dur, n=n, timecode=tc, audio=has_audio)


def keep_frames(msm: str, fps: Fraction, n: int, pad: float) -> list[tuple[int, int]]:
    """Frame ranges [a, b): the .msm keeps (sourceStartMs-sourceEndMs), padded, merged (as grade-whiten.py)."""
    spans = []
    for line in Path(msm).read_text().splitlines():
        line = line.split("#")[0].strip()
        if not line:
            continue
        a, b = (int(x) for x in line.split("-"))
        spans.append((max(0, int((a / 1000 - pad) * fps)), min(n, int((b / 1000 + pad) * fps) + 1)))
    if not spans:
        sys.exit(f"--keep {msm}: no keep ranges in it")
    spans.sort()
    merged = [list(spans[0])]
    for a, b in spans[1:]:
        if a <= merged[-1][1] + 3 * fps:
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])
    return [(a, b) for a, b in merged]


def top_px(spec: str, h: int) -> int:
    """--top: '25%' of the height, or px ('300' or '300px'); even, for 4:2:0."""
    t = spec.strip().lower()
    v = h * float(t[:-1]) / 100 if t.endswith("%") else float(t.removesuffix("px"))
    if v <= 0:
        sys.exit(f"--top {spec}: wants more than 0")
    return int(round(v / 2)) * 2


# ---------------------------------------------------------------- the person matte

def matte_binary() -> str:
    """Studio's person-matte helper, compiled once per version of its source (the same file src/tools/matte.ts uses)."""
    if sys.platform != "darwin":
        sys.exit("prep headroom: the person matte needs Apple Vision (macOS); give --matte <grey video> instead")
    tag = hashlib.sha256(MATTE_SRC.read_bytes()).hexdigest()[:12]
    d = Path.home() / ".cache" / "studio" / "bin"
    b = d / f"person-matte-{tag}"
    if not b.exists():
        d.mkdir(parents=True, exist_ok=True)
        print("  compiling the person-matte helper...", file=sys.stderr)
        tmp = f"{b}.{os.getpid()}.tmp"  # its own name: Studio may be compiling the same helper
        r = subprocess.run(["xcrun", "swiftc", "-O", str(MATTE_SRC), "-o", tmp], capture_output=True, text=True)
        if r.returncode:
            sys.exit(f"swiftc failed: {r.stderr[:400]}")
        os.replace(tmp, b)
    return str(b)


def vision_compute() -> str:
    """'safe' when Studio has learned since this boot that the GPU gives noise (src/tools/matte-check.ts)."""
    if os.environ.get("STUDIO_VISION_DEVICE") == "safe":
        return "safe"
    try:
        boot = subprocess.check_output(["sysctl", "-n", "kern.boottime"], text=True).strip()
        marker = Path.home() / ".cache" / "studio" / "vision-gpu-noise"
        return "safe" if marker.exists() and marker.read_text().strip() == boot else "default"
    except (OSError, subprocess.CalledProcessError):
        return "default"


def make_matte(src: str, a: int, b: int, fps: Fraction, out: Path) -> list[int]:
    """The person matte of frames [a, b) into out (grey H.264); returns the input frame of each matte frame.
    Cached beside the parts: a re-run never asks Vision twice."""
    side = out.with_suffix(".frames.json")
    if out.exists() and side.exists():
        return json.loads(side.read_text())
    t0 = time.time()
    lo, hi = float((a - 0.25) / fps), float((b - 0.25) / fps)
    cmd = [matte_binary(), src, "--out", str(out) + ".tmp.mp4", "--quality", "balanced", "--width", str(AW),
           "--compute", vision_compute(), "--range", f"{max(lo, 0):.3f}-{hi:.3f}"]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode:
        sys.exit(f"person-matte failed: {r.stderr[-400:]}")
    frames, summary = [], {}
    for line in r.stdout.splitlines():
        j = json.loads(line)
        if "t" in j:
            frames.append(int(round(j["t"] / 1000 * fps)))
        elif "done" in j:
            summary = j
    if summary.get("fallback"):
        print("  ⚠ Apple Vision on the GPU gave noise; the matte was made on the CPU", file=sys.stderr)
    os.replace(str(out) + ".tmp.mp4", out)
    side.write_text(json.dumps(frames))
    print(f"  matte {a}-{b}: {len(frames)} frames in {time.time() - t0:.0f}s ({summary.get('device', '?')})",
          file=sys.stderr)
    return frames


def gray_frames(path: str, w: int, h: int, seek: list[str] | None = None, count: int | None = None):
    """Grey frames of a video, scaled to w x h."""
    cmd = ["ffmpeg", "-v", "error", "-threads", THREADS, *(seek or []), "-i", path, "-vf", f"scale={w}:{h}",
           *(["-fps_mode", "passthrough", "-frames:v", str(count)] if count else []), "-f", "rawvideo",
           "-pix_fmt", "gray", "-"]
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE)
    n = w * h
    try:
        while (buf := p.stdout.read(n)) and len(buf) == n:
            yield np.frombuffer(buf, np.uint8).reshape(h, w)
    finally:
        p.stdout.close()
        p.wait()


def frames_of(path: str, a: int, b: int, fps: Fraction, w: int, h: int, scale: tuple[int, int] | None = None):
    """Frames [a, b) of a video as BGR (exact input seek, as grade-whiten.py), optionally scaled."""
    ow, oh = scale or (w, h)
    vf = ["-vf", f"scale={ow}:{oh}:flags=area"] if scale else []
    cmd = ["ffmpeg", "-v", "error", "-threads", THREADS, "-ss", f"{max(a - 0.5, 0) / fps:.6f}", "-i", path, *vf,
           "-fps_mode", "passthrough", "-frames:v", str(b - a), "-f", "rawvideo", "-pix_fmt", "bgr24", "-"]
    p = subprocess.Popen(cmd, stdout=subprocess.PIPE)
    n = ow * oh * 3
    try:
        while (buf := p.stdout.read(n)) and len(buf) == n:
            yield np.frombuffer(buf, np.uint8).reshape(oh, ow, 3)
    finally:
        p.stdout.close()
        p.wait()


class Mattes:
    """The matte for each input frame of a span, at the analysis size: from the Vision run (by time), or --matte
    (frame for frame). Frames with no matte get None."""

    def __init__(self, args, info: dict, a: int, b: int, fps: Fraction, parts: Path, aw: int, ah: int):
        self.a, self.b, self.aw, self.ah = a, b, aw, ah
        if args.matte:
            self.path, self.seek, self.map = args.matte, ["-ss", f"{max(a - 0.5, 0) / fps:.6f}"], None
        else:
            out = parts / f"matte-{a}-{b}.mp4"
            self.map = make_matte(args.input, a, b, fps, out)
            self.path, self.seek = str(out), None

    def __iter__(self):
        """(input frame, matte or None) for every frame of the span, in order."""
        if self.map is None:
            g = gray_frames(self.path, self.aw, self.ah, self.seek, self.b - self.a)
            for k in range(self.a, self.b):
                yield k, next(g, None)
            return
        g = gray_frames(self.path, self.aw, self.ah)
        cur = (-1, None)
        it = iter(self.map)
        for k in range(self.a, self.b):
            while cur[0] < k:
                f = next(it, None)
                if f is None:
                    cur = (1 << 60, None)
                    break
                cur = (f, next(g, None))
            yield k, (cur[1] if cur[0] == k else None)


# ---------------------------------------------------------------- encoding

def video_encoder(args, timescale: str) -> list[str]:
    """As prep whiten: hardware HEVC at q 80 (Apple Silicon; an Intel Mac's VideoToolbox has no constant quality, so
    a bitrate of 0.2 bit a pixel), or --x264 crf 16."""
    if args.x264:
        v = ["-c:v", "libx264", "-crf", str(args.crf), "-preset", "fast"]
    elif platform.machine() == "arm64":
        v = ["-c:v", "hevc_videotoolbox", "-q:v", str(args.q), "-prio_speed", "1", "-tag:v", "hvc1"]
    else:
        v = ["-c:v", "hevc_videotoolbox", "-b:v", args.bitrate, "-tag:v", "hvc1"]
    return v + ["-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_trc", "bt709", "-color_primaries", "bt709",
                "-color_range", "tv", "-video_track_timescale", timescale]


def run_ffmpeg(cmd: list[str]) -> None:
    if subprocess.run(["ffmpeg", "-y", "-v", "error", "-threads", THREADS, *cmd]).returncode:
        sys.exit("ffmpeg failed")


def carry_words(src: str, out: str, clip: bool) -> None:
    """The input's transcript sidecar (<stem>.words.json, stamped with its file's sha256: src/sidecars.ts) carried to
    the output, restamped: the sound and its timing are the input's, so the words are too (as `studio audio` does).
    Not for a --range clip, whose times start at the range."""
    s, o = Path(src), Path(out)
    words = s.with_suffix(".words.json")
    dest = o.with_suffix(".words.json")
    if clip or not words.exists() or dest.exists() and dest.stat().st_mtime > o.stat().st_mtime:
        return
    j = json.loads(words.read_text())
    h = hashlib.sha256()
    with open(out, "rb") as f:
        while chunk := f.read(1 << 22):
            h.update(chunk)
    dest.write_text(words.read_text().replace(j["hash"], h.hexdigest()).replace(f'"{s.name}"', f'"{o.name}"'))
    print(f"  transcript: {dest.name} (the input's words, restamped)", file=sys.stderr)


# ---------------------------------------------------------------- the debug sheet

def debug_sheet(path: str, shots: dict, strip: list, N: int) -> None:
    """Stills (before | after | after with the fit's outline and the old frame edge) and a strip of 12 frames."""
    def crop(img, cx, y0, y1, half, scale_h):
        x0 = int(max(0, cx - half))
        x1 = int(min(img.shape[1], cx + half))
        c = img[max(0, y0):y1, x0:x1]
        return cv2.resize(c, (int(c.shape[1] * scale_h / c.shape[0]), scale_h), interpolation=cv2.INTER_AREA)

    def label(img, text):
        cv2.putText(img, text, (8, 24), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 0, 0), 3, cv2.LINE_AA)
        cv2.putText(img, text, (8, 24), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (255, 255, 255), 1, cv2.LINE_AA)
        return img

    rows = []
    for k, sh in sorted(shots.items()):
        W, cx = sh["W"], sh["cx"]
        up, down = int(min(N, 0.7 * W)), int(0.8 * W)
        before = np.full_like(sh["after"], 128)
        before[N:] = sh["frame"]
        b = crop(before, cx, N - up, N + down, 1.1 * W, 300)
        a = crop(sh["after"], cx, N - up, N + down, 1.1 * W, 300)
        o = sh["after"].copy()
        if sh["outline"]:
            pts = np.array([[x, y + N] for x, y in sh["outline"]], np.int32)
            cv2.polylines(o, [pts], True, (0, 220, 255), max(2, int(W / 160)), cv2.LINE_AA)
        for x in range(0, o.shape[1], 40):
            cv2.line(o, (x, N), (x + 20, N), (40, 40, 230), max(2, int(W / 200)))
        o = crop(o, cx, N - up, N + down, 1.1 * W, 300)
        rows.append(np.concatenate([label(b, f"before  f{k}"), label(a, f"after  top {sh['top']:.0f}px"),
                                    label(o, "fit outline / old edge")], 1))
    wmax = max([r.shape[1] for r in rows] + [1])
    out = [np.pad(r, ((0, 6), (0, wmax - r.shape[1]), (0, 0)), constant_values=255) for r in rows]
    if strip:
        tiles = [label(crop(img, cx, N - up, N + down, 0.9 * W, 220), f"f{k}") for k, img, cx, W, up, down in strip]
        th = max(t.shape[1] for t in tiles)
        tiles = [np.pad(t, ((0, 0), (0, th - t.shape[1]), (0, 0)), constant_values=255) for t in tiles]
        grid = [np.concatenate(tiles[i:i + 6], 1) for i in range(0, len(tiles), 6)]
        gw = max(g.shape[1] for g in grid)
        grid = [np.pad(g, ((0, 4), (0, gw - g.shape[1]), (0, 0)), constant_values=255) for g in grid]
        g = np.concatenate(grid, 0)
        wmax = max(wmax, g.shape[1])
        out = [np.pad(r, ((0, 0), (0, wmax - r.shape[1]), (0, 0)), constant_values=255) for r in out]
        head = label(np.full((34, wmax, 3), 60, np.uint8), "12 consecutive frames, after")
        out += [head, np.pad(g, ((0, 0), (0, wmax - g.shape[1]), (0, 0)), constant_values=255)]
    if out:
        cv2.imwrite(path, np.concatenate(out, 0), [cv2.IMWRITE_JPEG_QUALITY, 88])


# ---------------------------------------------------------------- main

def main() -> None:
    ap = argparse.ArgumentParser(description="A recording on a taller canvas, the clipped cap completed into the new rows.")
    ap.add_argument("input")
    ap.add_argument("output")
    ap.add_argument("--top", default="25%", help="rows added on top: a share of the height (25%%, the default) or px")
    ap.add_argument("--keep", help="a .edits.msm: process only its keep ranges (+--pad); every other frame is black")
    ap.add_argument("--pad", type=float, default=2.0, help="seconds processed either side of each keep (default 2)")
    ap.add_argument("--range", help="only this span, seconds A-B (a preview clip)")
    ap.add_argument("--no-blur", action="store_true", help="draw the cap sharp (default: blurred along the head's motion)")
    ap.add_argument("--debug", action="store_true", help="also write OUTPUT.debug.jpg: before/after, the fit, 12 frames")
    ap.add_argument("--matte", help="a grey person-matte video, frame for frame with INPUT (default: Apple Vision)")
    ap.add_argument("--q", type=int, default=80, help="hevc_videotoolbox quality on Apple Silicon (default 80)")
    ap.add_argument("--bitrate", default="60M", help="hevc_videotoolbox bitrate on an Intel Mac (default 60M)")
    ap.add_argument("--x264", action="store_true", help="libx264 instead of hardware HEVC")
    ap.add_argument("--crf", type=int, default=16, help="with --x264: its crf (default 16)")
    args = ap.parse_args()
    if sys.platform != "darwin":
        args.x264 = True
    if args.keep and args.range:
        sys.exit("--keep and --range don't combine")
    cv2.setNumThreads(4)
    t_start = time.time()

    info = probe(args.input)
    w, h, rate, n = info["w"], info["h"], info["rate"], info["n"]
    fps = Fraction(rate)
    N = top_px(args.top, h)
    H2 = h + N
    s = h / 1080
    aw = min(AW, w) & ~1
    ah = int(round(h * aw / w / 2)) * 2
    sa = ah / 1080
    blur = not args.no_blur
    if args.keep:
        spans = keep_frames(args.keep, fps, n, args.pad)
    elif args.range:
        lo, hi = (float(x) for x in args.range.split("-"))
        if not hi > lo:
            sys.exit(f"--range {args.range}: end must be after start")
        spans = [(int(round(lo * fps)), min(n, int(round(hi * fps))))]
    else:
        spans = [(0, n)]
    total = sum(b - a for a, b in spans)
    print(f"  {w}x{h} → {w}x{H2} (+{N} on top), {len(spans)} span(s), {total} of {n} frames", file=sys.stderr)

    timescale = str(fps.numerator if fps.denominator != 1 else fps.numerator * 1000)
    venc = video_encoder(args, timescale)
    # absolute: ffmpeg's concat reads the list's paths relative to the list, which is in this folder
    parts = Path(os.path.abspath(args.output + ".parts"))
    st = os.stat(args.input)
    code = hashlib.sha256(Path(hr.__file__).read_bytes() + Path(__file__).read_bytes()).hexdigest()[:12]
    sig = json.dumps([VERSION, os.path.abspath(args.input), st.st_size, st.st_mtime_ns, N, blur, venc, w, h, rate,
                      os.path.abspath(args.matte) if args.matte else None, code])
    if not ((parts / "settings.json").exists() and (parts / "settings.json").read_text() == sig):
        # a new input, setting or version of this code: the encoded pieces go, the Vision mattes (same input) stay
        keep_mattes = (parts / "settings.json").exists() and json.loads((parts / "settings.json").read_text())[1:4] == \
            json.loads(sig)[1:4]
        if parts.exists():
            for f in parts.iterdir():
                if not (keep_mattes and f.name.startswith("matte-")):
                    f.unlink()
        parts.mkdir(exist_ok=True)
        (parts / "settings.json").write_text(sig)

    # ---- pass 1: the matte and the head's outline at the analysis size, every span ----
    t1 = time.time()
    profiles: list[dict | None] = []
    index: list[int | None] = []  # input frame of each entry (None: a gap between spans)
    skin: list[bool] = []  # the seam's middle is skin, not cap (hr.seam_skin)
    tprof = []
    for a, b in spans:
        mt = Mattes(args, info, a, b, fps, parts, aw, ah)
        fr = frames_of(args.input, a, b, fps, w, h, (aw, ah))
        for (k, m), f in zip(mt, fr):
            t0 = time.perf_counter()
            p = hr.profile(f, m, sa) if m is not None else None
            profiles.append(p)
            skin.append(bool(p and p["clipped"] and hr.seam_skin(f, m, p, sa)))
            tprof.append(time.perf_counter() - t0)
            index.append(k)
        profiles.append(None)
        skin.append(False)
        index.append(None)
    # frames cut below the crown keep the plain band: a cap coloured from skin is a streaked block
    band_only = hr.band_only(skin)
    t_matte_profile = time.time() - t1
    t0 = time.time()
    R, bank = hr.analyze(profiles, sa)
    RS = hr.smooth(R)
    MV = hr.motion(profiles, RS, sa)
    t_fit = time.time() - t0
    at = {k: i for i, k in enumerate(index) if k is not None}
    clipped = [k for k, i in at.items() if profiles[i] and profiles[i]["clipped"]]
    print(f"  pass 1: {len(at)} frames, {len(clipped)} clipped, bank of {len(bank)} outlines "
          f"({t_matte_profile:.0f}s matte + outline, {t_fit:.1f}s fit)", file=sys.stderr)
    if clipped and len(bank) == 0:
        print("  ⚠ no unclipped frames of the head to learn its shape from: nothing is drawn, the band only",
              file=sys.stderr)

    # ---- debug picks: four stills across the clip depths, and 12 frames through the fastest clipped motion ----
    want_shots: set[int] = set()
    want_strip: list[int] = []
    hidden = [k for k in clipped if RS[at[k]] and RS[at[k]]["ytop"] < -10 * sa]  # clipped by more than 10 px
    if args.debug and hidden:
        deep = sorted(hidden, key=lambda k: RS[at[k]]["ytop"])
        want_shots = {deep[int(q * (len(deep) - 1))] for q in (0.0, 0.33, 0.66, 1.0)}
        sp = np.array([np.hypot(*MV[at[k]]) for k in hidden])
        k0 = hidden[int(np.argmax(sp))]
        want_strip = [k for k in range(k0 - 5, k0 + 7) if k in at]

    # ---- pass 2: full size, each span that has no piece yet ----

    fit: dict[int, dict] = {}
    for k, i in at.items():
        p, r, rs = profiles[i], R[i], RS[i]
        if p is None or r is None:
            continue
        e = dict(f=k, clipped=p["clipped"], top_raw=round(r["ytop"] * s / sa, 1), top=round(rs["ytop"] * s / sa, 1),
                 W=round(r["W"] * s / sa, 1))
        if p["clipped"]:
            e.update(err=round(r.get("err", 0), 5), tmpl=r.get("tmpl", []))
            if band_only[i]:
                e["band_only"] = True
        fit[k] = e
    shots: dict = {}
    strip: list = []
    tpatch: list[float] = []
    tpatch_clipped: list[float] = []
    redrawn: list[int] = []
    bad_fit: list[int] = []
    cut_by_canvas = 0
    t2 = time.time()
    pieces = [(a, b) for a, b in spans]
    buf = np.empty((H2, w, 3), np.uint8)
    for a, b in pieces:
        seg = parts / f"piece-{a}-{b}.mp4"
        stats = seg.with_suffix(".json")  # what the piece's encode drew, for the record when it is reused
        encode = not (seg.exists() and stats.exists())
        if not encode:
            j = json.loads(stats.read_text())
            redrawn += j["redrawn"]
            bad_fit += j.get("bad_fit", [])
            cut_by_canvas += j["cut_by_canvas"]
            for k, v in j["top_drawn"].items():
                if int(k) in fit:
                    fit[int(k)]["top_drawn"] = v
            if not any(a <= k < b for k in want_shots | set(want_strip)):
                continue  # reused as it is; with --debug, its frames are drawn again for the sheet, not encoded
        piece = dict(redrawn=[], bad_fit=[], cut_by_canvas=0, top_drawn={})
        tmp = parts / f".{seg.name}"
        enc = subprocess.Popen(["ffmpeg", "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{w}x{H2}",
                                "-r", rate, "-i", "-", "-threads", THREADS, *venc, "-f", "mp4", str(tmp)],
                               stdin=subprocess.PIPE) if encode else None
        mt = iter(Mattes(args, info, a, b, fps, parts, aw, ah))
        got = 0
        for f in frames_of(args.input, a, b, fps, w, h):
            k, m = next(mt)
            got += 1
            if not encode and k not in want_shots and k not in want_strip:
                continue
            t0 = time.perf_counter()
            i = at[k]
            mf = cv2.resize(m, (w, h), interpolation=cv2.INTER_LINEAR) if m is not None else None
            band = hr.fill_band(f, mf, N, s)
            col = al = fw = None
            pinfo: dict = {}
            if band_only[i] and profiles[i] is not None and profiles[i]["clipped"]:
                pinfo = {"bad": "seam"}
            elif mf is not None and profiles[i] is not None and profiles[i]["clipped"] and RS[i] is not None:
                pf = hr.profile(f, mf, s)
                r = hr.scale_fit(RS[i], s / sa)
                mv = tuple(MV[i] * s / sa) if blur else None
                col, al, fw, pinfo = hr.patch(f, mf, pf, r, bank.u, N, s, np.random.default_rng(k), mv=mv, soft0=0.7 if blur else 0.0)
            if al is None:
                K = max(2, int(round(10 * s)))
                col, al, fw = np.zeros((N + K, w, 3), np.float32), np.zeros((N + K, w), np.float32), np.zeros((K, w), np.float32)
            hr.compose(f, band, col, al, fw, buf)
            dt = time.perf_counter() - t0
            if encode:
                tpatch.append(dt)
                if "top" in pinfo:
                    tpatch_clipped.append(dt)
                    piece["redrawn"].append(k)
                    piece["cut_by_canvas"] += pinfo["cut_by_canvas"]
                    piece["top_drawn"][k] = round(pinfo["top"] * 1.0, 1)
                elif pinfo.get("bad"):
                    piece["bad_fit"].append(k)
                enc.stdin.write(buf.tobytes())
            if k in want_shots or k in want_strip:
                p = profiles[i]
                W = (p["W"] if p else 400 * sa) * s / sa
                cx = float(p["c"][0]) * s / sa if p else w / 2
                if k in want_shots:
                    shots[k] = dict(frame=f.copy(), after=buf.copy(), outline=pinfo.get("outline"), W=W, cx=cx,
                                    top=pinfo.get("top", 0.0))
                if k in want_strip:
                    strip.append((k, buf.copy(), cx, W, int(min(N, 0.7 * W)), int(0.8 * W)))
        if not encode:
            continue
        enc.stdin.close()
        if enc.wait() or got != b - a:
            sys.exit(f"span {a}-{b}: {got} of {b - a} frames went through")
        os.replace(tmp, seg)
        stats.write_text(json.dumps(piece))
        redrawn += piece["redrawn"]
        bad_fit += piece["bad_fit"]
        cut_by_canvas += piece["cut_by_canvas"]
        for k, v in piece["top_drawn"].items():
            if k in fit:
                fit[k]["top_drawn"] = v
    t_pass2 = time.time() - t2

    # ---- join: the pieces, black between them (--keep), the input's sound and timecode ----
    blacks: dict[int, str] = {f2: str(parts / f"black{f2}.mp4") for f2 in [1 << j for j in range(24)]
                              if (parts / f"black{f2}.mp4").exists()}

    def join(files: list[str], out: str, extra: list[str]) -> None:
        lst = parts / "list.txt"
        lst.write_text("".join("file '" + f.replace("'", "'\\''") + "'\n" for f in files))
        run_ffmpeg(["-f", "concat", "-safe", "0", "-i", str(lst), *extra, "-video_track_timescale", timescale,
                    "-f", "mp4", out])

    def black(cnt: int) -> list[str]:
        if cnt and 1 not in blacks:
            blacks[1] = str(parts / "black1.mp4")
            run_ffmpeg(["-f", "lavfi", "-i", f"color=black:s={w}x{H2}:r={rate}", "-frames:v", "1", *venc, blacks[1]])
        out, k = [], 1
        while k <= cnt:
            if k not in blacks:
                tmp = str(parts / f".black{k}.mp4")
                join([blacks[k // 2]] * 2, tmp, ["-c", "copy"])
                blacks[k] = str(parts / f"black{k}.mp4")
                os.replace(tmp, blacks[k])
            if cnt & k:
                out.append(blacks[k])
            k *= 2
        return out[::-1]

    files: list[str] = []
    if args.keep:
        cur = 0
        for a, b in pieces:
            files += black(a - cur) + [str(parts / f"piece-{a}-{b}.mp4")]
            cur = b
        files += black(n - cur)
        want = n
    else:
        files = [str(parts / f"piece-{a}-{b}.mp4") for a, b in pieces]
        want = sum(b - a for a, b in pieces)
    if args.range:
        a0, b0 = pieces[0]
        aud = ["-ss", f"{a0 / fps:.6f}", "-t", f"{(b0 - a0) / fps:.6f}", "-i", args.input]
    else:
        aud = ["-i", args.input]
    tc = ["-timecode", info["timecode"]] if info["timecode"] and not args.range else []
    tmp_out = str(Path(args.output).with_name(".tmp-" + Path(args.output).name))
    join(files, tmp_out, [*aud, "-map", "0:v", "-map", "1:a?", "-c", "copy", "-map_metadata", "1", *tc,
                          *([] if args.x264 else ["-tag:v", "hvc1"])])
    got = int(subprocess.check_output(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-count_packets", "-show_entries", "stream=nb_read_packets",
         "-of", "csv=p=0", tmp_out], text=True).strip().strip(","))
    if got != want:
        sys.exit(f"joined {got} frames, wanted {want}: see {parts}")
    os.replace(tmp_out, args.output)
    if not args.keep:
        shutil.rmtree(parts, ignore_errors=True)
    carry_words(args.input, args.output, bool(args.range))

    # ---- the record ----
    def runs(ks: list[int]) -> list[list[int]]:
        out: list[list[int]] = []
        for k in sorted(ks):
            if out and k == out[-1][1]:
                out[-1][1] = k + 1
            else:
                out.append([k, k + 1])
        return out

    ab = os.path.abspath
    argv = [ab(args.input), ab(args.output), "--top", args.top, "--pad", str(args.pad)]
    argv += ["--keep", ab(args.keep)] if args.keep else []
    argv += ["--range", args.range] if args.range else []
    argv += ["--no-blur"] if args.no_blur else []
    argv += ["--matte", ab(args.matte)] if args.matte else []
    argv += ["--x264", "--crf", str(args.crf)] if args.x264 else ["--q", str(args.q), "--bitrate", args.bitrate]
    ms = lambda a, b: [round(a * 1000 / fps), round(b * 1000 / fps)]  # noqa: E731
    el = time.time() - t_start
    med = lambda xs: round(1000 * float(np.median(xs)), 1) if xs else None  # noqa: E731
    p95 = lambda xs: round(1000 * float(np.percentile(xs, 95)), 1) if xs else None  # noqa: E731
    rec = {
        "tool": "prep headroom", "version": VERSION,
        "source": {"file": ab(args.input), "size": st.st_size, "mtime": st.st_mtime, "width": w, "height": h,
                   "frames": n, "rate": rate},
        "output": {"file": ab(args.output), "width": w, "height": H2, "top": N,
                   "sourceRect": [0, N, w, h]},
        "params": {"top": args.top, "blur": blur, "kblur": 0.5 if blur else 0, "soft": 0.7 if blur else 0,
                   "matte": ab(args.matte) if args.matte else "apple-vision-person/balanced", "keep": args.keep and ab(args.keep),
                   "pad": args.pad if args.keep else None, "range": args.range},
        "processedMs": [ms(a, b) for a, b in spans],
        "frames": {"processed": len(at), "clipped": len(clipped), "redrawn": len(redrawn),
                   "capCutByNewTop": cut_by_canvas, "badFit": len(bad_fit), "bank": len(bank)},
        "redrawn": runs(redrawn),
        "badFit": runs(bad_fit),
        "timing": {"total_s": round(el, 1), "pass1_matte_and_outline_s": round(t_matte_profile, 1),
                   "outline_ms_median": med(tprof), "fit_s": round(t_fit, 2), "pass2_s": round(t_pass2, 1),
                   "frame_ms_median": med(tpatch), "frame_ms_p95": p95(tpatch),
                   "clipped_frame_ms_median": med(tpatch_clipped), "clipped_frame_ms_p95": p95(tpatch_clipped)},
        "argv": argv,
        "fit": [fit[k] for k in sorted(fit)],
    }
    recp = Path(args.output + ".headroom.json")
    if not tpatch and recp.exists():  # every piece reused: keep the timings of the run that drew them
        prev = json.loads(recp.read_text()).get("timing", {})
        rec["timing"] = {**prev, "last_run_s": round(el, 1)}
    recp.write_text(json.dumps(rec, indent=1))
    side = Path(args.output + ".keeps.json")
    if args.keep:
        # studio's compile replays argv with this script when the cut grows past processedMs (ensureKeepCoverage)
        side.write_text(json.dumps({"msm": ab(args.keep), "processedMs": rec["processedMs"], "argv": argv,
                                    "script": "scripts/prep-headroom.py"}, indent=2))
    else:
        side.unlink(missing_ok=True)
    if args.debug:
        if shots or strip:
            debug_sheet(args.output + ".debug.jpg", shots, sorted(strip, key=lambda x: x[0]), N)
            print(f"  debug sheet: {args.output}.debug.jpg", file=sys.stderr)
        else:
            print("  debug: no clipped frames, no sheet", file=sys.stderr)
    if cut_by_canvas:
        print(f"  ⚠ {cut_by_canvas} frames: the cap reaches past the new top; a larger --top would show all of it",
              file=sys.stderr)
    if bad_fit:
        print(f"  ⚠ {len(bad_fit)} clipped frames cut below the crown (the seam is not cap): the plain band only, "
              "no cap drawn (badFit in the record)", file=sys.stderr)
    print(f"done: {len(at)} frames ({len(redrawn)} redrawn) → {args.output} ({w}x{H2}) in {el:.0f}s; "
          f"{1000 * el / max(len(at), 1):.0f} ms a frame", file=sys.stderr)


if __name__ == "__main__":
    main()
