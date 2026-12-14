#!/usr/bin/env python3
"""Measure how far a talking head's picture is from its voice, from the lips themselves.

On p, b and m the lips shut and then part, and the sound's high band jumps back at the instant they
part. This finds every short lip closure in the picture (MediaPipe face landmarks, the gap between
the inner lips on every frame) and the matching jump in the audio, and reports lip release minus
audio onset. Wrong pairings scatter evenly; the real offset is one sharp peak about 17 ms wide.

It needs no transcript, clap or reference. It reads each frame's own timestamp, because recordings
are not always evenly spaced. Validated 2026-11-24 on the GRID corpus (studio speech in sync): two
speakers read +7 and -1 ms, and an injected delay moves the reading by the same amount
(docs/architecture.md § Lip sync).

By default it reads four 45 s windows, the most talkative in each quarter of the take: decoding the
picture is nearly all the cost, and three minutes of speech already reads to a few ms. A take with too
few lip events in the windows is read in full.

A finished video moves the head: full frame, then a small picture-in-picture in a corner, then a column,
with slides in between. When the face is not in one place through the file (or only a small-face search
finds it), it follows the face: it locates it twice a second, splits the file into stretches where the face
box holds still (a jump starts a new one), crops each stretch at the file's full resolution, and checks on
every frame that the face it reads is the stretch's face. Stretches with no face are skipped. A file under
five minutes is read whole. The report adds how much of the file had a readable face, the offset per time
bucket and per stretch, and a fitted trend in ms per minute.

Usage:
  measure-lipsync.py VIDEO [--audio WAV] [--faces VIDEO.faces.json] [--full] [--crop auto|fixed|follow]
                     [--shift-ms N] [--json]

  --audio      measure the picture against this sound instead of the video's own track
  --faces      a face-bounds file (ours or a sidecar's) to find the face from; else it is detected
  --full       read the whole take, not the windows
  --crop       fixed: one crop for the whole take; follow: the crop follows the face; auto (default): follow
               only when the face moves between samples
  --shift-ms   delay the audio by N ms first: a check that a known shift shows up
  --json       print the result as one JSON object on stdout (progress goes to stderr)

Result: offsetMs > 0 means the picture is LATE (the sound comes first); < 0 means it is early.
"""

import argparse
import json
import statistics
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np

SCRIPT_DIR = Path(__file__).resolve().parent
MODEL_PATH = SCRIPT_DIR / "face_landmarker.task"
MODEL_URL = "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/latest/face_landmarker.task"
CROP_PX = 512     # the landmark model's input is 256 px; the crop only has to hold the face
FACE_MARGIN = 2.1  # crop side, in face heights: room for the head to move through the take
PEAK_MS = 80      # width of the window the true pairings fall in
MIN_EVENTS = 20   # fewer lip events than this in the peak is not a reading
WINDOWS = 4       # sampled windows, one per quarter of the take
WINDOW_S = 45
ENOUGH_EVENTS = 30  # a sampled reading with fewer than this is redone on the whole take
DETECT_MODEL_PATH = SCRIPT_DIR / "blaze_face_short_range.tflite"
STABLE_SHARE = 0.9  # auto follows the face when fewer of the samples than this sit in one stable stretch
SHORT_S = 300       # a followed file shorter than this is read whole
LOCATE_FPS = 2      # follow mode: face boxes a second
SMALL_FACE_PX = 90  # follow mode: a face shorter than this (in the file) rarely gives lip events (the 1080p cut-v3 PiP gave none)
LOCATE_W = 1920     # ...found on the frame scaled to this width (or the file's own, if smaller)
FOLLOW_MARGIN = 2.6  # follow mode: crop side in face heights (a detector box is shorter than the landmarks' face)
MIN_TREND_EVENTS = 15
MIN_TREND_SPAN_S = 30
SEEK_JOBS = 6       # single-frame seeks run at once (each its own ffmpeg, decoding 4K from the keyframe before it)
LANDMARK_JOBS = 4   # landmark models reading the crop's frames at once (each frame on its own, so the same result)
AHEAD = 64          # frames handed to the landmark models before the oldest is collected


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


