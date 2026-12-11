#!/usr/bin/env python3
"""Grade + whiten a talking-head take in one pass: white balance + levels (the `lightgrade` curve)
and teeth whitening. `just prep whiten` runs this.

  1. one decode + one encode: the grade rides in the decoder's -vf;
  2. teeth work only in a crop around the mouth; face landmarks on a downscaled copy;
  3. hevc_videotoolbox (hardware) encode; decode, face landmarks and encode overlap (a reader and a
     writer thread around the frame loop).
  Measured 2026-11-17 against the old lightgrade video → whiten-teeth.py chain: 21 s vs 99 s per
  10 s of 4K, a tenth the size, PSNR 47 dB vs an x264 encode of the same frames. 2026-11-18, M3 Pro:
  the hardware encoder is the ceiling (-prio_speed 1: 86 fps at 4K against 44, same PSNR; two
  encodes at once share it), software decode is 3-7x faster than VideoToolbox's (--hwdec to switch).

  4. --keep <file>.edits.msm: only the cut. A take pulled from Descript is mostly unused; this
     processes the keep ranges + --pad (2 s) and writes black elsewhere (same length and timing),
     plus OUTPUT.keeps.json. The black is one encoded frame copied, never encoded per frame (it was
     80% of the run on a 17-minute take: 25 000 frames through the encoder); each keep is its own
     encode and the pieces are joined by stream copy. The pieces stay in OUTPUT.parts/, so a run
     against a changed cut encodes only the frames it has not graded yet. OUTPUT.keeps.json holds
     the ranges + the exact command: studio's render replays it when a Descript re-edit reaches
     past the ranges (ensureKeepCoverage, src/commands/pipeline.ts).

Usage (studio venv; or `just prep whiten IN OUT [flags]`):
  grade-whiten.py raw.mp4 head.mp4 --keep cut.edits.msm --audio enhanced.wav --strength 0.6
  grade-whiten.py raw.mp4 check.mp4 --range 60-70        # a 10 s preview first
  grade-whiten.py raw.mp4 out.mp4 --no-grade             # teeth only (e.g. after `prep lut`)
  grade-whiten.py raw.mp4 out.mp4 --no-whiten            # colour only
  grade-whiten.py raw.mp4 mask.mp4 --debug --range 60-70 # paint the teeth mask magenta

  --strength 0..1 how much yellow to remove (default 0.9)   --lift L* lift on the teeth (default 12)
  --q hevc quality 1..100 (default 80)   --x264 [--crf N] CPU encode instead   --hwdec VideoToolbox decode

The grade is sampled from the FULL input (default 25% in, --at to choose), even with --range or
--keep, so a preview grades exactly like the full pass. The landmark model (3.7 MB) downloads on
first run to scripts/face_landmarker.task.
"""

import argparse
import json
import os
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from fractions import Fraction
from pathlib import Path

import cv2
import mediapipe as mp
import numpy as np
from mediapipe.tasks import python as mpp
from mediapipe.tasks.python import vision

MODEL_URL = "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/latest/face_landmarker.task"
MODEL_PATH = Path(__file__).resolve().parent / "face_landmarker.task"
INNER_LIPS = [78, 95, 88, 178, 87, 14, 317, 402, 318, 324, 308, 415, 310, 311, 312, 13, 82, 81, 80, 191]
PAD = 32  # px around the lip polygon; > the blur reach, so cropped == full-frame result


def probe(path: str) -> tuple[int, int, str, float, int]:
    out = subprocess.check_output(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,r_frame_rate,duration,nb_frames",
         "-show_entries", "format=duration", "-of", "json", path]
    )
    j = json.loads(out)
    s = j["streams"][0]
    dur = float(j["format"]["duration"])
    # nb_frames, unless it disagrees with the displayed duration (edit-list pre-roll on a stream-copied cut)
    f = float(Fraction(s["r_frame_rate"]))
    n = round(float(s.get("duration") or dur) * f)
    if s.get("nb_frames") and abs(int(s["nb_frames"]) - n) < f / 2:
        n = int(s["nb_frames"])
    return s["width"], s["height"], s["r_frame_rate"], dur, n


