"""scripts/headroom.py and prep-headroom.py on a synthetic head: a dark dome (the cap) over a light face, bobbing up
through the frame's top edge, so some frames show the whole cap and some have its top cut off. The fit of the hidden
top, the drawn cap against the true dome, and the encoded output (taller canvas, same frames, sound and timecode).
No media, no Vision: the matte is drawn with the frames. `just test-plate`."""
import importlib.util
import json
import pathlib
import shutil
import subprocess
import sys

import numpy as np
import pytest

HERE = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HERE))
import headroom as hr  # noqa: E402

W, H = 640, 360
S = H / 1080
A, B = 80, 100         # the cap: half width, height (a half ellipse; deeper than DOME_U x its width)
CX = 300
N_FRAMES = 48


def tops() -> np.ndarray:
    """The true top of the cap per frame: from 40 px inside the frame to 40 px above it and back."""
    t = np.arange(N_FRAMES)
    return 40 * np.cos(2 * np.pi * t / N_FRAMES)


def scene(top: float, cx: float = CX) -> tuple[np.ndarray, np.ndarray]:
    """(frame BGR uint8, matte uint8) with the cap's top at `top` (may be negative: cut off by the frame)."""
    y, x = np.mgrid[0:H, 0:W].astype(np.float32) + 0.5
    yb = top + B  # the brim
    cap = ((x - cx) / A) ** 2 + ((y - yb) / B) ** 2  # < 1 inside the ellipse
    face = ((x - cx) / (A * 0.85)) ** 2 + ((y - yb - 60) / 90) ** 2
    body = (np.abs(x - cx) < 190) & (y > yb + 140)
    # soft (anti-aliased) coverage, 1 px
    c_cap = np.clip((1 - cap) * A / 2 + 0.5, 0, 1) * (y < yb)
    c_face = np.clip((1 - face) * 40 + 0.5, 0, 1) * (y >= yb - 2)
    m = np.maximum(np.maximum(c_cap, c_face), body.astype(np.float32))
    sky = np.stack([200 + 0 * x, 170 + 20 * y / H, 140 + 30 * x / W], -1)
    f = sky.copy()
    f = f * (1 - c_face[..., None]) + np.array([150, 170, 205]) * c_face[..., None]
    f = f * (1 - c_cap[..., None]) + np.array([38, 36, 34]) * c_cap[..., None]
    f = np.where(body[..., None], np.array([90, 60, 50]), f)
    rng = np.random.default_rng(int(top * 10) % 1000)
    f = f + rng.normal(0, 1.5, f.shape)
    return np.clip(f, 0, 255).astype(np.uint8), np.clip(m * 255, 0, 255).astype(np.uint8)


def test_profile_sees_the_clip():
    f, m = scene(30)
    p = hr.profile(f, m, S)
    assert p and not p["clipped"] and abs(p["y0"] - 30) <= 1 and abs(p["W"] - 2 * A) < 4
    f, m = scene(-30)
    p = hr.profile(f, m, S)
    assert p and p["clipped"] and p["y0"] == 0


def test_the_hidden_top_is_found_and_drawn():
    T = tops()
    frames = [scene(t) for t in T]
    profiles = [hr.profile(f, m, S) for f, m in frames]
    R, bank = hr.analyze(profiles, S)
    assert len(bank) > 5
    RS = hr.smooth(R)
    clipped = [i for i, p in enumerate(profiles) if p["clipped"]]
    assert len(clipped) >= 15
    err = [abs(R[i]["ytop"] - T[i]) for i in clipped if T[i] < -4]
    assert np.median(err) < 3 and max(err) < 8, err
    # the drawn cap against the true dome, in the new rows
    P = 60
    rng = np.random.default_rng(0)
    for i in clipped:
        if T[i] > -10:
            continue
        f, m = frames[i]
        col, al, fw, info = hr.patch(f, m, profiles[i], RS[i], bank.u, P, S, rng, mv=(0.0, 3.0))
        assert info["top"] < 0
        y, x = np.mgrid[-P:0, 0:W].astype(np.float32) + 0.5
        truth = (((x - CX) / A) ** 2 + ((y - T[i] - B) / B) ** 2 < 1)
        drawn = al[:P] > 0.5
        iou = (drawn & truth).sum() / max((drawn | truth).sum(), 1)
        assert iou > 0.85, (i, iou)
        # drawn dark, like the cap
        assert col[:P][drawn].mean() < 80


