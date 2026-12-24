#!/usr/bin/env -S uv run --quiet --script
# /// script
# requires-python = ">=3.11,<3.13"
# dependencies = ["numpy<2.3", "opencv-python-headless==4.10.0.84"]
# ///
"""parallax-plate — a clean plate of a locked-off shot's room, for the 2.5D camera move (docs/parallax.md).

src/tools/plate.ts runs it at compile; it is not a command of its own. Two modes:

  parallax-plate.py build --video V --matte M.mp4 --times T.json --out plate.png --json plate.json
                          [--coverage C.png] [--windows W.json] [--override user.png] [--inpaint auto|gemini|cv]
                          [--inpaint-cmd CMD] [--width 1920]
  parallax-plate.py match --video V --matte M.mp4 --times T.json --plate plate.png --json plate.json
                          --windows W.json

`--matte` is the person matte of the sampled frames (src/tools/helpers/person-matte.swift, Apple Vision), frame i of it
belonging to `--times`[i] (ms of the recording). The frames themselves are read from `--video` at those times.

build:
  1. Read each sample and its matte. A blank sample (one flat colour: the camera off, a black lead-in before the
     take) is dropped: no person is found in it, so it would pass for room everywhere and paint the plate black
     where the person sits. The person, grown by 2.5% of the width (hair, motion blur, their shadow on
     the wall), is left out of each.
  2. Camera positions: each sample's room is registered to the first (phase correlation on the pixels neither
     covers) and samples within a couple of px of each other are one position (a bumped camera makes two). The
     plate is built from the position the windows were shot in; a window whose frames sit off the plate goes in
     `moved` and gets no match, so it is drawn as a plain slow zoom.
  3. Exposure: each sample is scaled per channel onto a first median, then the plate is the per-pixel median of
     the samples where the room shows. `coverage` counts them.
  4. Holes, where the person never moved off the room: filled from a generated picture of the room (`--inpaint
     gemini`: one frame through an image model with "remove the person", aligned and colour-matched to the plate,
     only the holes taken from it), else OpenCV's inpaint. `--override` is the user's own plate: it is used as it
     is, nothing measured but the lock and the matches.
  5. Matches: for each window (ms of the recording, from --windows), the gain per channel that makes the plate
     match the recording there, read on the ring of room just around the person (where the plate shows). A window
     where the plate is not clean just inside the person's outline (the part the move uncovers: too far from the
     room around it, as a hole filled dark or smeared would be) goes in `unusable` and gets no match, so it is drawn
     as a plain slow zoom rather than with a halo round the person.
match: step 5 only, against an existing plate; the windows are added to plate.json.

Everything is 8-bit gamma-encoded RGB, as the renderer's grade is (the gains multiply into it).
"""
import argparse, json, os, subprocess, sys, tempfile, time
import numpy as np
import cv2

GROW = 0.025          # the person, grown by this much of the width, is never taken as room
LOCK_PX = 2.0         # a sample further than this (px at 1920 wide) from the first: the camera moved
RING = (0.012, 0.06)  # the ring of room around the person a window's match is read on, fractions of the width
BLANK_STD = 3.0       # a sample whose grey varies less than this (levels) is no picture (camera off, a black lead-in)
EDGE_BAND = 0.03      # the band inside the person's outline the move uncovers, fraction of the width
EDGE_LIMIT = 15.0     # the plate there this much darker or lighter (levels, median) than the room round it: not
                      # clean, drawn flat (a clean plate measures 4-7, the blank-sample one 20-41)
VERSION = "parallax-plate@3"


def probe(video):
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                          "stream=width,height", "-of", "json", video], capture_output=True, text=True, check=True)
    s = json.loads(out.stdout)["streams"][0]
    return s["width"], s["height"]