def keep_frames(msm: str, fps: Fraction, n: int, pad: float) -> list[tuple[int, int]]:
    """Frame ranges [a, b) to process: the .msm keeps (sourceStartMs-sourceEndMs), padded, merged."""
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
        if a <= merged[-1][1] + 3 * fps:  # gaps under 3 s: cheaper to process than to black out
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])
    return [(a, b) for a, b in merged]


def grade_filter(src: str, at: float) -> str:
    """The lightgrade curve for one frame of src — delegated to lightgrade so there's one source of truth."""
    # STUDIO_LIGHTGRADE names another lightgrade; the one beside this script runs in this Python (pillow + numpy)
    override = os.environ.get("STUDIO_LIGHTGRADE")
    tool = [override] if override else [sys.executable, str(Path(__file__).resolve().parent / "lightgrade")]
    with tempfile.TemporaryDirectory() as d:
        png = os.path.join(d, "f.png")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", str(at), "-i", src, "-frames:v", "1", png], check=True)
        return subprocess.check_output([*tool, "filter", png], text=True).strip()


def lip_box(lm, w: int, h: int):
    """(poly in full-frame px, crop box x0,y0,x1,y1) or None if the mouth is closed."""
    poly = np.array([[lm[k].x * w, lm[k].y * h] for k in INNER_LIPS], np.int32)
    x0, y0 = poly.min(0)
    x1, y1 = poly.max(0)
    if x1 - x0 <= 4 or y1 - y0 <= 2:
        return None
    return poly, (max(x0 - PAD, 0), max(y0 - PAD, 0), min(x1 + PAD + 1, w), min(y1 + PAD + 1, h))


def union(a, b):
    return (min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3]))


def teeth_mask(crop: np.ndarray, poly: np.ndarray) -> np.ndarray:
    """Feathered 0..1 teeth mask on the crop (poly in crop coords): bright, not-red pixels inside the inner lips."""
    h, w = crop.shape[:2]
    mask = np.zeros((h, w), np.float32)
    region = np.zeros((h, w), np.uint8)
    cv2.fillPoly(region, [poly], 255)
    inside = region > 0
    if inside.sum() <= 20:
        return mask
    lab = cv2.cvtColor(crop, cv2.COLOR_BGR2LAB).astype(np.float32)
    L, A = lab[..., 0] * (100 / 255), lab[..., 1] - 128
    thr = max(np.percentile(L[inside], 40), 35)
    teeth = inside & (L > thr) & (A < 18)
    m = cv2.GaussianBlur(teeth.astype(np.float32) * 255, (0, 0), 2.0) / 255.0
    ring = cv2.GaussianBlur(region.astype(np.float32), (0, 0), 1.5) / 255.0
    return m * ring


def whiten(crop: np.ndarray, mask: np.ndarray, strength: float, lift: float) -> np.ndarray:
    lab = cv2.cvtColor(crop, cv2.COLOR_BGR2LAB).astype(np.float32)
    b = lab[..., 2]
    lab[..., 2] = b - mask * strength * np.maximum(b - 128, 0)
    a = lab[..., 1]
    lab[..., 1] = a - mask * strength * 0.3 * (a - 128)
    lab[..., 0] = np.clip(lab[..., 0] + mask * lift * (255 / 100), 0, 255)
    return cv2.cvtColor(np.clip(lab, 0, 255).astype(np.uint8), cv2.COLOR_LAB2BGR)


