#!/usr/bin/env python3
"""Fill part of a locked-off shot from a clean background plate (remove a mic, a stand, clutter).

The plate is `just prep plate`'s canvas (a panorama, or one camera position): the shot's own
person-free background is registered into it (SIFT + RANSAC homography, away from the thing being
removed) and that part of the plate is warped onto the shot, the lens's vignetting put back (from
the plate's .json). --no-register for an old plate already in the shot's framing.

The mask is found, not drawn: inside --region, wherever the shot's own background (its
person-free median) differs from the plate. It is grown and feathered so the seam is soft.
The plate is colour-matched to the shot in a ring just outside the mask. Per frame, the
person (MediaPipe selfie segmenter) is cut out of the fill so they always stay in front.

    just prep fill shot.mp4 plate.png out.mp4 --poly "0,0 260,0 290,900 820,1150 830,1520 0,1720" [--debug]
    just prep fill shot.mp4 plate.png out.mp4 --region 0,0,1100,1800

Check --debug's <out>.compare.png before the full render. After rendering, a leak check runs over every
frame and reports any where the object shows back through.

--poly gives the mask by hand instead (full-res px): for objects whose colour is close to what's
behind them (a black mic arm on dark blinds), where the found mask comes out patchy.

--debug writes <out>.mask.png and <out>.compare.png and stops before encoding.
"""
import argparse, os, warnings, subprocess, json
import numpy as np, cv2
import mediapipe as mp
from mediapipe.tasks import python as mpp
from mediapipe.tasks.python import vision

SEG_URL = "https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite"
SEG = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src", "tools", "helpers", "selfie_segmenter.tflite")