def frame_at(video, ms, w, h):
    """The recording's frame at `ms` (the one shown then), RGB uint8, scaled to w×h."""
    cmd = ["ffmpeg", "-v", "error", "-ss", f"{max(0, ms / 1000 - 0.0005):.4f}", "-i", video, "-frames:v", "1",
           "-vf", f"scale={w}:{h}:flags=area", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"]
    raw = subprocess.run(cmd, capture_output=True, check=True).stdout
    if len(raw) < w * h * 3:
        raise RuntimeError(f"no frame at {ms} ms of {video}")
    return np.frombuffer(raw[: w * h * 3], np.uint8).reshape(h, w, 3)


def matte_frames(matte, n, w, h):
    """The first n frames of the grey matte video, as 0..1 float, scaled to w×h."""
    cmd = ["ffmpeg", "-v", "error", "-i", matte, "-frames:v", str(n), "-vf", f"scale={w}:{h}:flags=bilinear",
           "-pix_fmt", "gray", "-f", "rawvideo", "-"]
    raw = subprocess.run(cmd, capture_output=True, check=True).stdout
    got = len(raw) // (w * h)
    return [np.frombuffer(raw[i * w * h:(i + 1) * w * h], np.uint8).reshape(h, w).astype(np.float32) / 255
            for i in range(got)]


def disc(r):
    r = max(1, int(round(r)))
    return cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r + 1, 2 * r + 1))


def person(m, w, grow=GROW):
    """Where the person is, grown: bool."""
    return cv2.dilate((m > 0.08).astype(np.uint8), disc(grow * w)) > 0


def offset(ref, ref_keep, img, keep, w):
    """How far `img` sits from `ref`, px at 1920 wide (phase correlation at 480 wide on the room both show)."""
    k = 480 / w
    gray = lambda f: cv2.resize(cv2.cvtColor(f.astype(np.uint8), cv2.COLOR_RGB2GRAY), None, fx=k, fy=k,
                                interpolation=cv2.INTER_AREA).astype(np.float32)
    a, b = gray(ref), gray(img)
    both = (cv2.resize((ref_keep & keep).astype(np.uint8), a.shape[::-1]) > 0).astype(np.float32)
    if both.sum() < 100:
        return np.array([0.0, 0.0])
    a = a * both + (1 - both) * float(a[both > 0].mean())
    b = b * both + (1 - both) * float(b[both > 0].mean())
    (dx, dy), _ = cv2.phaseCorrelate(a, b, cv2.createHanningWindow(a.shape[::-1], cv2.CV_32F))
    return np.array([dx, dy]) / k * (1920 / w)


def blank(frame):
    """A frame with no picture in it: one flat colour (the camera off, a black lead-in)."""
    small = cv2.resize(cv2.cvtColor(frame, cv2.COLOR_RGB2GRAY), (160, 90), interpolation=cv2.INTER_AREA)
    return float(small.std()) < BLANK_STD


def edge_error(plate, m, w):
    """How much darker or lighter the plate is just inside the person's outline (where the move uncovers it) than the
    room around them: the median difference (grey levels, absolute) between the plate there and the room just
    outside, carried inwards by a blur. A clean plate continues the room, so the texture averages out; a hole filled
    black or smeared reads as a halo, one sign all round. None when the person is not in the frame."""
    inside = m > 0.5
    band = inside & ~(cv2.erode(inside.astype(np.uint8), disc(EDGE_BAND * w)) > 0)
    ring = person(m, w, RING[1]) & ~person(m, w, RING[0])
    if band.sum() < 2000 or ring.sum() < 2000:
        return None
    grey = cv2.cvtColor(np.clip(plate, 0, 255).astype(np.uint8), cv2.COLOR_RGB2GRAY).astype(np.float32)
    sigma = 2 * EDGE_BAND * w
    num = cv2.GaussianBlur(grey * ring, (0, 0), sigma)
    den = cv2.GaussianBlur(ring.astype(np.float32), (0, 0), sigma)
    seen = band & (den > 0.02)
    if seen.sum() < 1000:
        return None
    return abs(float(np.median(grey[seen] - num[seen] / den[seen])))