def main() -> None:
    ap = argparse.ArgumentParser(description="Grade + whiten a talking-head take in one pass.")
    ap.add_argument("input")
    ap.add_argument("output")
    ap.add_argument("--strength", type=float, default=0.9)
    ap.add_argument("--lift", type=float, default=12)
    ap.add_argument("--range", help="only this span, seconds A-B (a preview clip)")
    ap.add_argument("--keep", help="a .edits.msm: process only its keep ranges (+--pad); every other frame is black, "
                    "length and timing unchanged. Writes OUTPUT.keeps.json listing what was processed")
    ap.add_argument("--audio", help="take the sound from this file instead of INPUT's (e.g. the Auphonic wav); AAC 256k")
    ap.add_argument("--pad", type=float, default=2.0, help="seconds processed either side of each keep (default 2)")
    ap.add_argument("--debug", action="store_true", help="paint the mask magenta instead of whitening")
    ap.add_argument("--no-whiten", action="store_true", help="grade only (no face landmarks, no teeth)")
    g = ap.add_mutually_exclusive_group()
    g.add_argument("--no-grade", action="store_true", help="skip the lightgrade curve")
    g.add_argument("--grade-filter", help="use this ffmpeg filter instead of computing one")
    ap.add_argument("--at", type=float, help="seconds into the full input to sample the grade (default 25%%)")
    ap.add_argument("--detect-width", type=int, default=960, help="width to run face landmarks at (0 = full)")
    # 80, not 65: at 65 the graded take kept 78% of its fine detail (69% in a punch-in) and at 80 93% (88%), for about
    # six times the file (scripts/quality-bench.py). 95 is ten times larger again for two more points.
    ap.add_argument("--q", type=int, default=80, help="hevc_videotoolbox constant quality 1..100 (default 80)")
    ap.add_argument("--hwdec", action="store_true", help="VideoToolbox decode: slower than software (103 vs 375 fps at 4K), but leaves the CPU free")
    ap.add_argument("--swdec", action="store_true", help=argparse.SUPPRESS)  # the default now; old .keeps.json argv may carry it
    ap.add_argument("--x264", action="store_true", help="libx264 crf 16 instead of hardware HEVC (A/B)")
    ap.add_argument("--crf", type=int, default=16, help="with --x264: its crf (default 16; 4 is near-lossless, for scripts/quality-bench.py)")
    args = ap.parse_args()
    if sys.platform != "darwin":  # no VideoToolbox off the Mac (e.g. a cloud render box): CPU paths
        args.x264, args.hwdec = True, False

    if not 0 <= args.strength <= 1:
        sys.exit("--strength wants 0..1")
    if args.keep and args.range:
        sys.exit("--keep and --range don't combine")
    w, h, rate, dur, nframes = probe(args.input)
    fps = Fraction(rate)
    keeps = keep_frames(args.keep, fps, nframes, args.pad) if args.keep else None
    seek: list[str] = []
    if args.range:
        a, b = (float(x) for x in args.range.split("-"))
        if not b > a:
            sys.exit(f"--range {args.range}: end must be after start")
        seek = ["-ss", str(a), "-t", str(b - a)]

    filt = None
    vf = "setpts=PTS-STARTPTS"
    if keeps:  # each span gets its own seeked decoder (below); the gaps are never decoded, only written black
        vf = "null"
        done = sum(b - a for a, b in keeps)
        print(f"  keep: {len(keeps)} spans, {done / fps:.0f}s of {nframes / fps:.0f}s ({100 * done / nframes:.0f}%)", file=sys.stderr)
    if not args.no_grade:
        filt = args.grade_filter or grade_filter(args.input, args.at if args.at is not None else dur * 0.25)
        print(f"  grade: {filt}", file=sys.stderr)
        vf += "," + filt

    if not MODEL_PATH.exists():
        import urllib.request
        print(f"  downloading face landmark model to {MODEL_PATH}...", file=sys.stderr)
        urllib.request.urlretrieve(MODEL_URL, MODEL_PATH)
    landmarker = vision.FaceLandmarker.create_from_options(
        vision.FaceLandmarkerOptions(
            base_options=mpp.BaseOptions(model_asset_path=str(MODEL_PATH)), running_mode=vision.RunningMode.VIDEO, num_faces=1
        )
    )
    dw = args.detect_width if 0 < args.detect_width < w else w
    dh = round(h * dw / w)

    def decoder(a: int | None = None, b: int | None = None):
        if a is None:  # the whole input (or --range)
            cmd = [*seek, "-i", args.input, "-vf", vf, "-r", rate]
        else:  # frames [a, b): exact input seek to just before frame a, then exactly b - a frames
            cmd = ["-ss", f"{(a - 0.5) / fps:.6f}", "-i", args.input, "-vf", vf, "-fps_mode", "passthrough",
                   "-frames:v", str(b - a)]
        hw = ["-hwaccel", "videotoolbox"] if args.hwdec else []
        return subprocess.Popen(["ffmpeg", "-v", "error", *hw, *cmd, "-f", "rawvideo", "-pix_fmt", "bgr24", "-"],
                                stdout=subprocess.PIPE)
    tmp_out = str(Path(args.output).with_name(".tmp-" + Path(args.output).name))  # swapped in when complete
    aud = (["-i", args.audio, "-map", "1:a", "-c:a", "aac", "-b:a", "256k"] if args.audio
           else [*seek, "-i", args.input, "-map", "1:a?", "-c:a", "copy"])
    # -prio_speed 1: the hardware encoder's fast mode, 86 fps at 4K against 44, PSNR unchanged (42.23 vs 42.25 dB)
    venc = (["-c:v", "libx264", "-crf", str(args.crf), "-preset", "fast"] if args.x264
            else ["-c:v", "hevc_videotoolbox", "-q:v", str(args.q), "-prio_speed", "1", "-tag:v", "hvc1"])
    # one timescale for every piece, so stream-copied joins land on exact frame times
    timescale = str(fps.numerator if fps.denominator != 1 else fps.numerator * 1000)
    venc += ["-pix_fmt", "yuv420p", "-colorspace", "bt709", "-color_trc", "bt709", "-color_primaries", "bt709",
             "-color_range", "tv", "-video_track_timescale", timescale]

    def encoder(out: str, audio: bool):
        return subprocess.Popen(
            ["ffmpeg", "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{w}x{h}", "-r", rate, "-i", "-",
             *(aud if audio else []), "-map", "0:v", *venc, "-f", "mp4", out], stdin=subprocess.PIPE)

    nbytes = w * h * 3
    free: queue.Queue = queue.Queue()  # frame buffers, recycled: decoded in place, edited in place
    for _ in range(6):
        free.put(bytearray(nbytes))
    prev = None  # (box, mask) — the temporally smoothed mask from the last frame, in its own crop
    t0 = time.time()

    def process(i: int, frame: np.ndarray) -> None:
        nonlocal prev
        if (i + 1) % 300 == 0:
            print(f"  frame {i + 1} ({float((i + 1) / fps):.0f} s in, {time.time() - t0:.0f}s elapsed)", file=sys.stderr)
        if args.no_whiten:
            return
        small = cv2.resize(frame, (dw, dh), interpolation=cv2.INTER_AREA) if dw != w else frame
        rgb = cv2.cvtColor(small, cv2.COLOR_BGR2RGB)
        res = landmarker.detect_for_video(mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb), int(i * 1000 / fps))
        lb = lip_box(res.face_landmarks[0], w, h) if res.face_landmarks else None

        box = lb[1] if lb else None
        if prev is not None:
            box = union(box, prev[0]) if box else prev[0]
        if box is not None:
            x0, y0, x1, y1 = box
            crop = frame[y0:y1, x0:x1]
            mask = teeth_mask(crop, lb[0] - [x0, y0]) if lb else np.zeros(crop.shape[:2], np.float32)
            if prev is not None:  # 0.6 now + 0.4 last frame: temporal smoothing against flicker
                (px0, py0, px1, py1), pm = prev
                mask *= 0.6
                mask[py0 - y0:py1 - y0, px0 - x0:px1 - x0] += 0.4 * pm
            prev = (box, mask) if mask.max() > 1e-3 or lb else None
            if args.debug:
                crop[..., 2] = np.clip(crop[..., 2] + mask * 120, 0, 255).astype(np.uint8)
                crop[..., 0] = np.clip(crop[..., 0] - mask * 60, 0, 255).astype(np.uint8)
            elif mask.max() > 0.01:
                crop[:] = whiten(crop, mask, args.strength, args.lift)

    def pump(dec, enc, first: int, count: int | None) -> int:
        """Frames dec → process → enc, the three overlapped: a reader thread fills buffers, this thread
        does the teeth in order, a writer thread feeds the encoder. Returns how many frames went through."""
        todo: queue.Queue = queue.Queue()
        done: queue.Queue = queue.Queue()
        broke: list[Exception] = []

        def reader() -> None:
            k = 0
            while count is None or k < count:
                buf = free.get()
                view, got = memoryview(buf), 0
                while got < nbytes and (n := dec.stdout.readinto(view[got:])):
                    got += n
                if got < nbytes:
                    free.put(buf)
                    break
                todo.put(buf)
                k += 1
            todo.put(None)

        def writer() -> None:
            while (buf := done.get()) is not None:
                if not broke:
                    try:
                        enc.stdin.write(buf)
                    except OSError as e:  # the encoder died: keep draining so nothing blocks, report below
                        broke.append(e)
                free.put(buf)

        threads = [threading.Thread(target=reader, daemon=True), threading.Thread(target=writer, daemon=True)]
        for t in threads:
            t.start()
        i = first
        while (buf := todo.get()) is not None:
            process(i, np.frombuffer(buf, np.uint8).reshape(h, w, 3))
            done.put(buf)
            i += 1
        done.put(None)
        for t in threads:
            t.join()
        if broke:
            sys.exit(f"encoder gave out: {broke[0]}")
        return i - first

    def run(cmd: list[str]) -> None:
        if subprocess.run(["ffmpeg", "-y", "-v", "error", *cmd]).returncode:
            sys.exit("ffmpeg failed")

    failed = False
    if keeps is None:
        dec = decoder()
        enc = encoder(tmp_out, audio=True)
        i = pump(dec, enc, 0, None)
        failed = dec.wait() != 0
        enc.stdin.close()
        failed |= enc.wait() != 0
    else:
        # Each stretch of the cut is its own encode, kept in OUTPUT.parts/ as piece-<a>-<b>.mp4 (frames
        # [a, b)); the gaps are one encoded black frame, copied (doubled up into 2, 4, 8... frame
        # files), never run through the encoder. Stream copy joins the lot. A later run with a
        # changed cut encodes only the frames no piece covers, and joins again: a Descript re-edit
        # costs its new seconds, not the whole cut. A different input or setting starts over.
        parts = Path(args.output + ".parts")
        st = os.stat(args.input)
        sig = json.dumps([os.path.abspath(args.input), st.st_size, st.st_mtime_ns, vf, venc, args.strength, args.lift,
                          args.detect_width, args.debug, args.no_whiten, w, h, rate])
        sig_path = parts / "settings.json"
        if not (sig_path.exists() and sig_path.read_text() == sig):
            shutil.rmtree(parts, ignore_errors=True)
            parts.mkdir()
            sig_path.write_text(sig)
        pieces = sorted(tuple(int(x) for x in f.stem.split("-")[1:]) for f in parts.glob("piece-*-*.mp4"))
        blacks = {int(f.stem[5:]): str(f) for f in parts.glob("black*.mp4")}

        def join(files: list[str], out: str, extra: list[str]) -> None:
            lst = parts / "list.txt"
            lst.write_text("".join("file '" + f.replace("'", "'\\''") + "'\n" for f in files))
            run(["-f", "concat", "-safe", "0", "-i", str(lst), *extra, "-video_track_timescale", timescale, "-f", "mp4", out])

        def black(n: int) -> list[str]:
            """n black frames, as a list of files."""
            if n and 1 not in blacks:
                blacks[1] = str(parts / "black1.mp4")
                run(["-f", "lavfi", "-i", f"color=black:s={w}x{h}:r={rate}", "-frames:v", "1", *venc, blacks[1]])
            out, k = [], 1
            while k <= n:
                if k not in blacks:
                    tmp = str(parts / f".black{k}.mp4")
                    join([blacks[k // 2]] * 2, tmp, ["-c", "copy"])
                    blacks[k] = str(parts / f"black{k}.mp4")
                    os.replace(tmp, blacks[k])
                if n & k:
                    out.append(blacks[k])
                k *= 2
            return out[::-1]

        # what the cut needs that no piece has
        missing: list[tuple[int, int]] = []
        for a, b in keeps:
            cur = a
            for pa, pb in pieces:
                if pb <= cur or pa >= b:
                    continue
                if pa > cur:
                    missing.append((cur, pa))
                cur = max(cur, pb)
            if cur < b:
                missing.append((cur, b))
        if pieces:
            print(f"  pieces: {sum(b - a for a, b in pieces) / fps:.0f}s already graded, "
                  f"{sum(b - a for a, b in missing) / fps:.1f}s new", file=sys.stderr)
        for a, b in missing:
            prev = None
            seg = parts / f"piece-{a}-{b}.mp4"
            tmp = str(parts / f".{seg.name}")  # swapped in when whole: a killed run leaves no half piece
            dec, enc = decoder(a, b), encoder(tmp, audio=False)
            if (n := pump(dec, enc, a, b - a)) != b - a:
                sys.exit(f"decoder gave out at frame {a + n} (span {a}-{b})")
            dec.stdout.close()
            ok = dec.wait() in (0, -13)  # -13: SIGPIPE, harmless if it had a frame left over
            enc.stdin.close()
            if enc.wait() or not ok:
                sys.exit("ffmpeg failed")
            os.replace(tmp, seg)
            pieces.append((a, b))
        pieces.sort()

        files: list[str] = []
        i = 0
        for a, b in pieces:
            files += black(a - i) + [str(parts / f"piece-{a}-{b}.mp4")]
            i = b
        files += black(nframes - i)
        i = nframes
        join(files, tmp_out, [*aud, "-map", "0:v", "-c:v", "copy", *([] if args.x264 else ["-tag:v", "hvc1"])])
        got = int(subprocess.check_output(
            ["ffprobe", "-v", "error", "-select_streams", "v:0", "-count_packets", "-show_entries",
             "stream=nb_read_packets", "-of", "csv=p=0", tmp_out], text=True).strip().strip(","))
        if got != nframes:
            sys.exit(f"joined {got} frames, the take has {nframes}: see {parts}")
        # every piece is in the file, whether or not this cut still uses it
        keeps = []
        for a, b in pieces:
            if keeps and a <= keeps[-1][1]:
                keeps[-1] = (keeps[-1][0], max(keeps[-1][1], b))
            else:
                keeps.append((a, b))
    if failed:
        sys.exit("ffmpeg failed")
    os.replace(tmp_out, args.output)
    side = Path(args.output + ".keeps.json")
    if keeps:
        # argv replays this exact grade against a newer cut: studio runs it when the .msm grows past processedMs
        ab = os.path.abspath
        argv = [ab(args.input), ab(args.output), "--keep", ab(args.keep), "--pad", str(args.pad),
                "--strength", str(args.strength), "--lift", str(args.lift), "--q", str(args.q),
                "--detect-width", str(args.detect_width)]
        argv += ["--no-grade"] if filt is None else ["--grade-filter", filt]
        argv += ["--audio", ab(args.audio)] if args.audio else []
        argv += ["--x264"] if args.x264 else []
        side.write_text(json.dumps({
            "msm": ab(args.keep), "processedMs": [[round(a * 1000 / fps), round(b * 1000 / fps)] for a, b in keeps],
            "argv": argv}, indent=2))
    else:  # a full pass: nothing is black any more
        side.unlink(missing_ok=True)
        shutil.rmtree(args.output + ".parts", ignore_errors=True)
    el = time.time() - t0
    print(f"done: {i} frames → {args.output} in {el:.0f}s ({float(i / fps) / max(el, 1e-9):.2f}x realtime)", file=sys.stderr)


if __name__ == "__main__":
    main()