def grab_frames(video: Path, times: list[float], dw: int, dh: int):
    """(t, the frame at t scaled to dw x dh as RGB bytes, or None) for each time, in order. Each is a seek of its
    own; SEEK_JOBS of them run at once, and no more than that are held ahead of the caller."""
    from collections import deque
    from concurrent.futures import ThreadPoolExecutor

    def one(t: float) -> bytes | None:
        buf = subprocess.run(
            ["ffmpeg", "-v", "error", "-ss", f"{t:.2f}", "-i", str(video), "-frames:v", "1",
             "-vf", f"scale={dw}:{dh}", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True).stdout
        return buf if len(buf) == dw * dh * 3 else None

    with ThreadPoolExecutor(SEEK_JOBS) as ex:
        pending: deque = deque()
        it = iter(times)
        for t in it:
            pending.append((t, ex.submit(one, t)))
            if len(pending) >= SEEK_JOBS:
                break
        while pending:
            t, fut = pending.popleft()
            nxt = next(it, None)
            if nxt is not None:
                pending.append((nxt, ex.submit(one, nxt)))
            yield t, fut.result()


def detect_landmarks_in_order(frames, make):
    """The landmark result for each RGB frame of an iterable, in order, from LANDMARK_JOBS models at once (one per
    thread, made by make()). IMAGE mode reads every frame on its own, so this is the same as one model in turn."""
    import threading
    from collections import deque
    from concurrent.futures import ThreadPoolExecutor

    import mediapipe as mp

    local, made, lock = threading.local(), [], threading.Lock()

    def one(frame):
        lm = getattr(local, "lm", None)
        if lm is None:
            lm = local.lm = make()
            with lock:
                made.append(lm)
        return lm.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=frame))

    try:
        with ThreadPoolExecutor(LANDMARK_JOBS) as ex:
            pending: deque = deque()
            for frame in frames:
                pending.append(ex.submit(one, frame))
                if len(pending) >= AHEAD:
                    yield pending.popleft().result()
            while pending:
                yield pending.popleft().result()
    finally:
        for lm in made:
            lm.close()


def probe(video: Path) -> tuple[int, int, float]:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:format=duration",
         "-of", "json", str(video)], capture_output=True, text=True, check=True).stdout
    d = json.loads(out)
    return d["streams"][0]["width"], d["streams"][0]["height"], float(d["format"]["duration"])


def face_box_from_file(faces: Path) -> tuple[float, float, float] | None:
    """Median face centre and height (fractions of the frame) from a face-bounds file."""
    raw = json.loads(faces.read_text())
    samples = (raw.get("data") or raw).get("samples", [])
    boxes = [s["faces"][0] for s in samples if s.get("faces")]
    if not boxes:
        return None
    return (statistics.median(b["x"] + b["width"] / 2 for b in boxes),
            statistics.median(b["y"] + b["height"] / 2 for b in boxes),
            statistics.median(b["height"] for b in boxes))