def test_a_clip_at_the_bottom_of_a_dip_is_drawn():
    """One clipped frame between unclipped ones: smoothing pulls its top back inside the frame, and it is drawn
    anyway (held near its own fit), not left flat."""
    T = np.r_[np.full(10, 30.0), -25.0, np.full(10, 30.0)]
    frames = [scene(t) for t in T]
    profiles = [hr.profile(f, m, S) for f, m in frames]
    R, bank = hr.analyze(profiles, S)
    RS = hr.smooth(R)
    assert RS[10]["ytop"] > 0  # pulled back inside the frame by its neighbours
    f, m = frames[10]
    col, al, fw, info = hr.patch(f, m, profiles[10], RS[10], bank.u, 60, S, np.random.default_rng(0))
    assert "top" in info and info["top"] < -15
    assert (al[:60] > 0.5).sum() > 500


def close_scene(top: float) -> tuple[np.ndarray, np.ndarray]:
    """The head close to the lens: the same cap, but the brim curves up in the middle so the forehead shows under
    it, 55 px up into the cap's centre. With the top cut deep, the frame's top rows show forehead in the middle and
    the cap's sides at the edges (the Temporal showcase at 1820 s)."""
    f, m = scene(top)
    y, x = np.mgrid[0:H, 0:W].astype(np.float32) + 0.5
    yb = top + B
    fore = (((x - CX) / (A * 0.62)) ** 2 + ((y - yb) / 55) ** 2 < 1) & (y < yb)
    f[fore] = (150, 170, 205)
    return f, m


def test_a_frame_cut_below_the_crown_is_seen():
    """Cut so deep the seam's middle is forehead, not cap: a cap coloured from it was a skin-coloured, streaked
    block. seam_skin says so; an ordinary deep clip of the same cap, or dark warm hair across, is cap."""
    f, m = close_scene(-80.0)
    p = hr.profile(f, m, S)
    assert p and p["clipped"]
    assert hr.seam_skin(f, m, p, S)
    for t in (-40.0, -80.0):
        f, m = scene(t)
        p = hr.profile(f, m, S)
        assert p and p["clipped"] and not hr.seam_skin(f, m, p, S), t
    f, m = scene(-40.0)
    hair = (m > 127) & (f.astype(int).sum(-1) < 200)
    f[hair] = (30, 40, 60)  # dark brown: warm, but the same across
    p = hr.profile(f, m, S)
    assert not hr.seam_skin(f, m, p, S)


def test_band_only_runs_do_not_flicker():
    skin = [False] * 40
    for i in (10, 14, 30):
        skin[i] = True
    out = hr.band_only(skin, grow=2, gap=15)
    # 8..16 and 28..32, the gap of 11 between them closed
    assert out == [False] * 8 + [True] * 25 + [False] * 7
    assert hr.band_only([False] * 5) == [False] * 5


def test_band_has_no_line_and_no_person():
    f, m = scene(-20)
    band = hr.fill_band(f, m, 90, S)
    assert band.shape == (90, W, 3)
    # next to the frame the band continues its top row's background
    edge = np.abs(band[-1].astype(float) - f[0].astype(float))
    sky = m[0] < 10
    assert np.median(edge[sky]) < 12
    # the cap is not stretched up into the band
    assert band[: 60, CX - 20 : CX + 20].mean() > 120


def test_compose_puts_the_frame_below_the_band():
    f, m = scene(-20)
    band = hr.fill_band(f, m, 90, S)
    K = max(2, round(10 * S))
    out = hr.compose(f, band, np.zeros((90 + K, W, 3), np.float32), np.zeros((90 + K, W), np.float32),
                     np.zeros((K, W), np.float32))
    assert out.shape == (H + 90, W, 3)
    assert (out[90:] == f).all() and (out[:90] == band).all()


def ffmpeg_ok() -> bool:
    return shutil.which("ffmpeg") is not None and shutil.which("ffprobe") is not None