def person(seg, bgr):
    h, w = bgr.shape[:2]
    small = cv2.cvtColor(cv2.resize(bgr, (w // 4, h // 4)), cv2.COLOR_BGR2RGB)
    conf = seg.segment(mp.Image(image_format=mp.ImageFormat.SRGB, data=small)).confidence_masks[0].numpy_view().copy()
    # keep only the biggest blob (the body): the segmenter sometimes tags bits of a mic or lamp as person,
    # and a stray blob there would punch the object back through the fill
    n, lab, stats, _ = cv2.connectedComponentsWithStats((conf > 0.3).astype(np.uint8))
    if n > 1:
        body = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
        conf[cv2.dilate((lab == body).astype(np.uint8), np.ones((9, 9), np.uint8)) == 0] = 0
    return cv2.resize(conf, (w, h))  # 0..1 float


def register(shot, shot_ok, plate, plate_ok, scale=2):
    """Homography taking shot px to plate px (SIFT on the backgrounds at 1/scale, RANSAC), its inlier
    count and median residual (px)."""
    sift = cv2.SIFT_create(8000)
    def feat(img, ok):
        g = cv2.cvtColor(cv2.resize(img, (img.shape[1] // scale, img.shape[0] // scale), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
        m = cv2.resize(cv2.erode(ok.astype(np.uint8), np.ones((15, 15), np.uint8)) * 255, g.shape[::-1], interpolation=cv2.INTER_NEAREST)
        kp, de = sift.detectAndCompute(g, m)
        return np.float32([k.pt for k in kp]) * scale, de
    (pa, da), (pb, db) = feat(shot, shot_ok), feat(plate, plate_ok)
    good = [p[0] for p in cv2.BFMatcher().knnMatch(da, db, k=2) if len(p) == 2 and p[0].distance < 0.75 * p[1].distance]
    if len(good) < 30:
        raise SystemExit(f"the shot doesn't register to the plate ({len(good)} matches): a different room or framing?")
    src = pa[[g.queryIdx for g in good]]; dst = pb[[g.trainIdx for g in good]]
    Hs, inl = cv2.findHomography(src, dst, cv2.RANSAC, 3.0)
    inl = inl.ravel() > 0
    res = np.linalg.norm(cv2.perspectiveTransform(src[inl].reshape(-1, 1, 2), Hs).reshape(-1, 2) - dst[inl], axis=1)
    return Hs, int(inl.sum()), float(np.median(res))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("shot"); ap.add_argument("plate"); ap.add_argument("out")
    ap.add_argument("--region", help="x0,y0,x1,y1 where the thing to remove is (mask found by difference)")
    ap.add_argument("--poly", help='"x,y x,y …" polygon to fill instead of a found mask')
    ap.add_argument("--thresh", type=float, default=18, help="colour difference (0-255) that counts as 'not background'")
    ap.add_argument("--grow", type=int, default=30, help="px to grow the mask (shadows, edge halo)")
    ap.add_argument("--feather", type=int, default=40, help="px of soft edge")
    ap.add_argument("--no-register", action="store_true", help="the plate is already in the shot's framing")
    ap.add_argument("--debug", action="store_true")
    a = ap.parse_args()
    if not os.path.exists(SEG):
        import urllib.request
        urllib.request.urlretrieve(SEG_URL, SEG)
    seg = vision.ImageSegmenter.create_from_options(vision.ImageSegmenterOptions(
        base_options=mpp.BaseOptions(model_asset_path=SEG), output_confidence_masks=True))
    if not (a.region or a.poly): ap.error("give --region or --poly")
    cap = cv2.VideoCapture(a.shot)
    W, H = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))

    # 1. the shot's own person-free median background (every ~1 s)
    n = int(cap.get(cv2.CAP_PROP_FRAME_COUNT)); fps = cap.get(cv2.CAP_PROP_FPS)
    samples, keeps = [], []
    for i in range(0, n, max(1, int(fps))):
        cap.set(cv2.CAP_PROP_POS_FRAMES, i); ok, f = cap.read()
        if not ok: break
        samples.append(f); keeps.append(person(seg, f) < 0.3)
    st = np.stack(samples).astype(np.float32); kp = np.stack(keeps)
    st[~kp] = np.nan
    with warnings.catch_warnings():  # pixels the person covers in every frame: NaN, filled below
        warnings.simplefilter("ignore", RuntimeWarning)
        shot_bg = np.nanmedian(st, axis=0)
    seen = ~np.isnan(shot_bg).any(axis=2)
    shot_bg = np.nan_to_num(shot_bg)

    # 1b. the plate in the shot's framing: register the shot's background into the plate (a panorama
    # canvas, or a plate shot from this very framing) and warp that part of the plate onto the shot
    raw = cv2.imread(a.plate, cv2.IMREAD_UNCHANGED)
    plate_rgb = np.ascontiguousarray(raw[..., :3])
    plate_ok = raw[..., 3] > 0 if raw.shape[2] == 4 else plate_rgb.max(axis=2) > 0
    side = os.path.splitext(a.plate)[0] + ".json"
    vig = json.load(open(side)).get("vignetting_logV_r2_r4_r6", [0, 0, 0]) if os.path.exists(side) else [0, 0, 0]
    if a.no_register:
        if plate_rgb.shape[:2] != (H, W): ap.error("--no-register needs a plate the size of the shot")
        Hs = np.eye(3)
    else:
        avoid = np.zeros((H, W), np.uint8)  # the thing being removed isn't in the plate: no features there
        if a.poly:
            cv2.fillPoly(avoid, [np.array([[int(v) for v in pt.split(",")] for pt in a.poly.split()], np.int32)], 1)
        else:
            x0, y0, x1, y1 = map(int, a.region.split(",")); avoid[y0:y1, x0:x1] = 1
        avoid = cv2.dilate(avoid, np.ones((61, 61), np.uint8)).astype(bool)
        Hs, ninl, err = register(shot_bg.astype(np.uint8), seen & ~avoid, plate_rgb, plate_ok)
        print(f"registered shot → plate: {ninl} inliers, median residual {err:.2f}px; shot origin at "
              f"({Hs[0, 2]:.0f},{Hs[1, 2]:.0f}) in the plate")
    plate = cv2.warpPerspective(plate_rgb, Hs, (W, H), flags=cv2.INTER_LINEAR | cv2.WARP_INVERSE_MAP)
    ok_in = cv2.warpPerspective(plate_ok.astype(np.uint8), Hs, (W, H), flags=cv2.INTER_NEAREST | cv2.WARP_INVERSE_MAP)
    holes = (ok_in == 0).astype(np.uint8)  # never-seen pixels, or the shot reaching past the plate
    if holes.any():
        plate = cv2.inpaint(plate, holes, 5, cv2.INPAINT_TELEA)
    plate = plate.astype(np.float32)
    if any(vig):  # the plate is stored with the lens's vignetting taken out; put the shot's back
        y, x = np.mgrid[0:H, 0:W].astype(np.float32)
        r2 = ((x - W / 2) ** 2 + (y - H / 2) ** 2) / ((W / 2) ** 2 + (H / 2) ** 2)
        plate *= np.exp(vig[0] * r2 + vig[1] * r2 ** 2 + vig[2] * r2 ** 3)[..., None]

    # 2. mask: a given polygon, or wherever the shot's background differs from the plate in --region
    m = np.zeros((H, W), np.uint8)
    if a.poly:
        pts = np.array([[int(v) for v in pt.split(",")] for pt in a.poly.split()], np.int32)
        cv2.fillPoly(m, [pts], 1)
    else:
        x0, y0, x1, y1 = map(int, a.region.split(","))
        diff = np.abs(shot_bg - plate).max(axis=2)
        reg = (slice(y0, y1), slice(x0, x1))
        m[reg] = ((diff[reg] > a.thresh) & seen[reg]).astype(np.uint8)
        m = cv2.morphologyEx(m, cv2.MORPH_OPEN, np.ones((9, 9), np.uint8))   # drop speckle
        m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, np.ones((61, 61), np.uint8))  # fill the object solid
    m = cv2.dilate(m, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * a.grow + 1,) * 2))
    # fully opaque inside, soft only outward: the object never ghosts through
    soft = cv2.GaussianBlur(cv2.dilate(m, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (a.feather + 1,) * 2)).astype(np.float32), (0, 0), a.feather / 2)
    alpha = np.maximum(m.astype(np.float32), soft)

    # 3. colour-match the plate to the shot in a ring just outside the mask
    ring = cv2.dilate(m, np.ones((121, 121), np.uint8)).astype(bool) & ~cv2.dilate(m, np.ones((41, 41), np.uint8)).astype(bool) & seen
    gain = np.median(shot_bg[ring], axis=0) / np.maximum(np.median(plate[ring], axis=0), 1)
    plate_m = np.clip(plate * gain, 0, 255)
    print(f"mask: {m.mean():.2%} of frame, bbox x={np.where(m.any(0))[0][[0, -1]]} y={np.where(m.any(1))[0][[0, -1]]}; ring gain {np.round(gain, 3)}")

    if a.debug:
        stem = os.path.splitext(a.out)[0]
        vis = shot_bg.copy(); vis[..., 2] = np.maximum(vis[..., 2], alpha * 255)
        cv2.imwrite(stem + ".mask.png", vis.astype(np.uint8))
        filled = shot_bg * (1 - alpha[..., None]) + plate_m * alpha[..., None]
        crop = lambda im: cv2.resize(im[0:H * 3 // 4, 0:W // 2].astype(np.uint8), (W // 4, H * 3 // 8))
        cv2.imwrite(stem + ".compare.png", np.hstack([crop(shot_bg), crop(filled)]))
        print("debug images written"); return

    # 4. render
    dec = subprocess.Popen(["ffmpeg", "-v", "error", "-i", a.shot, "-f", "rawvideo", "-pix_fmt", "bgr24", "-"], stdout=subprocess.PIPE)
    rate = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                                               "stream=r_frame_rate", "-of", "json", a.shot]))["streams"][0]["r_frame_rate"]
    enc = subprocess.Popen(["ffmpeg", "-y", "-v", "error", "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{W}x{H}", "-r", rate,
                            "-i", "-", "-i", a.shot, "-map", "0:v", "-map", "1:a?", "-c:v", "libx264", "-crf", "16",
                            "-preset", "fast", "-pix_fmt", "yuv420p", "-c:a", "copy", a.out], stdin=subprocess.PIPE)
    ys, xs = np.where(alpha > 0.002); by0, by1, bx0, bx1 = ys.min(), ys.max() + 1, xs.min(), xs.max() + 1
    al = alpha[by0:by1, bx0:bx1, None]; pl = plate_m[by0:by1, bx0:bx1]
    i = 0
    while True:
        buf = dec.stdout.read(W * H * 3)
        if len(buf) < W * H * 3: break
        f = np.frombuffer(buf, np.uint8).reshape(H, W, 3).copy()
        p = cv2.GaussianBlur(np.ascontiguousarray(person(seg, f)[by0:by1, bx0:bx1]), (0, 0), 6)
        a_eff = al * (1 - np.clip(p * 1.5, 0, 1))[..., None]
        roi = f[by0:by1, bx0:bx1].astype(np.float32)
        f[by0:by1, bx0:bx1] = (roi * (1 - a_eff) + pl * a_eff).astype(np.uint8)
        enc.stdin.write(f.tobytes()); i += 1
        if i % 150 == 0: print(f"{i} frames")
    enc.stdin.close(); enc.wait(); dec.wait()
    print(f"wrote {a.out} ({i} frames)")
    leak_check(a.out, m)


def leak_check(path, mask):
    """Every frame's mask core vs the first frame's: a clean fill is flat (only encode noise);
    the object bleeding back through (a stray person blob, say) shows up as spikes."""
    core = cv2.erode(mask, np.ones((41, 41), np.uint8)).astype(bool)
    cap = cv2.VideoCapture(path); fps = cap.get(cv2.CAP_PROP_FPS)
    ok, f0 = cap.read(); ref = f0[core].astype(np.float32); d = []
    while True:
        ok, f = cap.read()
        if not ok: break
        d.append(np.abs(f[core].astype(np.float32) - ref).mean())
    d = np.array(d); bad = np.where(d > np.median(d) * 2 + 2)[0]
    print(f"leak check: {len(d)} frames, median {np.median(d):.2f}, max {d.max():.2f}; "
          + ("clean" if not len(bad) else f"{len(bad)} SPIKE frames, first at {[round((b + 1) / fps, 2) for b in bad[:8]]} s"))


if __name__ == "__main__":
    main()