def landmark_samples(video: Path, w: int, h: int, dur: float) -> list[tuple[float, tuple[float, float, float] | None]]:
    """(time s, face centre x, y and height as fractions of the frame, or None) from the landmark model on a frame
    every 20 s (640 px wide)."""
    import mediapipe as mp
    from mediapipe.tasks.python import BaseOptions
    from mediapipe.tasks.python.vision import FaceLandmarker, FaceLandmarkerOptions, RunningMode

    dw = 640
    dh = round(h * dw / w / 2) * 2
    out: list[tuple[float, tuple[float, float, float] | None]] = []
    times = []
    t = min(5.0, dur / 2)
    while t < dur:
        times.append(t)
        t += 20
    with FaceLandmarker.create_from_options(FaceLandmarkerOptions(
            base_options=BaseOptions(model_asset_path=str(MODEL_PATH)), running_mode=RunningMode.IMAGE)) as lm:
        for t, buf in grab_frames(video, times, dw, dh):
            if buf is not None:
                img = mp.Image(image_format=mp.ImageFormat.SRGB, data=np.frombuffer(buf, np.uint8).reshape(dh, dw, 3).copy())
                res = lm.detect(img)
                if res.face_landmarks:
                    pts = res.face_landmarks[0]
                    xs, ys = [p.x for p in pts], [p.y for p in pts]
                    out.append((t, ((min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2, max(ys) - min(ys))))
                else:
                    out.append((t, None))
    return out


def face_box_detect(samples: list[tuple[float, tuple[float, float, float] | None]]) -> tuple[float, float, float] | None:
    """The median face centre and height of the landmark samples."""
    boxes = [b for _, b in samples if b is not None]
    if not boxes:
        return None
    return (statistics.median(b[0] for b in boxes), statistics.median(b[1] for b in boxes),
            statistics.median(b[2] for b in boxes))


def face_samples_from_file(faces: Path) -> list[tuple[float, tuple[float, float, float] | None]]:
    """(time s, face centre x, y and height as fractions, or None) for every sample of a face-bounds file."""
    raw = json.loads(faces.read_text())
    out = []
    for smp in (raw.get("data") or raw).get("samples", []):
        b = smp["faces"][0] if smp.get("faces") else None
        out.append((smp.get("timeMs", 0) / 1000, (b["x"] + b["width"] / 2, b["y"] + b["height"] / 2, b["height"]) if b else None))
    return out


# --- following the face (a finished video: the head changes size and place) ---------------------------------

def same_place(a: tuple[float, float, float], b: tuple[float, float, float]) -> bool:
    """Two face boxes (centre x, y and height, in pixels) are the same face in the same layout: the centre moved
    less than 0.6 face heights and the size changed less than 40%. A layout change moves or resizes it far more."""
    fh = min(a[2], b[2])
    return bool(fh > 0 and np.hypot(a[0] - b[0], a[1] - b[1]) < 0.6 * fh and max(a[2], b[2]) / fh < 1.4)


def stable_stretches(samples: list[tuple[float, tuple[float, float, float] | None]],
                     bridge: int = 2) -> list[list[tuple[float, tuple[float, float, float]]]]:
    """Runs of samples whose face box holds still (each against the run's last). A jump starts a new run. Up to
    `bridge` samples with no face, or with a stray box, do not break a run when the face is back in the same
    place after them (a detector miss, a blink of a slide); the per-frame check drops their frames. Boxes in
    pixels; the bridged samples are not in the run."""
    runs: list[list[tuple[float, tuple[float, float, float]]]] = []
    cur: list[tuple[float, tuple[float, float, float]]] = []
    i = 0
    while i < len(samples):
        t, b = samples[i]
        if cur and (b is None or not same_place(cur[-1][1], b)):
            ahead = next((j for j in range(i + 1, min(i + 1 + bridge, len(samples)))
                          if samples[j][1] is not None and same_place(cur[-1][1], samples[j][1])), None)
            if ahead is not None:
                i = ahead
                continue
            runs.append(cur)
            cur = []
        if b is not None:
            cur.append((t, b))
        i += 1
    if cur:
        runs.append(cur)
    return runs


def to_px(samples, w: int, h: int):
    return [(t, (b[0] * w, b[1] * h, b[2] * h) if b else None) for t, b in samples]


def stable_share(samples: list[tuple[float, tuple[float, float, float] | None]]) -> float:
    """The share of all samples in the longest stable stretch: 1 for a face that stays put the whole take."""
    if not samples:
        return 0.0
    runs = stable_stretches(samples)
    return max((len(r) for r in runs), default=0) / len(samples)


def segments_from(runs, step: float, dur: float, w: int, h: int, min_samples: int = 2) -> list[dict]:
    """A crop per stable stretch. Each reaches half a sample step past its first and last sample (the per-frame
    check drops any frame there that belongs to another layout) but never past the midpoint to the next run.
    side = FOLLOW_MARGIN face heights, plus however far the centre wanders, at the file's own resolution."""
    segs = []
    for k, run in enumerate(runs):
        if len(run) < min_samples:
            continue
        lo = run[0][0] - step / 2
        hi = run[-1][0] + step / 2
        if k > 0:
            lo = max(lo, (runs[k - 1][-1][0] + run[0][0]) / 2)
        if k + 1 < len(runs):
            hi = min(hi, (run[-1][0] + runs[k + 1][0][0]) / 2)
        lo, hi = max(lo, 0.0), min(hi, dur)
        cx = [b[0] for _, b in run]
        cy = [b[1] for _, b in run]
        fh = statistics.median(b[2] for _, b in run)
        wander = max(max(cx) - min(cx), max(cy) - min(cy))
        side = int(min(fh * FOLLOW_MARGIN + wander, w, h)) // 2 * 2
        x = int(min(max(statistics.median(cx) - side / 2, 0), w - side))
        y = int(min(max(statistics.median(cy) - side / 2, 0), h - side))
        segs.append({"from": lo, "to": hi, "crop": (side, x, y), "faceFrac": fh / h})
    return segs


def detect_boxes(det, img: np.ndarray) -> list[tuple[float, float, float, float]]:
    """Face boxes (centre x, y, height in this image's pixels, score) from the whole frame and from overlapping
    tiles: the detector sees the frame at 128 px, where a picture-in-picture face is a few pixels across."""
    import mediapipe as mp

    H, W = img.shape[:2]
    T = int(min(W, H) * 2 / 3)
    views = [(0, 0, W, H)]
    for ty in np.linspace(0, H - T, max(2, round(H / T * 1.5))).astype(int):
        for tx in np.linspace(0, W - T, max(2, round(W / T * 1.5))).astype(int):
            views.append((int(tx), int(ty), T, T))
    whole, tiles = [], []
    for i, (x, y, vw, vh) in enumerate(views):
        sub = np.ascontiguousarray(img[y:y + vh, x:x + vw])
        for d in det.detect(mp.Image(image_format=mp.ImageFormat.SRGB, data=sub)).detections:
            bb = d.bounding_box
            box = (x + bb.origin_x + bb.width / 2, y + bb.origin_y + bb.height / 2, float(bb.height), d.categories[0].score)
            (whole if i == 0 else tiles).append(box)
    return whole or tiles


def pick_face(boxes: list[tuple[float, float, float, float]]) -> tuple[float, float, float] | None:
    """The speaker: the largest confident face (an avatar on a slide is smaller)."""
    good = [b for b in boxes if b[3] >= 0.7]
    if not good:
        return None
    b = max(good, key=lambda b: b[2])
    return b[0], b[1], b[2]


def locate_faces(video: Path, w: int, h: int, ranges: list[tuple[float, float]], fps: float) -> list[tuple[float, tuple[float, float, float] | None]]:
    """(time s, face box in the file's pixels, or None) fps times a second through each range."""
    import mediapipe as mp
    from mediapipe.tasks.python import BaseOptions
    from mediapipe.tasks.python.vision import FaceDetector, FaceDetectorOptions, RunningMode

    if not DETECT_MODEL_PATH.exists():
        import urllib.request
        urllib.request.urlretrieve(
            "https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/latest/"
            "blaze_face_short_range.tflite", DETECT_MODEL_PATH)
    dw = min(LOCATE_W, w) // 2 * 2
    dh = round(h * dw / w / 2) * 2
    k = w / dw
    out: list[tuple[float, tuple[float, float, float] | None]] = []
    with FaceDetector.create_from_options(FaceDetectorOptions(
            base_options=BaseOptions(model_asset_path=str(DETECT_MODEL_PATH)), running_mode=RunningMode.IMAGE,
            min_detection_confidence=0.5)) as det:
        if fps < 0.5:  # a sparse look: seek to each sample rather than decode the whole file
            times = []
            for lo, hi in ranges:
                t = lo + 0.5 / fps
                while t < hi:
                    times.append(t)
                    t += 1 / fps
            for t, buf in grab_frames(video, times, dw, dh):
                b = pick_face(detect_boxes(det, np.frombuffer(buf, np.uint8).reshape(dh, dw, 3))) if buf is not None else None
                out.append((t, (b[0] * k, b[1] * k, b[2] * k) if b else None))
            return out
        for lo, hi in ranges:
            # the fps filter picks the frame nearest each sample time (software decode, as in lip_gaps)
            proc = subprocess.Popen(
                ["ffmpeg", "-v", "error", "-ss", f"{lo:.3f}", "-t", f"{hi - lo:.3f}", "-i", str(video), "-an",
                 "-vf", f"fps={fps},scale={dw}:{dh}", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                stdout=subprocess.PIPE)
            i = 0
            while True:
                buf = proc.stdout.read(dw * dh * 3)
                if len(buf) < dw * dh * 3:
                    break
                b = pick_face(detect_boxes(det, np.frombuffer(buf, np.uint8).reshape(dh, dw, 3)))
                out.append((lo + i / fps, (b[0] * k, b[1] * k, b[2] * k) if b else None))
                i += 1
            proc.wait()
    return out


def lip_gaps(video: Path, box: tuple[float, float, float] | None, w: int, h: int, work: Path,
             window: tuple[float, float] | None, crop_px: tuple[int, int, int] | None = None,
             geometry: list | None = None) -> tuple[np.ndarray, np.ndarray]:
    """(timestamp ms in the file's own time, lip gap / face height) for every frame of the window (or of the
    whole file). The face crop is written as a small video first: that keeps each frame's timestamp, which a
    raw pipe would lose. -copyts and a 1/90000 encoder clock keep those timestamps exact: without them a seek
    restarts the clock, and the encoder rounds every frame onto its frame-rate grid (up to 17 ms off)."""
    import cv2
    from mediapipe.tasks.python import BaseOptions
    from mediapipe.tasks.python.vision import FaceLandmarker, FaceLandmarkerOptions, RunningMode

    if crop_px:
        side, x, y = crop_px
    else:
        cx, cy, fh = box
        side = int(min(fh * h * FACE_MARGIN, w, h)) // 2 * 2
        x = int(min(max(cx * w - side / 2, 0), w - side))
        y = int(min(max(cy * h - side / 2, 0), h - side))
    crop = work / "face.mkv"
    seek = ["-ss", f"{window[0]:.3f}", "-t", f"{window[1] - window[0]:.3f}"] if window else []
    # software decode: VideoToolbox (-hwaccel) decodes the same pixels but 3x slower here, the 4K frames copied
    # back for the crop (4.7 s against 1.5 s for a 33 s 4K take on an M5 Pro; grade-whiten.py found the same)
    subprocess.run(
        ["ffmpeg", "-v", "error", "-y", *seek, "-copyts", "-i", str(video), "-an",
         "-vf", f"crop={side}:{side}:{x}:{y},scale={CROP_PX}:{CROP_PX}", "-fps_mode", "passthrough",
         "-enc_time_base", "1:90000", "-c:v", "libx264", "-preset", "veryfast", "-crf", "16", str(crop)], check=True)
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v", "-show_entries", "packet=pts_time",
                          "-of", "csv=p=0", str(crop)], capture_output=True, text=True, check=True).stdout
    pts = np.array(sorted(float(v.strip(",")) for v in out.split() if v.strip(","))) * 1000

    def frames():
        cap = cv2.VideoCapture(str(crop))
        try:
            while True:
                ok, frame = cap.read()
                if not ok:
                    return
                yield cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
        finally:
            cap.release()

    def make():
        return FaceLandmarker.create_from_options(FaceLandmarkerOptions(
            base_options=BaseOptions(model_asset_path=str(MODEL_PATH)), running_mode=RunningMode.IMAGE))

    gaps = []
    # each frame on its own (IMAGE mode): VIDEO mode smooths the landmarks across frames, which blurs a 2-frame
    # closure into the frames after it (half the lip events were lost, and the rest read late). That also lets
    # several models read the frames at once.
    for res in detect_landmarks_in_order(frames(), make):
        if res.face_landmarks:
            p = res.face_landmarks[0]
            # 13 / 14 = inner upper / lower lip centre; 10 / 152 = forehead top / chin
            gaps.append((p[14].y - p[13].y) / (p[152].y - p[10].y))
            if geometry is not None:
                geometry.append(((p[10].x + p[152].x) / 2, (p[10].y + p[152].y) / 2, p[152].y - p[10].y))
        else:
            gaps.append(np.nan)
            if geometry is not None:
                geometry.append(None)
    n = min(len(gaps), len(pts))
    return pts[:n], np.array(gaps[:n])