def positions(sh):
    """Group samples into camera positions: a sample joins the first position whose middle is within LOCK_PX."""
    groups = []
    for i, o in enumerate(sh):
        for g in groups:
            if np.hypot(*(np.median(sh[g], axis=0) - o)) <= LOCK_PX:
                g.append(i)
                break
        else:
            groups.append([i])
    return groups


def masked_median(frames, valid, rows=64):
    """Per-pixel median over the samples where `valid`; NaN where none is. (Sorted with the rest pushed to the end:
    much faster than nanmedian.)"""
    n, h, w, _ = frames.shape
    out = np.full((h, w, 3), np.nan, np.float32)
    for y in range(0, h, rows):
        s = frames[:, y:y + rows].astype(np.float32)
        v = valid[:, y:y + rows]
        s[~v] = np.inf
        s.sort(axis=0)
        c = v.sum(0)[..., None].repeat(3, -1)
        lo = np.take_along_axis(s, np.maximum(c - 1, 0)[None] // 2, 0)[0]
        hi = np.take_along_axis(s, (c // 2)[None].clip(max=n - 1), 0)[0]
        m = (lo + hi) / 2
        m[c == 0] = np.nan
        out[y:y + rows] = m
    return out


def gains_onto(frame, ref, mask):
    """Per channel, what `frame` is multiplied by to match `ref` over `mask` (least squares)."""
    f = frame[mask].astype(np.float64)
    r = ref[mask].astype(np.float64)
    if len(f) < 500:
        return np.ones(3)
    return np.clip((f * r).sum(0) / np.maximum((f * f).sum(0), 1e-6), 0.5, 2.0)


def generated_fill(frame, plate, valid, cmd, workdir, log):
    """The room from an image model: one frame with the person in it, asked for the room alone. Aligned to the plate
    (an affine fit on the room both show) and colour-matched; None when it fails or does not fit."""
    src = os.path.join(workdir, "frame.png")
    out = os.path.join(workdir, "room.png")
    cv2.imwrite(src, cv2.cvtColor(frame, cv2.COLOR_RGB2BGR))
    t = time.time()
    r = subprocess.run(cmd + ["-i", src, "-o", out], capture_output=True, text=True)
    if r.returncode != 0 or not os.path.exists(out):
        why = (r.stderr or r.stdout).strip().splitlines()
        log(f"generated fill failed: {(r.stderr or r.stdout).strip()[-300:]}")
        return why[-1][-200:] if why else f"exit {r.returncode}"
    log(f"generated fill: {time.time() - t:.0f} s")
    h, w = plate.shape[:2]
    gen = cv2.cvtColor(cv2.imread(out), cv2.COLOR_BGR2RGB)
    gen = cv2.resize(gen, (w, h), interpolation=cv2.INTER_AREA)
    # the model redraws the whole picture: register it to the plate on the room it can see
    # registered at a quarter size (the fit is smooth; full size costs a minute), the shift scaled back up
    q = 4
    small = lambda im: cv2.resize(im, (w // q, h // q), interpolation=cv2.INTER_AREA)
    g0 = small(cv2.cvtColor(gen, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255)
    p0 = small(cv2.cvtColor(np.nan_to_num(plate).astype(np.uint8), cv2.COLOR_RGB2GRAY).astype(np.float32) / 255)
    m0 = cv2.resize(valid.astype(np.uint8), (w // q, h // q), interpolation=cv2.INTER_NEAREST)
    warp = np.eye(2, 3, dtype=np.float32)
    try:
        _, warp = cv2.findTransformECC(p0, g0, warp, cv2.MOTION_AFFINE,
                                       (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 100, 1e-5), m0, 5)
        warp[:, 2] *= q
        gen = cv2.warpAffine(gen, warp, (w, h), flags=cv2.INTER_LINEAR + cv2.WARP_INVERSE_MAP,
                             borderMode=cv2.BORDER_REFLECT)
    except cv2.error as e:
        log(f"generated fill: not aligned ({e.msg if hasattr(e, 'msg') else 'ECC did not converge'}), used as drawn")
    # colour: matched on the ring of known room around the holes
    ring = cv2.dilate((~valid).astype(np.uint8), disc(0.03 * w)) > 0
    ring &= valid
    g = gains_onto(gen, np.nan_to_num(plate), ring)
    gen = np.clip(gen.astype(np.float32) * g, 0, 255)
    err = np.abs(gen[ring] - plate[ring]).mean() if ring.any() else 0
    log(f"generated fill: {err:.1f} levels from the plate around the holes after matching")
    return gen, float(err), [float(x) for x in warp.ravel()]


def fill_holes(plate, valid, frame, mode, cmd, log):
    """`plate` (NaN in the holes) with every hole filled; and how."""
    holes = ~valid
    h, w = holes.shape
    how = "none"
    out = np.nan_to_num(plate).astype(np.float32)
    if not holes.any():
        return out, how, {}
    info = {}
    if mode in ("auto", "gemini") and cmd:
        with tempfile.TemporaryDirectory() as d:
            got = generated_fill(frame, plate, valid, cmd, d, log)
        if isinstance(got, str):
            info["fillFailed"] = got
            got = None
        if got is not None and got[1] < 25:
            gen, err, warp = got
            # feathered in over the holes and a little past them, so the seam sits on known room
            soft = cv2.GaussianBlur(cv2.dilate(holes.astype(np.uint8), disc(0.006 * w)).astype(np.float32),
                                    (0, 0), 0.004 * w)
            soft = np.maximum(soft, holes.astype(np.float32))[..., None]
            out = out * (1 - soft) + gen * soft
            return out, "generated", {"inpaintError": round(err, 1), "inpaintWarp": warp}
        if got is not None:
            info["fillFailed"] = f"the generated room was {got[1]:.0f} levels from the plate"
            log(f"generated fill: too far from the plate ({got[1]:.0f} levels), inpainted instead")
    # OpenCV: at a quarter size (large holes), then the holes only
    k = 4
    small = cv2.resize(out.astype(np.uint8), (w // k, h // k), interpolation=cv2.INTER_AREA)
    hs = cv2.resize(holes.astype(np.uint8), (w // k, h // k), interpolation=cv2.INTER_NEAREST)
    hs = cv2.dilate(hs, disc(2))
    filled = cv2.inpaint(small, hs, 6, cv2.INPAINT_TELEA)
    big = cv2.resize(filled, (w, h), interpolation=cv2.INTER_CUBIC).astype(np.float32)
    big = cv2.GaussianBlur(big, (0, 0), 2)
    out[holes] = big[holes]
    return out, "inpaint", info


def match_windows(video, times, mattes, plate, windows, w, h, log):
    """Per window: the plate's gain to the recording there, on the ring of room round the person; or, when the
    window's frames sit off the plate (the camera was moved), the window in `moved`."""
    out, moved, unusable = {}, [], []
    everywhere = np.ones((h, w), bool)
    for a, b in windows:
        key = f"{int(a)}-{int(b)}"
        idx = [i for i, t in enumerate(times) if a - 1 <= t <= b + 1]
        if not idx:
            continue
        gs, offs, edges = [], [], []
        for i in idx:
            f = frame_at(video, times[i], w, h)
            e = edge_error(plate, mattes[i], w)
            if e is not None:
                edges.append(e)
            offs.append(np.hypot(*offset(plate, everywhere, f, ~person(mattes[i], w), w)))
            near = person(mattes[i], w, RING[0])
            far = person(mattes[i], w, RING[1])
            ring = far & ~near
            if ring.sum() < 2000:
                continue
            gs.append(gains_onto(plate, f, ring))
        if np.median(offs) > LOCK_PX:
            moved.append(key)
            log(f"window {key}: the picture sits {np.median(offs):.1f} px off the plate: the camera was moved")
        elif edges and max(edges) > EDGE_LIMIT:
            unusable.append(key)
            log(f"window {key}: the plate just inside the person's outline is {max(edges):.0f} levels from the room "
                f"round it (over {EDGE_LIMIT:.0f}): not clean, drawn flat")
        elif gs:
            g = np.median(np.array(gs), axis=0)
            out[key] = [round(float(x), 4) for x in g]
    log(f"matched {len(out)} windows" + (f", {len(moved)} off the plate" if moved else "")
        + (f", {len(unusable)} not clean round the person" if unusable else ""))
    return out, moved, unusable


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("mode", choices=["build", "match"])
    ap.add_argument("--video", required=True)
    ap.add_argument("--matte", required=True)
    ap.add_argument("--times", required=True)
    ap.add_argument("--out")
    ap.add_argument("--plate")
    ap.add_argument("--coverage")
    ap.add_argument("--json", required=True)
    ap.add_argument("--windows")
    ap.add_argument("--override")
    ap.add_argument("--inpaint", default="auto", choices=["auto", "gemini", "cv"])
    ap.add_argument("--inpaint-cmd", default="")
    ap.add_argument("--width", type=int, default=1920)
    a = ap.parse_args()
    t0 = time.time()
    log = lambda s: print(f"plate: {s}", file=sys.stderr, flush=True)

    vw, vh = probe(a.video)
    w = min(a.width, vw)
    h = int(round(vh * w / vw / 2)) * 2
    times = json.load(open(a.times))
    windows = json.load(open(a.windows)) if a.windows else []
    mattes = matte_frames(a.matte, len(times), w, h)
    if len(mattes) != len(times):
        raise SystemExit(f"plate: {len(mattes)} matte frames for {len(times)} times")

    if a.mode == "match":
        plate = cv2.cvtColor(cv2.imread(a.plate), cv2.COLOR_BGR2RGB).astype(np.float32)
        plate = cv2.resize(plate, (w, h), interpolation=cv2.INTER_AREA)
        meta = json.load(open(a.json))
        matches, moved, unusable = match_windows(a.video, times, mattes, plate, windows, w, h, log)
        meta.setdefault("matches", {}).update(matches)
        meta["moved"] = sorted(set(meta.get("moved", [])) | set(moved))
        meta["unusable"] = sorted(set(meta.get("unusable", [])) | set(unusable))
        json.dump(meta, open(a.json, "w"), indent=1)
        return

    t1 = time.time()
    frames = np.stack([frame_at(a.video, t, w, h) for t in times])  # uint8, adjusted in place
    decode_s = time.time() - t1
    # blank samples (the camera off, a black lead-in) show no person, so would pass for room everywhere
    keep = [i for i, f in enumerate(frames) if not blank(f)]
    blanks = len(times) - len(keep)
    if blanks:
        log(f"{blanks} of {len(times)} samples are blank (one flat colour: no picture), left out")
        if not keep:
            raise SystemExit("plate: every sample is blank: the recording shows no picture to build a room from")
        frames = frames[keep]
        mattes_all, times_all = mattes, times
        mattes = [mattes[i] for i in keep]
        times = [times[i] for i in keep]
    else:
        mattes_all, times_all = mattes, times
    people = [person(m, w) for m in mattes]
    stage = {"decode": decode_s}
    mark = time.time()

    sh = np.array([offset(frames[0], ~people[0], f, ~p, w) for f, p in zip(frames, people)])
    groups = positions(sh)
    # the plate is the room from the camera position the windows were shot in (the most of their samples)
    in_win = [i for i, t in enumerate(times) if any(a0 - 1 <= t <= b0 + 1 for a0, b0 in windows)]
    pick = max(groups, key=lambda g: (len(set(g) & set(in_win)), len(g)))
    spread = np.hypot(*(sh[pick] - np.median(sh[pick], axis=0)).T)
    locked = bool(len(pick) >= 6 and np.percentile(spread, 90) <= LOCK_PX)
    log(f"{len(times)} samples in {len(groups)} camera position{'s' if len(groups) > 1 else ''}; the plate's has "
        f"{len(pick)}, {'locked' if locked else 'NOT locked'}: spread median {np.median(spread):.2f} px, "
        f"90th {np.percentile(spread, 90):.2f} (at 1920 wide)")
    if len(groups) > 1:
        frames = frames[pick]
        people = [people[i] for i in pick]
        times_used = [times[i] for i in pick]
    else:
        times_used = times
    dist = spread

    stage["lock"] = time.time() - mark
    mark = time.time()
    valid = ~np.stack(people)
    if a.override:
        ov = cv2.cvtColor(cv2.imread(a.override), cv2.COLOR_BGR2RGB)
        out = cv2.resize(ov, (w, h), interpolation=cv2.INTER_AREA).astype(np.float32)
        coverage = np.zeros((h, w), np.uint8)
        how, info, hole_frac = "override", {}, 0.0
    else:
        # exposure: every sample onto a first median, then the median again
        first = masked_median(frames, valid)
        ok = ~np.isnan(first).any(-1)
        gains = [gains_onto(f, np.nan_to_num(first), v & ok) for f, v in zip(frames, valid)]
        for i, g in enumerate(gains):
            frames[i] = np.clip(frames[i].astype(np.float32) * g, 0, 255).astype(np.uint8)
        med = masked_median(frames, valid)
        cover = valid.sum(0)
        have = cover > 0
        hole_frac = float((~have).mean())
        log(f"room seen in {100 * (1 - hole_frac):.1f}% of the frame; holes {100 * hole_frac:.1f}%")
        # the generated fill starts from the sample with the most room in view
        best = int(np.argmax(valid.reshape(len(frames), -1).sum(1)))
        cmd = a.inpaint_cmd.split() if a.inpaint_cmd and a.inpaint != "cv" else []
        if a.inpaint == "gemini" and not cmd:
            raise SystemExit("plate: --inpaint gemini wants --inpaint-cmd")
        stage["median"] = time.time() - mark
        mark = time.time()
        out, how, info = fill_holes(med, have, frames[best], a.inpaint, cmd, log)
        stage["fill"] = time.time() - mark
        coverage = np.clip(cover * (255 // max(1, len(frames))), 0, 255).astype(np.uint8)

    plate8 = np.clip(out, 0, 255).astype(np.uint8)
    cv2.imwrite(a.out, cv2.cvtColor(plate8, cv2.COLOR_RGB2BGR))
    if a.coverage:
        cv2.imwrite(a.coverage, coverage)
    matches, moved, unusable = match_windows(a.video, times_all, mattes_all, plate8.astype(np.float32), windows, w,
                                             h, log)
    meta = {
        "analyser": VERSION,
        "video": os.path.basename(a.video),
        "size": [w, h],
        "samples": len(times_all),
        "blank": blanks,
        "locked": locked,
        "shiftPx": {"median": round(float(np.median(dist)), 2), "p90": round(float(np.percentile(dist, 90)), 2),
                    "max": round(float(dist.max()), 2)},
        "holes": round(hole_frac, 4),
        "filled": how,
        **info,
        "positions": len(groups),
        "plateSamples": len(times_used),
        "matches": matches,
        "moved": moved,
        "unusable": unusable,
        "seconds": {**{k: round(v, 1) for k, v in stage.items()}, "total": round(time.time() - t0, 1)},
    }
    json.dump(meta, open(a.json, "w"), indent=1)
    log(f"{how}; {time.time() - t0:.0f} s")


if __name__ == "__main__":
    main()