@pytest.mark.skipif(not ffmpeg_ok(), reason="needs ffmpeg")
def test_prep_headroom_end_to_end(tmp_path):
    """The whole tool on a 2 s clip: canvas, frame count, rate, sound, timecode and the record."""
    fps = "30000/1001"
    T = tops()
    frames = [scene(t, CX + 10 * np.sin(i / 5)) for i, t in enumerate(T)]
    src, matte, out = tmp_path / "head.mp4", tmp_path / "matte.mkv", tmp_path / "head-hr.mp4"
    enc = subprocess.Popen(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{W}x{H}",
                            "-r", fps, "-i", "-", "-f", "lavfi", "-i", "sine=f=440:d=1.6", "-c:v", "libx264", "-crf", "12",
                            "-pix_fmt", "yuv420p", "-c:a", "aac", "-timecode", "01:02:03;04", str(src)],
                           stdin=subprocess.PIPE)
    enc.stdin.write(b"".join(f.tobytes() for f, _ in frames))
    enc.stdin.close()
    assert enc.wait() == 0
    enc = subprocess.Popen(["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{W}x{H}",
                            "-r", fps, "-i", "-", "-c:v", "ffv1", str(matte)], stdin=subprocess.PIPE)
    enc.stdin.write(b"".join(m.tobytes() for _, m in frames))
    enc.stdin.close()
    assert enc.wait() == 0

    r = subprocess.run([sys.executable, str(HERE / "prep-headroom.py"), str(src), str(out), "--top", "25%",
                        "--matte", str(matte), "--x264", "--debug"], capture_output=True, text=True)
    assert r.returncode == 0, r.stderr

    def probe(p, sel):
        j = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", sel, "-count_packets",
                                                "-show_entries", "stream=width,height,r_frame_rate,nb_read_packets,duration:stream_tags=timecode",
                                                "-of", "json", str(p)]))
        return j["streams"][0]

    a, b = probe(src, "v:0"), probe(out, "v:0")
    assert (b["width"], b["height"]) == (W, H + 90)
    assert b["nb_read_packets"] == a["nb_read_packets"] == str(N_FRAMES)
    assert b["r_frame_rate"] == a["r_frame_rate"]
    assert abs(float(b["duration"]) - float(a["duration"])) < 0.01
    assert b.get("tags", {}).get("timecode") == "01:02:03;04"
    sa, sb = probe(src, "a:0"), probe(out, "a:0")
    assert abs(float(sa["duration"]) - float(sb["duration"])) < 0.01

    rec = json.loads((tmp_path / "head-hr.mp4.headroom.json").read_text())
    assert rec["output"]["top"] == 90 and rec["output"]["height"] == H + 90
    assert rec["frames"]["processed"] == N_FRAMES
    assert rec["frames"]["clipped"] >= 15 and rec["frames"]["redrawn"] >= rec["frames"]["clipped"] - 2
    assert rec["frames"]["badFit"] == 0 and rec["badFit"] == []  # every clipped frame here has a cap at its seam
    deep = [e for e in rec["fit"] if e["clipped"] and T[e["f"]] < -4]
    assert np.median([abs(e["top_raw"] - T[e["f"]]) for e in deep]) < 4
    assert (tmp_path / "head-hr.mp4.debug.jpg").exists()
    assert not (tmp_path / "head-hr.mp4.keeps.json").exists()

    # the picture: the frame moved down by the band, the cap drawn dark above a clipped frame
    import cv2
    def frame_of(path, k):
        cap = cv2.VideoCapture(str(path))
        for _ in range(k + 1):
            ok, img = cap.read()
        assert ok
        return img.astype(int)

    k = int(np.argmin(T))
    img, before = frame_of(out, k), frame_of(src, k)
    cx = CX + 10 * np.sin(k / 5)
    assert img[90 - 20, int(cx)].mean() < 90          # 20 px above the old edge, in the dome: drawn cap
    assert img[30, int(cx) + 150].mean() > 120         # beside it: background
    assert np.abs(img[90:] - before)[20:].mean() < 3   # the frame itself, below (one more encode)