def high_band_db(audio: Path, work: Path, shift_ms: int) -> np.ndarray:
    """The audio's level above 2 kHz in dB, one value per ms."""
    from scipy.io import wavfile
    from scipy.signal import butter, sosfilt

    wav_path = work / "audio.wav"
    # first_pts=0: sample 0 of the wav is time 0 of the file. A track that starts late (or early) in its
    # container is padded (or trimmed) to say so; left alone, ffmpeg starts the wav at the track's first sample.
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(audio), "-vn", "-ac", "1", "-ar", "48000",
                    "-af", "aresample=async=1:first_pts=0", str(wav_path)], check=True)
    sr, wav = wavfile.read(wav_path)
    wav = wav.astype(np.float64) / 32768
    if shift_ms > 0:  # the sound later: silence in front
        wav = np.concatenate([np.zeros(sr * shift_ms // 1000), wav])
    elif shift_ms < 0:  # the sound earlier: its start dropped
        wav = wav[sr * -shift_ms // 1000 :]
    hp = sosfilt(butter(4, 2000, "hp", fs=sr, output="sos"), wav)
    hop = sr // 1000
    n = len(hp) // hop
    env = np.sqrt(np.convolve(hp ** 2, np.ones(4 * hop) / (4 * hop), "same")[: n * hop: hop])
    return 20 * np.log10(env + 1e-7)


def lip_releases(pts: np.ndarray, gap: np.ndarray, open_lvl: float | None = None) -> list[float]:
    """Times (ms) the lips part after a short closure in mid-speech: shut for 2-8 frames, open before and after.
    open_lvl is how open the lips are in speech; by default the 80th percentile of these gaps."""
    if open_lvl is None:
        open_lvl = np.nanpercentile(gap, 80)
    closed = gap < 0.12 * open_lvl
    out = []
    i = 1
    while i < len(gap) - 3:
        if closed[i] and not closed[i - 1]:
            j = i
            while j < len(gap) - 3 and closed[j]:
                j += 1
            before, after = gap[max(0, i - 4): i], gap[j: j + 2]
            if (2 <= j - i <= 8 and not np.all(np.isnan(before)) and not np.all(np.isnan(after))
                    and np.nanmax(before) > 0.4 * open_lvl and np.nanmax(after) > 0.4 * open_lvl):
                out.append((pts[j - 1] + pts[j]) / 2)  # they part between the last shut frame and the first open one
            i = j
        else:
            i += 1
    return out


def audio_onset(db: np.ndarray, speech: float, r: float) -> int | None:
    """The sound's return near a lip release at r ms: the quietest 30 ms around it, then the first 12 dB jump."""
    lo, hi = int(r - 350), int(r + 250)
    if lo < 0 or hi + 60 > len(db):
        return None
    smooth = np.convolve(db[lo:hi], np.ones(30) / 30, "valid")
    q = int(np.argmin(smooth))
    floor = smooth[q]
    if floor > speech - 18:  # the sound never closed
        return None
    for t in range(q + 15, min(q + 300, len(db) - lo - 6)):
        if db[lo + t] > floor + 12 and db[lo + t: lo + t + 5].min() > floor + 8:
            return lo + t
    return None


def talk_windows(db: np.ndarray, speech: float, dur: float) -> list[tuple[float, float]]:
    """The most talkative WINDOW_S in each of WINDOWS equal parts of the take (seconds)."""
    per_s = np.array([np.mean(db[i: i + 1000] > speech - 18) for i in range(0, len(db) - 999, 1000)])
    part = len(per_s) / WINDOWS
    out = []
    for k in range(WINDOWS):
        lo, hi = int(k * part), int((k + 1) * part) - WINDOW_S
        if hi <= lo:
            continue
        score = np.convolve(per_s[lo: hi + WINDOW_S], np.ones(WINDOW_S), "valid")
        start = lo + int(np.argmax(score))
        out.append((float(start), float(min(start + WINDOW_S, dur))))
    return out


def offset_peak(diffs: np.ndarray) -> tuple[float, np.ndarray]:
    """The densest PEAK_MS of the pairings: its mean, and the pairings in it."""
    start = max(range(-350, 271), key=lambda c: int(((diffs >= c) & (diffs < c + PEAK_MS)).sum()))
    core = diffs[(diffs >= start) & (diffs < start + PEAK_MS)]
    return float(core.mean()), core


def near(pairs: list[tuple[float, float]], offset: float) -> list[tuple[float, float]]:
    """The pairings within 50 ms of the offset: the real lip events, wrong pairings left out."""
    return [(r, d) for r, d in pairs if abs(d - offset) < 50]


def buckets(pairs: list[tuple[float, float]], offset: float, spans: list[tuple[float, float]]) -> list[dict]:
    """The offset in each span (s) from the lip events in it."""
    out = []
    for lo, hi in spans:
        part = [d for r, d in near(pairs, offset) if lo * 1000 <= r < hi * 1000]
        out.append({"fromS": round(lo, 1), "toS": round(hi, 1), "events": len(part),
                    "offsetMs": round(statistics.mean(part), 1) if part else None})
    return out


def bucket_spans(dur: float) -> list[tuple[float, float]]:
    """Equal time buckets: about 20 s each, 2 to 8 of them."""
    n = max(2, min(8, round(dur / 20)))
    return [(dur * k / n, dur * (k + 1) / n) for k in range(n)]


def fit_trend(pairs: list[tuple[float, float]], offset: float) -> dict:
    """A straight line through the lip events' offsets against time: the drift in ms per minute, its standard
    error, and what that lets one say. Too few events, or too short a span, says so instead of a slope."""
    ev = near(pairs, offset)
    n = len(ev)
    span_s = (max(r for r, _ in ev) - min(r for r, _ in ev)) / 1000 if ev else 0.0
    out: dict = {"events": n, "spanS": round(span_s, 1)}
    if n < MIN_TREND_EVENTS or span_s < MIN_TREND_SPAN_S:
        out["note"] = f"too few lip events to tell drift ({n} over {span_s:.0f} s)"
        return out
    t = np.array([r for r, _ in ev]) / 60000  # minutes
    d = np.array([x for _, x in ev])
    slope, icept = np.polyfit(t, d, 1)
    resid = d - (slope * t + icept)
    se = float(np.sqrt(resid.var(ddof=2) / ((t - t.mean()) ** 2).sum()))
    total = slope * span_s / 60
    out |= {"msPerMin": round(float(slope), 1), "seMsPerMin": round(se, 1), "overSpanMs": round(float(total), 1)}
    if abs(slope) < 2 * se:
        out["note"] = (f"no drift the events can show: {slope:+.1f} ± {se:.1f} ms/min, "
                       f"under {2 * se * span_s / 60:.0f} ms over {span_s:.0f} s")
    else:
        out["note"] = f"drifts {slope:+.1f} ± {se:.1f} ms/min: {total:+.0f} ms over {span_s:.0f} s"
    return out


def report(pairs: list[tuple[float, float]], dur: float, result: dict, sampled: bool) -> dict:
    """The reading from the pairings (offset, spread, quarters, buckets, trend), or why there is none."""
    diffs = np.array([d for _, d in pairs])
    offset, core = offset_peak(diffs)
    result |= {"offsetMs": round(offset, 1), "events": int(len(core)), "sdMs": round(float(core.std()), 1),
               "semMs": round(float(core.std() / len(core) ** 0.5), 1)}
    # by quarter of the take: the sampled windows are one per quarter already
    span = dur * 1000
    quarters = []
    for k in range(4):
        part = [d for r, d in pairs if span * k / 4 <= r <= span * (k + 1) / 4 and abs(d - offset) < 50]
        quarters.append({"fromS": round(span * k / 4000), "toS": round(span * (k + 1) / 4000), "events": len(part),
                         "offsetMs": round(statistics.mean(part), 1) if part else None})
    result["quarters"] = quarters
    result["buckets"] = buckets(pairs, offset, bucket_spans(dur))
    result["trend"] = fit_trend(pairs, offset)
    # a real offset holds a clear share of all pairings in one narrow peak
    if len(core) < MIN_EVENTS or len(core) < 0.2 * len(pairs):
        return {"ok": False, "reason": f"no clear peak ({len(core)} of {len(pairs)} pairings agree)", **result}
    return {"ok": True, **result}


def needs_follow(video: Path, faces_samples, lm_samples, w: int, h: int, dur: float) -> tuple[bool, str]:
    """Whether the face moves between samples (or only a small-face search finds it): then the crop follows it.
    The samples are a face-bounds file's when there is one, else the landmark model's every 20 s; a short file
    with neither showing movement gets a denser look, since 20 s apart says little about two minutes."""
    samples = faces_samples or lm_samples
    px = to_px(samples, w, h)
    if any(b for _, b in samples):
        if stable_share(px) < STABLE_SHARE:
            return True, f"the face is in one place in {stable_share(px):.0%} of {len(px)} samples"
        if faces_samples or dur >= SHORT_S:
            return False, "the face stays in one place"
    step = min(20.0, max(2.0, dur / 15))
    dense = locate_faces(video, w, h, [(0.0, dur)], 1 / step)
    if not any(b for _, b in dense):
        return False, "no face found"
    share = stable_share(dense)
    if share < STABLE_SHARE:
        return True, f"the face is in one place in {share:.0%} of {len(dense)} samples"
    return False, "the face stays in one place"


def measure_follow(video: Path, audio: Path | None, shift_ms: int, w: int, h: int, dur: float, full: bool) -> dict:
    """The reading with the crop following the face: per stable stretch, at the file's own resolution."""
    with tempfile.TemporaryDirectory(prefix="lipsync-") as tmp:
        work = Path(tmp)
        db = high_band_db(audio or video, work, shift_ms)
        speech = float(np.percentile(db, 90))
        sampled = not full and dur >= SHORT_S and dur > WINDOWS * WINDOW_S * 1.5
        ranges = list(talk_windows(db, speech, dur)) if sampled else [(0.0, dur)]
        step = 1 / LOCATE_FPS
        log(f"  following the face: locating it {LOCATE_FPS}x a second through {sum(b - a for a, b in ranges):.0f} s")
        located = locate_faces(video, w, h, ranges, LOCATE_FPS)
        segs = []
        for lo, hi in ranges:
            runs = stable_stretches([x for x in located if lo <= x[0] < hi])
            segs += segments_from(runs, step, min(hi, dur), w, h)
        log(f"  {len(segs)} stretches with a face")
        per_seg, frames, no_face, read_frames = [], 0, 0, 0
        for seg in segs:
            geo: list = []
            pts, gap = lip_gaps(video, None, w, h, work, (seg["from"], seg["to"]), crop_px=seg["crop"], geometry=geo)
            n = min(len(gap), len(geo))
            pts, gap, geo = pts[:n], gap[:n], geo[:n]
            # every frame's face must be the stretch's face: same place and size in the crop. A frame from
            # the next layout (the stretch reaches half a step past its samples) or another face is dropped.
            have = [g for g in geo if g is not None]
            if have:
                mx, my, mh = (statistics.median(g[k] for g in have) for k in range(3))
                for i, g in enumerate(geo):
                    if g is not None and (abs(g[0] - mx) > 0.25 or abs(g[1] - my) > 0.25 or not 0.75 < g[2] / mh < 1.33):
                        gap[i] = np.nan
            frames += n
            bad = int(np.isnan(gap).sum())
            no_face += bad
            read_frames += n - bad
            per_seg.append((seg, pts, gap))
        result: dict = {"mode": "follow", "frames": frames, "noFace": no_face, "sampled": sampled}
        if segs:  # the face's height in the file's pixels, over the time it was found (a weighted median)
            sizes = sorted((s["faceFrac"] * h, s["to"] - s["from"]) for s in segs)
            half, acc = sum(d for _, d in sizes) / 2, 0.0
            for px, d in sizes:
                acc += d
                if acc >= half:
                    result["facePx"] = round(px)
                    break
        frame_s = 1 / (frames / sum(s["to"] - s["from"] for s in segs)) if segs and frames else 0
        read_s = sum(b - a for a, b in ranges)
        result["coverage"] = {"readS": round(read_s, 1), "faceS": round(read_frames * frame_s, 1),
                              "share": round(read_frames * frame_s / read_s, 2) if read_s else 0}
        if not read_frames:
            return {"ok": False, "reason": "no face found", "pairs": 0, **result}
        # how open the lips are in speech, over all stretches: one short stretch alone says too little
        open_lvl = float(np.nanpercentile(np.concatenate([g for _, _, g in per_seg]), 80))
        pairs, seg_pairs = [], []
        for seg, pts, gap in per_seg:
            sp = []
            if len(gap) and not np.all(np.isnan(gap)):
                sp = [(r, r - o) for r in lip_releases(pts, gap, open_lvl) if (o := audio_onset(db, speech, r)) is not None]
            pairs += sp
            seg_pairs.append((seg, sp))
    result["pairs"] = len(pairs)

    def small(reason: str) -> str:
        if result.get("facePx", SMALL_FACE_PX) >= SMALL_FACE_PX:
            return reason
        return (f"{reason}: the face is about {result['facePx']} px tall where it was found, too small for the lips"
                f" (they read from about {SMALL_FACE_PX} px; measure the recording, or a render with the face larger)")

    if len(pairs) < MIN_EVENTS:
        return {"ok": False, "reason": small(f"only {len(pairs)} lip closures matched to the sound"), **result}
    out = report(pairs, dur, result, sampled)
    if out.get("ok") is False:
        out["reason"] = small(out["reason"])
    if "offsetMs" in out:
        out["segments"] = []
        for seg, sp in seg_pairs:
            b = buckets(sp, out["offsetMs"], [(seg["from"], seg["to"] + 0.001)])[0]
            out["segments"].append({"fromS": round(seg["from"], 1), "toS": round(seg["to"], 1),
                                    "face": round(seg["faceFrac"], 3), "events": b["events"], "offsetMs": b["offsetMs"]})
    return out


def measure(video: Path, audio: Path | None, faces: Path | None, shift_ms: int, full: bool = False,
            crop: str = "auto") -> dict:
    if not MODEL_PATH.exists():
        import urllib.request
        log(f"  downloading {MODEL_PATH.name}...")
        urllib.request.urlretrieve(MODEL_URL, MODEL_PATH)
    w, h, dur = probe(video)
    faces_samples = face_samples_from_file(faces) if faces and faces.exists() else []
    box = face_box_from_file(faces) if faces and faces.exists() else None
    lm_samples = []
    if box is None:
        faces_samples = []
        lm_samples = landmark_samples(video, w, h, dur)
        box = face_box_detect(lm_samples)
    if crop == "follow":
        return measure_follow(video, audio, shift_ms, w, h, dur, full)
    if crop == "auto":
        follow, why = needs_follow(video, faces_samples, lm_samples, w, h, dur)
        log(f"  {why}: {'following the face' if follow else 'one crop for the take'}")
        if follow:
            return measure_follow(video, audio, shift_ms, w, h, dur, full)
    if box is None:
        return {"ok": False, "reason": "no face found"}
    with tempfile.TemporaryDirectory(prefix="lipsync-") as tmp:
        work = Path(tmp)
        db = high_band_db(audio or video, work, shift_ms)
        speech = float(np.percentile(db, 90))
        windows: list[tuple[float, float] | None] = [None]
        if not full and dur > WINDOWS * WINDOW_S * 1.5:
            windows = list(talk_windows(db, speech, dur))
        pairs, frames, no_face = [], 0, 0
        for win in windows:
            pts, gap = lip_gaps(video, box, w, h, work, win)
            frames += len(gap)
            no_face += int(np.isnan(gap).sum())
            if len(gap) and not np.all(np.isnan(gap)):
                pairs += [(r, r - o) for r in lip_releases(pts, gap) if (o := audio_onset(db, speech, r)) is not None]
    sampled = windows != [None]
    result: dict = {"frames": frames, "noFace": no_face, "pairs": len(pairs), "sampled": sampled}
    def follow_instead(failed: dict) -> dict:
        """One crop read nothing: the face may move after all (a finished video). Try following it."""
        log(f"  one crop: {failed['reason']}; trying a crop that follows the face")
        res = measure_follow(video, audio, shift_ms, w, h, dur, full)
        if not res.get("ok", True) and "offsetMs" not in res:
            res["reason"] = f"{res['reason']} (one crop for the take: {failed['reason']})"
        return res

    if frames == no_face:
        failed = {"ok": False, "reason": "no face found in the crop", **result}
        return follow_instead(failed) if crop == "auto" else failed

    def redo() -> dict:
        log(f"  too few lip events in the windows ({len(pairs)} pairings): reading the whole take")
        return measure(video, audio, faces, shift_ms, full=True, crop="fixed")

    if len(pairs) < MIN_EVENTS:
        if sampled:
            return redo()
        failed = {"ok": False, "reason": f"only {len(pairs)} lip closures matched to the sound", **result}
        return follow_instead(failed) if crop == "auto" else failed
    if sampled and len(offset_peak(np.array([d for _, d in pairs]))[1]) < ENOUGH_EVENTS:
        return redo()
    return {"mode": "fixed", **report(pairs, dur, result, sampled)}


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("video", type=Path)
    ap.add_argument("--audio", type=Path)
    ap.add_argument("--faces", type=Path)
    ap.add_argument("--full", action="store_true")
    ap.add_argument("--crop", choices=["auto", "fixed", "follow"], default="auto")
    ap.add_argument("--shift-ms", type=int, default=0)
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()
    if not args.video.exists():
        sys.exit(f"no such file: {args.video}")
    res = measure(args.video, args.audio, args.faces, args.shift_ms, args.full, args.crop)
    if args.json:
        print(json.dumps(res))
        return
    if not res["ok"]:
        sys.exit(f"no reading: {res['reason']}")
    side = "late" if res["offsetMs"] > 0 else "early"
    print(f"picture {abs(res['offsetMs']):.0f} ms {side}  (±{res['semMs']:.0f} ms, {res['events']} lip events)")
    if "coverage" in res:
        c = res["coverage"]
        print(f"  face readable in {c['faceS']:.0f} of {c['readS']:.0f} s ({c['share']:.0%}), {len(res.get('segments', []))} stretches")
    for q in res["buckets"]:
        if q["offsetMs"] is not None:
            print(f"  {q['fromS']:6.0f}-{q['toS']:5.0f} s  {q['offsetMs']:6.0f} ms  ({q['events']})")
    print(f"  trend: {res['trend']['note']}")


if __name__ == "__main__":
    main()
