#!/usr/bin/env python3
"""Clean background plate of a room from talking-head footage: a panorama when the camera moved.

Record the room the way you'd shoot it, move about (lean, step out of frame), and nudge or pan the
camera between holds to see more of the room. This builds one person-free picture of all of it:

1. Sample frames (--step) from the given ranges. Cut the person out of each (MediaPipe selfie
   segmenter, grown by --grow). Drop frames taken while the camera was moving, and frames whose
   background is far sharper than the rest (autofocus jumped to the room when you left the frame,
   so it no longer looks like the background of a shot, which is soft behind you).
2. Group the rest into camera positions: a frame joins a position when its background registers
   to that position's anchor frame (SIFT + RANSAC homography) within --position-px.
3. Per position: warp each frame onto the anchor, even out auto-exposure (per-channel gain on the
   background both share), take the per-pixel median of the person-free pixels.
4. Stitch the positions: register the position plates to each other (SIFT + RANSAC homography,
   largest-inlier tree), fit the lens's vignetting from the overlaps and take it out, match each
   position's exposure to what is already on the canvas, and lay them down base-first with a
   feathered seam. The base (--base, else the position with the most frames) keeps its framing:
   its pixels sit unwarped at `base_offset` in the canvas.

    just prep plate --out plate.png room.mp4:5.5-40 room.mp4:54.5-57.5 [--base 10] [--meta camera="Sony a6400"]

Give only ranges where the room looks the way the plate should (cut the stretches where the mic you
want gone is in frame; a median only drops what is absent most of the time).

Writes plate.png (RGBA, full res; alpha 0 = never seen), plate.coverage.png (frames behind each
pixel, and which position supplied it) and plate.json (sources, positions, homographies,
vignetting, what was dropped and why). `just prep fill` registers a shot into this canvas itself.

Limits: a homography is exact for a camera that only rotates; sliding it sideways shows parallax
(near objects shift against far ones), which shows as soft doubling at seams. Lighting is the
recording's: fill re-matches colour around each fill, it can't relight.
"""
import argparse, datetime, json, os, subprocess, warnings, urllib.request
import numpy as np, cv2
import mediapipe as mp
from mediapipe.tasks import python as mpp
from mediapipe.tasks.python import vision

SEG_URL = "https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite"
CACHE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src", "tools", "helpers")  # the helpers' model
REG = 2  # register at 1/REG resolution


def segmenter():
    path = os.path.join(CACHE, "selfie_segmenter.tflite")
    if not os.path.exists(path):
        os.makedirs(CACHE, exist_ok=True)
        urllib.request.urlretrieve(SEG_URL, path)
    return vision.ImageSegmenter.create_from_options(vision.ImageSegmenterOptions(
        base_options=mpp.BaseOptions(model_asset_path=path), output_confidence_masks=True))


def person_mask(seg, bgr, grow=60):
    """True where the person (plus a safety margin) is. Full-res bool."""
    h, w = bgr.shape[:2]
    small = cv2.resize(bgr, (w // 4, h // 4), interpolation=cv2.INTER_AREA)
    r = seg.segment(mp.Image(image_format=mp.ImageFormat.SRGB, data=cv2.cvtColor(small, cv2.COLOR_BGR2RGB)))
    m = (r.confidence_masks[0].numpy_view() > 0.3).astype(np.uint8)
    # the body and anything near its size; the segmenter also tags small bright things (a string of
    # fairy lights) as person in every frame, which would leave a hole there
    n, lab, st, _ = cv2.connectedComponentsWithStats(m)
    if n > 2:
        big = st[1:, cv2.CC_STAT_AREA].max()
        m = np.isin(lab, 1 + np.where(st[1:, cv2.CC_STAT_AREA] >= 0.15 * big)[0]).astype(np.uint8)
    g = max(1, grow // 4)
    m = cv2.dilate(m, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * g + 1, 2 * g + 1)))
    return cv2.resize(m, (w, h), interpolation=cv2.INTER_NEAREST).astype(bool)


def features(sift, bgr, keep):
    """SIFT on the 1/REG grey image where `keep` (full-res bool); points returned in full-res px."""
    g = cv2.cvtColor(cv2.resize(bgr, (bgr.shape[1] // REG, bgr.shape[0] // REG), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
    mk = cv2.resize(keep.astype(np.uint8) * 255, g.shape[::-1], interpolation=cv2.INTER_NEAREST)
    kp, de = sift.detectAndCompute(g, mk)
    return np.float32([k.pt for k in kp]) * REG, de


def register(fa, fb, min_inliers=40):
    """Homography taking a's pixels to b's (full res) and how far it moves a's matched points
    (median px), or (None, n_inliers, inf)."""
    (pa, da), (pb, db) = fa, fb
    if da is None or db is None or len(pa) < 8 or len(pb) < 8:
        return None, 0, np.inf
    m = cv2.BFMatcher().knnMatch(da, db, k=2)
    good = [p[0] for p in m if len(p) == 2 and p[0].distance < 0.75 * p[1].distance]
    if len(good) < min_inliers:
        return None, len(good), np.inf
    src = pa[[g.queryIdx for g in good]]; dst = pb[[g.trainIdx for g in good]]
    H, inl = cv2.findHomography(src, dst, cv2.RANSAC, 1.5 * REG)
    n = int(inl.sum()) if inl is not None else 0
    if H is None or n < min_inliers:
        return None, n, np.inf
    moved = cv2.perspectiveTransform(src[inl.ravel() > 0].reshape(-1, 1, 2), H).reshape(-1, 2) - src[inl.ravel() > 0]
    return H, n, float(np.median(np.hypot(moved[:, 0], moved[:, 1])))


def sharpness(bgr, keep):
    """Fine detail in the background: 99th percentile |Laplacian| at 1/4 res, lights and highlights
    left out (a lit bulb is sharp at any focus)."""
    g = cv2.cvtColor(cv2.resize(bgr, (bgr.shape[1] // 4, bgr.shape[0] // 4), interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
    k = cv2.resize(keep.astype(np.uint8), g.shape[::-1], interpolation=cv2.INTER_NEAREST).astype(bool) & (g < 200)
    return float(np.percentile(np.abs(cv2.Laplacian(g.astype(np.float32), cv2.CV_32F))[k], 99)) if k.sum() > 1000 else 0.0


def nanmedian_strips(frames, masks, H, W):
    plate = np.full((H, W, 3), np.nan, np.float32)
    cover = np.zeros((H, W), np.uint16)
    for y0 in range(0, H, 90):
        y1 = min(H, y0 + 90)
        st = np.stack([f[y0:y1] for f in frames]).astype(np.float32)
        mk = np.stack([m[y0:y1] for m in masks])
        st[~mk] = np.nan
        with warnings.catch_warnings():  # pixels nobody saw: NaN
            warnings.simplefilter("ignore", RuntimeWarning)
            plate[y0:y1] = np.nanmedian(st, axis=0)
        cover[y0:y1] = mk.sum(0)
    return plate, cover


def radius2(W, H):
    """Squared radius from the frame centre, 1.0 at the corners."""
    y, x = np.mgrid[0:H, 0:W].astype(np.float32)
    return ((x - W / 2) ** 2 + (y - H / 2) ** 2) / ((W / 2) ** 2 + (H / 2) ** 2)


def fit_vignette(plates, homs, W, H):
    """log V(r) = a r^2 + b r^4 + c r^6, shared by every position (same lens, same aperture), fitted
    from what two positions both saw: log I_i - log I_j = log V(r_i) - log V(r_j) + pair offset."""
    s = 8  # sample on a 1/8 grid of blurred plates
    small = [cv2.GaussianBlur(np.nan_to_num(p), (0, 0), 6)[::s, ::s] for p in plates]
    valid = [cv2.erode((~np.isnan(p).any(2)).astype(np.uint8), np.ones((41, 41), np.uint8))[::s, ::s].astype(bool) for p in plates]
    rows, rhs, pair_ix = [], [], []
    ys, xs = np.mgrid[0:H:s, 0:W:s]
    pts = np.float32(np.stack([xs.ravel(), ys.ravel()], 1)).reshape(-1, 1, 2)
    npairs = 0
    for i in range(len(plates)):
        for j in range(i + 1, len(plates)):
            Hij = np.linalg.inv(homs[j]) @ homs[i]  # i px → j px
            q = cv2.perspectiveTransform(pts, Hij).reshape(-1, 2)
            qi = np.round(q / s).astype(int)
            inside = (qi[:, 0] >= 0) & (qi[:, 0] < small[j].shape[1]) & (qi[:, 1] >= 0) & (qi[:, 1] < small[j].shape[0])
            vi = valid[i].ravel() & inside
            vi[vi] &= valid[j][qi[vi, 1], qi[vi, 0]]
            if vi.sum() < 500:
                continue
            Li = small[i].reshape(-1, 3)[vi].mean(1); Lj = small[j][qi[vi, 1], qi[vi, 0]].mean(1)
            ok = (Li > 12) & (Lj > 12) & (Li < 245) & (Lj < 245)
            p = pts.reshape(-1, 2)[vi][ok]; qq = q[vi][ok]
            ri = ((p[:, 0] - W / 2) ** 2 + (p[:, 1] - H / 2) ** 2) / ((W / 2) ** 2 + (H / 2) ** 2)
            rj = ((qq[:, 0] - W / 2) ** 2 + (qq[:, 1] - H / 2) ** 2) / ((W / 2) ** 2 + (H / 2) ** 2)
            rows.append(np.stack([ri - rj, ri ** 2 - rj ** 2, ri ** 3 - rj ** 3], 1))
            rhs.append(np.log(Li[ok]) - np.log(Lj[ok]))
            pair_ix.append(np.full(len(ri), npairs)); npairs += 1
    if not npairs:
        return [0.0, 0.0, 0.0], 0
    A = np.concatenate(rows); b = np.concatenate(rhs); pi = np.concatenate(pair_ix)
    if A[:, 0].std() < 0.05:  # the positions barely differ: r_i ≈ r_j everywhere, the fit is noise
        return [0.0, 0.0, 0.0], 0
    A = np.hstack([A, np.eye(npairs)[pi]])  # per-pair exposure offset
    keep = np.ones(len(b), bool)
    for _ in range(3):  # drop outliers (parallax, a moved object) and refit
        x, *_ = np.linalg.lstsq(A[keep], b[keep], rcond=None)
        res = np.abs(A @ x - b)
        keep = res < 3 * max(np.median(res[keep]) * 1.4826, 1e-3)
    return [float(v) for v in x[:3]], int(keep.sum())


GF = 16  # gain fields are worked out at 1/GF resolution


def small_lin(img):
    return cv2.resize(img.astype(np.float32), (img.shape[1] // GF, img.shape[0] // GF), interpolation=cv2.INTER_AREA)


def gain_field(frame, mask, ref_s, ref_v, W, H, sigma=12):
    """Per-pixel, per-channel gain (smooth, sigma*GF px) taking `frame` onto the reference plate,
    measured where both have background and spread by normalized convolution."""
    m = small_lin(mask.astype(np.float32)) * ref_v
    m = (m > 0.99).astype(np.float32)
    f = small_lin(frame)
    blur = lambda x: cv2.GaussianBlur(x, (0, 0), sigma)
    w = blur(m)[..., None] + 1e-6
    num = blur(ref_s * m[..., None]) / w; den = blur(f * m[..., None]) / w
    g_glob = np.median(ref_s[m > 0], 0) / np.maximum(np.median(f[m > 0], 0), 1)
    g = np.where(den > 4, num / np.maximum(den, 1e-3), g_glob)
    trust = np.clip(w / 0.2, 0, 1)  # far from any measured background: fall back to the global gain
    g = trust * g + (1 - trust) * g_glob
    return cv2.resize(np.clip(g, 0.5, 2.0).astype(np.float32), (W, H), interpolation=cv2.INTER_LINEAR)


HS = 4  # harmonize at 1/HS resolution


def harmonize_field(canvas, seen, cover, source, nfr, majority, step_max=14):
    import scipy.sparse as sp, scipy.sparse.linalg as spl
    CH, CW = seen.shape
    h, w = CH // HS, CW // HS
    img = cv2.resize(canvas, (w, h), interpolation=cv2.INTER_AREA)
    sv = cv2.resize(cv2.erode(seen.astype(np.uint8), np.ones((2 * HS + 1,) * 2, np.uint8)), (w, h), interpolation=cv2.INTER_NEAREST).astype(bool)
    key = source.astype(np.int64) * 65536 + cover  # which set of frames made the pixel
    key = key[HS // 2::HS, HS // 2::HS][:h, :w]
    frac = np.zeros((CH, CW), np.float32)
    for k, n in nfr.items():
        frac[source == k] = cover[source == k] / n
    pin = cv2.resize(frac, (w, h), interpolation=cv2.INTER_AREA) >= majority
    idx = -np.ones((h, w), np.int64); idx[sv] = np.arange(sv.sum()); n = int(sv.sum())
    rows, cols, vals, rhs = [], [], [], []
    r = 0
    for dy, dx in ((0, 1), (1, 0)):
        a_ = idx[:h - dy, :w - dx]; b_ = idx[dy:, dx:]
        ok = (a_ >= 0) & (b_ >= 0)
        ka = key[:h - dy, :w - dx]; kb = key[dy:, dx:]
        cut = (ka != kb)
        cut = cv2.dilate(cut.astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool)  # the step lands within a px
        grad = img[dy:, dx:] - img[:h - dy, :w - dx]
        ia, ib = a_[ok], b_[ok]; m = len(ia)
        rows += [np.arange(r, r + m)] * 2; cols += [ia, ib]; vals += [-np.ones(m), np.ones(m)]
        # a lighting step is a few levels; a bigger jump is an edge in the room (a shelf, a lamp) that
        # happens to sit on a change, and is kept
        cut &= np.abs(grad).max(2) < step_max
        t = np.where(cut[ok][:, None], -grad[ok], 0.0)
        rhs.append(t); r += m
    pin_ix = idx[sv & pin]; lam = np.where(sv & pin, 0.3, 0.02)[sv]
    rows.append(np.arange(r, r + n)); cols.append(np.arange(n)); vals.append(lam); rhs.append(np.zeros((n, 3))); r += n
    A = sp.csr_matrix((np.concatenate(vals), (np.concatenate(rows), np.concatenate(cols))), shape=(r, n))
    b = np.concatenate(rhs)
    N = (A.T @ A).tocsc(); lu = spl.splu(N)
    C = np.zeros((h, w, 3), np.float32)
    for c in range(3):
        C[..., c][sv] = lu.solve(A.T @ b[:, c])
    full = cv2.resize(C, (CW, CH), interpolation=cv2.INTER_LINEAR)
    print(f"  harmonize: correction p1/p99 {np.percentile(C[sv], 1):+.1f}/{np.percentile(C[sv], 99):+.1f} levels")
    return full * seen[..., None]


def disc_blur(img, r):
    """Lens defocus: a uniform disc of radius r px."""
    if r < 1: return img.copy()
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r + 1, 2 * r + 1)).astype(np.float32)
    return cv2.filter2D(img, -1, k / k.sum(), borderType=cv2.BORDER_REFLECT)


def ffprobe_summary(path):
    try:
        j = json.loads(subprocess.check_output(["ffprobe", "-v", "error", "-show_format", "-show_streams", "-of", "json", path]))
    except Exception:
        return {}
    v = next((s for s in j["streams"] if s["codec_type"] == "video"), {})
    return {"width": v.get("width"), "height": v.get("height"), "fps": v.get("r_frame_rate"),
            "codec": v.get("codec_name"), "pix_fmt": v.get("pix_fmt"), "color_transfer": v.get("color_transfer"),
            "duration_s": round(float(j["format"].get("duration", 0)), 3),
            "size_bytes": int(j["format"].get("size", 0)), "tags": j["format"].get("tags", {}),
            "file_mtime": datetime.datetime.fromtimestamp(os.path.getmtime(path)).isoformat(timespec="seconds")}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("clips", nargs="+", help="path:start-end (seconds)")
    ap.add_argument("--out", required=True)
    ap.add_argument("--step", type=float, default=0.25, help="seconds between sampled frames")
    ap.add_argument("--grow", type=int, default=60, help="px margin around the person")
    ap.add_argument("--base", type=float, default=None, help="a time (s) in the first clip whose camera position is the canvas's framing")
    ap.add_argument("--position-px", type=float, default=30, help="max shift (px) for a frame to join a position")
    ap.add_argument("--moving-px", type=float, default=6, help="shift (px) since the previous sample that counts as the camera moving")
    ap.add_argument("--sharp-ratio", type=float, default=1.3, help="drop frames whose background is this much sharper than the median")
    ap.add_argument("--feather", type=int, default=80, help="px of blend where one position meets another")
    ap.add_argument("--max-canvas", type=float, default=3.0, help="refuse a canvas bigger than this many frame widths/heights")
    ap.add_argument("--relight", type=int, default=2, help="passes of the per-frame smooth gain field (0 = global gain only)")
    ap.add_argument("--harmonize", type=float, default=0.4, help="share of a position's frames that counts as the majority lighting the steps are solved against (0 = off)")
    ap.add_argument("--debug", action="store_true", help="also write each position's plate (<out>.pos<k>.jpg)")
    ap.add_argument("--meta", action="append", default=[], help="key=value to record in the sidecar (camera, lens, room …)")
    a = ap.parse_args()
    seg = segmenter()
    sift = cv2.SIFT_create(6000)

    # 1. sample
    samples = []  # dict(t, src, frame, keep, feat, sharp)
    sources = {}
    for spec in a.clips:
        path, rng = spec.rsplit(":", 1)
        t0, t1 = map(float, rng.split("-"))
        sources.setdefault(path, ffprobe_summary(path))
        cap = cv2.VideoCapture(path); fps = cap.get(cv2.CAP_PROP_FPS)
        cap.set(cv2.CAP_PROP_POS_FRAMES, int(round(t0 * fps)))
        i = int(round(t0 * fps)); nxt = t0; prev = None
        while True:
            ok = cap.grab()
            if not ok or i / fps > t1 + 1e-6: break
            t = i / fps; i += 1
            if t + 1e-6 < nxt: continue
            nxt += a.step
            _, f = cap.retrieve()
            keep = ~person_mask(seg, f, a.grow)
            s = dict(t=round(t, 3), src=path, frame=f, keep=keep, feat=features(sift, f, keep), sharp=sharpness(f, keep))
            # camera moving? shift against the previous sample
            if prev is not None:
                s["move"] = register(s["feat"], prev["feat"], 20)[2]
            else:
                s["move"] = 0.0
            samples.append(s); prev = s
        print(f"  sampled {os.path.basename(path)} {t0}-{t1}s", flush=True)
    H, W = samples[0]["frame"].shape[:2]
    # the person blurs when they move fast and the segmenter misses the smear: keep only what is
    # background in this sample and both its neighbours
    for k, s in enumerate(samples):
        s["bg"] = s["keep"].copy()
        for j in (k - 1, k + 1):
            if 0 <= j < len(samples) and samples[j]["src"] == s["src"]:
                s["bg"] &= samples[j]["keep"]
    med_sharp = float(np.median([s["sharp"] for s in samples]))
    dropped = []
    for k, s in enumerate(samples):
        nxt_move = samples[k + 1]["move"] if k + 1 < len(samples) and samples[k + 1]["src"] == s["src"] else 0
        if s["move"] > a.moving_px or nxt_move > a.moving_px:
            s["drop"] = f"camera moving ({max(s['move'], nxt_move):.1f}px)"
        elif s["sharp"] > a.sharp_ratio * med_sharp:
            s["drop"] = f"background sharp {s['sharp']:.0f} vs median {med_sharp:.0f} (focus left the person)"
        elif s["keep"].mean() < 0.2:
            s["drop"] = "under 20% background visible"
        if "drop" in s:
            dropped.append({"t": s["t"], "src": os.path.basename(s["src"]), "why": s["drop"]})
    used = [s for s in samples if "drop" not in s]
    print(f"{len(samples)} samples, {len(used)} used; median background sharpness {med_sharp:.1f}")
    for d in dropped:
        print(f"  drop {d['src']} @{d['t']:.2f}s: {d['why']}")

    # 2. positions: a frame joins the first position whose anchor it registers to within --position-px
    positions = []  # dict(anchor=sample, members=[(sample, H_to_anchor)], last=sample index)
    for n_s, s in enumerate(used):
        for p in sorted(positions, key=lambda p: -p["last"]):  # most recently used first
            Hs, n, moved = register(s["feat"], p["anchor"]["feat"])
            if moved <= a.position_px:
                p["members"].append((s, Hs)); p["last"] = n_s; break
        else:
            positions.append(dict(anchor=s, members=[(s, np.eye(3))], last=n_s))
    positions = [p for p in positions if len(p["members"]) >= 3]
    print(f"{len(positions)} camera positions (3+ frames each)")

    # 3. per-position median, frames warped onto the anchor and exposure-matched to it
    plates, covers = [], []
    for k, p in enumerate(positions):
        ref = p["anchor"]
        frames, masks = [], []
        for s, Hs in p["members"]:
            f = cv2.warpPerspective(s["frame"], Hs, (W, H), flags=cv2.INTER_LINEAR)
            m = cv2.warpPerspective(s["bg"].astype(np.uint8), Hs, (W, H), flags=cv2.INTER_NEAREST).astype(bool)
            m &= cv2.warpPerspective(np.ones((H, W), np.uint8), Hs, (W, H), flags=cv2.INTER_NEAREST, borderValue=0).astype(bool)
            common = m & ref["keep"]
            gain = np.median(ref["frame"][common].astype(np.float32), 0) / np.maximum(np.median(f[common].astype(np.float32), 0), 1)
            frames.append(np.clip(f.astype(np.float32) * gain, 0, 255).astype(np.uint8)); masks.append(m)
        plate, cover = nanmedian_strips(frames, masks, H, W)
        # the person shades the room and the camera's exposure shifts as they move, so a global gain
        # leaves a lighter or darker silhouette wherever the median's set of frames changes. Pull each
        # frame onto the median with a smooth gain field (its own background vs the median), then take
        # the median again.
        for _ in range(a.relight):
            # reference = only where most frames agree (the majority's lighting); the rest is
            # extrapolated smoothly, so the few frames that see behind the person take that lighting too
            ref_s = small_lin(np.nan_to_num(plate)); ref_v = small_lin((cover >= 0.4 * len(frames)).astype(np.float32))
            for n_f in range(len(frames)):
                frames[n_f] = np.clip(frames[n_f] * gain_field(frames[n_f], masks[n_f], ref_s, ref_v, W, H), 0, 255).astype(np.uint8)
            plate, cover = nanmedian_strips(frames, masks, H, W)
        ts = [s["t"] for s, _ in p["members"]]
        p["info"] = {"anchor_t": ref["t"], "src": os.path.basename(ref["src"]), "frames": len(ts),
                     "times": [min(ts), max(ts)], "unseen": round(float((cover == 0).mean()), 4)}
        print(f"  position {k}: {len(ts)} frames {min(ts):.2f}-{max(ts):.2f}s (anchor {ref['t']:.2f}s), unseen {(cover == 0).mean():.1%}", flush=True)
        plates.append(plate); covers.append(cover)
        if a.debug:
            cv2.imwrite(f"{os.path.splitext(a.out)[0]}.pos{k}.jpg", cv2.resize(np.nan_to_num(plate).astype(np.uint8), (W // 2, H // 2)))
        del frames, masks

    # 4. stitch: register plates to each other, build a max-inlier tree from the base
    if a.base is not None:  # the position holding the sample nearest that time
        base = min(range(len(positions)), key=lambda k: min(abs(s["t"] - a.base) for s, _ in positions[k]["members"]))
    else:
        base = max(range(len(positions)), key=lambda k: len(positions[k]["members"]))
    pfeat = [features(sift, np.nan_to_num(pl).astype(np.uint8), ~np.isnan(pl).any(2)) for pl in plates]
    edges = {}
    for i in range(len(plates)):
        for j in range(len(plates)):
            if i != j:
                Hij, n, _ = register(pfeat[i], pfeat[j], 30)
                print(f"  register position {i}→{j}: {n} inliers" + ("" if Hij is not None else " (no)"))
                if Hij is not None:
                    edges[(i, j)] = (Hij, n)
    homs = {base: np.eye(3)}; order = [base]; parent = {}
    while True:  # Prim: attach the unplaced position with the strongest link to a placed one
        best = max(((n, i, j) for (i, j), (_, n) in edges.items() if i not in homs and j in homs), default=None)
        if best is None: break
        n, i, j = best
        homs[i] = homs[j] @ edges[(i, j)][0]; order.append(i); parent[i] = (j, n)
    for k in range(len(plates)):
        if k not in homs:
            print(f"  position {k} didn't register to the others; left out")
    idx = order
    print("stitch order: " + ", ".join(f"{k}" + (f"←{parent[k][0]} ({parent[k][1]} inliers)" if k in parent else " (base)") for k in idx))

    # vignetting, from the overlaps, then out of every plate
    vig, nvig = fit_vignette([plates[k] for k in idx], [homs[k] for k in idx], W, H) if len(idx) > 1 else ([0, 0, 0], 0)
    r2 = radius2(W, H)
    V = np.exp(vig[0] * r2 + vig[1] * r2 ** 2 + vig[2] * r2 ** 3)
    print(f"vignetting log V = {vig[0]:+.3f} r² {vig[1]:+.3f} r⁴ {vig[2]:+.3f} r⁶ ({nvig} samples); corner {V[0, 0]:.2f}x centre")
    for k in idx:
        plates[k] = plates[k] / V[..., None]

    # canvas
    corners = np.concatenate([cv2.perspectiveTransform(np.float32([[0, 0], [W, 0], [W, H], [0, H]]).reshape(-1, 1, 2), homs[k]) for k in idx])
    x0, y0 = np.floor(corners.min((0, 1))).astype(int); x1, y1 = np.ceil(corners.max((0, 1))).astype(int)
    CW, CH = x1 - x0, y1 - y0
    if CW > a.max_canvas * W or CH > a.max_canvas * H:
        raise SystemExit(f"canvas {CW}x{CH} is implausibly large: a bad registration; check the positions")
    T = np.array([[1, 0, -x0], [0, 1, -y0], [0, 0, 1]], np.float64)
    stem_dbg = os.path.splitext(a.out)[0]
    bx, by = -x0, -y0

    # holes behind the person: what they never left (in the frames kept). If they stepped out of frame, autofocus
    # went to the room and those frames were dropped as too sharp; fill the holes from them, defocused
    # with the disc that best matches the canvas around the holes, exposure-matched there.
    # Done right after the base position is laid, so these holes come from the same viewpoint (no
    # parallax) before any other position can reach them.
    def focus_fill(canvas):
        focus_info = None
        hole = np.zeros((CH, CW), bool); hole[by:by + H, bx:bx + W] = True
        hole &= ~have.astype(bool)
        # only frames focused on the room, not the ones caught mid-refocus
        focus = [s for s in samples if s.get("drop", "").startswith("background sharp") and s["sharp"] > 3 * med_sharp]
        if hole.sum() > 1000 and len(focus) >= 3:
            f0 = focus[0]; frames, masks = [], []
            for s in focus:
                Hs, n, moved = register(s["feat"], f0["feat"])
                if moved > a.position_px: continue
                frames.append(cv2.warpPerspective(s["frame"], Hs, (W, H)))
                masks.append(cv2.warpPerspective(s["bg"].astype(np.uint8), Hs, (W, H), flags=cv2.INTER_NEAREST).astype(bool)
                             & cv2.warpPerspective(np.ones((H, W), np.uint8), Hs, (W, H), flags=cv2.INTER_NEAREST).astype(bool))
            sp, sc = nanmedian_strips(frames, masks, H, W); del frames, masks
            sp /= V[..., None]
            sv = ~np.isnan(sp).any(2)
            best_h = None
            for r0 in (8, 0, 16):  # match features on a defocused copy: sharp-vs-soft SIFT is weak
                blur = disc_blur(np.nan_to_num(sp), r0) if r0 else np.nan_to_num(sp)
                Hf, n, _ = register(features(sift, np.clip(blur, 0, 255).astype(np.uint8), sv), pfeat[base], 30)
                if Hf is not None and (best_h is None or n > best_h[1]): best_h = (Hf, n)
            if best_h is None:
                print("  focus fill: the empty-room frames didn't register to the base position; holes left")
            else:
                M = T @ homs[base] @ best_h[0]
                Sw = cv2.warpPerspective(np.nan_to_num(sp), M, (CW, CH))
                sw = cv2.warpPerspective(cv2.erode(sv.astype(np.uint8), np.ones((9, 9), np.uint8)), M, (CW, CH), flags=cv2.INTER_NEAREST).astype(bool)
                near = cv2.dilate(hole.astype(np.uint8), np.ones((301, 301), np.uint8)).astype(bool)
                ys, xs = np.where(near); ry0, ry1, rx0, rx1 = ys.min(), ys.max() + 1, xs.min(), xs.max() + 1
                box = (slice(ry0, ry1), slice(rx0, rx1))
                ring = (near & have.astype(bool) & sw)[box]
                # defocus: the disc whose blurred copy best matches the canvas's fine detail around the holes
                # (high-passed, so lighting differences barely count; harmonize matches the lighting below)
                def hp(img): return img.mean(2) - cv2.GaussianBlur(img.mean(2), (0, 0), 20)
                target = hp(canvas[box])[ring]
                fits = [(float(np.abs(hp(disc_blur(Sw[box], r))[ring] - target).mean()), r) for r in range(0, 41, 2)]
                err, r = min(fits)
                Bl = disc_blur(Sw[box], r)
                g = np.median(canvas[box][ring], 0) / np.maximum(np.median(Bl[ring], 0), 1e-3)
                L = np.zeros_like(canvas); L[box] = disc_blur(Sw[box], r) * g
                if a.debug:  # the whole empty-room plate, defocused, for comparing lighting
                    cv2.imwrite(stem_dbg + ".focusfull.png", np.clip(disc_blur(Sw, r) * g, 0, 255).astype(np.uint8))
                v = sw & cv2.dilate(hole.astype(np.uint8), np.ones((2 * a.feather + 1,) * 2, np.uint8)).astype(bool)
                d = cv2.distanceTransform(have, cv2.DIST_L2, 5)
                w_old = np.clip(d / a.feather, 0, 1)[..., None] * have[..., None]
                canvas = np.where(v[..., None], w_old * canvas + (1 - w_old) * L, canvas)
                new = v & ~have.astype(bool)
                source[new] = 254; cover[new] = 0
                np.bitwise_or(have, v.astype(np.uint8), out=have)
                if a.debug:
                    cv2.imwrite(stem_dbg + ".focus.png", np.clip(L, 0, 255).astype(np.uint8))
                focus_info = {"frames": len(focus), "times": [focus[0]["t"], focus[-1]["t"]], "inliers": best_h[1],
                              "disc_radius_px": r, "gain": [round(float(x), 4) for x in g],
                              "filled_fraction": round(float(new.mean()), 4)}
                print(f"  focus fill: {len(focus)} empty-room frames, defocus disc r={r}px, filled {new.sum()} px")
        return canvas, focus_info

    canvas = np.zeros((CH, CW, 3), np.float32); have = np.zeros((CH, CW), np.uint8)
    cover = np.zeros((CH, CW), np.uint16); source = np.full((CH, CW), 255, np.uint8)
    gains = {}; nfr = {}; focus_info = None
    for k in idx:
        M = T @ homs[k]
        valid = ~np.isnan(plates[k]).any(2)
        valid = cv2.erode(valid.astype(np.uint8), np.ones((9, 9), np.uint8))
        L = cv2.warpPerspective(np.nan_to_num(plates[k]), M, (CW, CH), flags=cv2.INTER_LINEAR)
        v = cv2.warpPerspective(valid, M, (CW, CH), flags=cv2.INTER_NEAREST).astype(bool)
        c = cv2.warpPerspective(covers[k], M, (CW, CH), flags=cv2.INTER_NEAREST)
        overlap = v & have.astype(bool)
        if overlap.sum() > 5000:
            g = np.median(canvas[overlap], 0) / np.maximum(np.median(L[overlap], 0), 1e-3)
            L *= g
        else:
            g = np.ones(3)
        gains[k] = [round(float(x), 4) for x in g]
        if not have.any():
            canvas[v] = L[v]
        else:
            # where the canvas already has pixels, they win; blend over --feather px inside their edge
            d = cv2.distanceTransform(have, cv2.DIST_L2, 5)
            w_old = np.clip(d / a.feather, 0, 1)[..., None] * have[..., None]
            canvas = np.where(v[..., None], w_old * canvas + (1 - w_old) * L, canvas)
        new = v & ~have.astype(bool)
        source[new] = k; cover[new] = c[new]; nfr[k] = len(positions[k]["members"])
        have |= v.astype(np.uint8)
        if k == base:
            canvas, focus_info = focus_fill(canvas)
    seen = have.astype(bool)
    # 6. harmonize: every place the median's set of frames changes (a person outline in some frame, a
    # position seam, the focus fill's edge) can step, because each moment had its own lighting. Solve
    # for a correction field whose gradient cancels the image's gradient across those changes and is
    # flat elsewhere, pinned to zero where most frames agree (the majority's lighting). At 1/HS res;
    # a step's own few pixels stay a little soft.
    if a.harmonize > 0:
        canvas = canvas + harmonize_field(canvas, seen, cover, source, nfr, a.harmonize)
    out = np.dstack([np.clip(np.round(canvas), 0, 255).astype(np.uint8), (seen * 255).astype(np.uint8)])
    cv2.imwrite(a.out, out)
    stem = os.path.splitext(a.out)[0]
    pal = np.array([[230, 159, 0], [86, 180, 233], [0, 114, 178], [240, 228, 66], [213, 94, 0], [204, 121, 167], [0, 158, 115], [128, 128, 128]], np.uint8)
    vis = np.zeros((CH, CW, 3), np.uint8)
    vis[seen] = pal[source[seen] % len(pal)]
    vis[source == 254] = (255, 255, 255)  # focus fill
    vis = (vis.astype(np.float32) * (0.35 + 0.65 * np.clip(cover / max(1, cover.max()), 0, 1))[..., None]).astype(np.uint8)
    cv2.imwrite(stem + ".coverage.png", vis)

    meta = dict(kv.split("=", 1) for kv in a.meta)
    side = {
        "plate": os.path.basename(a.out), "canvas": [int(CW), int(CH)], "frame": [W, H],
        "base_position": base, "base_offset": [int(bx), int(by)],
        "unseen": round(float((~seen).mean()), 4),
        "built": datetime.datetime.now().isoformat(timespec="seconds"), "by": "studio prep/bg-plate.py",
        "args": {"clips": a.clips, "step": a.step, "grow": a.grow, "base": a.base, "position_px": a.position_px,
                 "moving_px": a.moving_px, "relight": a.relight, "harmonize": a.harmonize, "sharp_ratio": a.sharp_ratio, "feather": a.feather},
        "sources": {os.path.basename(k): v for k, v in sources.items()},
        "vignetting_logV_r2_r4_r6": [round(v, 5) for v in vig], "vignetting_samples": nvig,
        "positions": [dict(id=k, **positions[k]["info"], homography_to_canvas=np.round(T @ homs[k], 6).tolist(),
                           exposure_gain=gains.get(k), stitched_from=(parent[k][0] if k in parent else None),
                           inliers=(parent[k][1] if k in parent else None)) for k in idx],
        "focus_fill": focus_info,
        "samples": len(samples), "used": len(used), "dropped": dropped,
        **({"meta": meta} if meta else {}),
    }
    with open(stem + ".json", "w") as fh:
        json.dump(side, fh, indent=2)
    print(f"wrote {a.out} ({CW}x{CH}, base framing at +{bx},+{by}); never seen: {(~seen).mean():.2%}")


if __name__ == "__main__":
    main()
