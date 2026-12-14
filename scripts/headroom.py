"""Headroom: the person's clipped cap (or dark hair) completed above the frame's top edge, and a plain band around it.
`prep-headroom.py` (`just prep headroom`) runs it over a recording; this module is the per-frame work, numpy + cv2
only, so its tests need no media and no Vision.

  profile()   per frame, from the person matte: the head's silhouette row by row (half width + centre, sub-pixel),
              from the top of the silhouette down to the brim (the last row with dark pixels just inside both edges).
              A frame is clipped when the silhouette reaches row 0.
  Bank        the same recording's unclipped profiles, normalised by the cap's width W.
  complete()  for a clipped frame: the hidden top y and the templates whose visible part matches (half width and lean
              on the dome rows, the seam row weighted extra); the best 3 averaged.
  smooth()    a centred Gaussian over time (sigma 1.5 frames), unclipped frames weighted 3x.
  patch()     the made-up rows as RGBA: outline from the template, seam-matched to the real row 0; colour from the
              visible band (shading across the cap, a rim profile, the vertical gradient, grain); a feather into the
              real rows 0..K; motion blur along the head's motion (the default; --no-blur keeps it sharp).
  fill_band() the rest of the new rows: the frame's top rows with the person taken out, mirrored for a few rows and
              stretched upward with growing blur, so a full-frame crop never shows a line.
  compose()   band + frame + patch into the taller frame.

Every length is in px of a 1080-line frame times `s` (the frame's height / 1080), so the same code runs on 1080p and
4K. Prototype, validation and judge scores: the cap-redraw notes linked from docs/headroom.md."""
from __future__ import annotations

import numpy as np
import cv2

DOME_U = 0.55       # match on rows down to this depth (in units of the cap's width)
BANK_MAX = 240      # templates kept (evenly spaced over the unclipped frames)
DARK = 135          # luma below which a pixel just inside the edge counts as cap
SEAM_MID = 0.4      # the seam's middle (of its half width) that must be cap-dark for a cap to be drawn (patch)
SKIN_WARM = 15      # R - B of the seam's middle over its sides' from which the middle is skin (seam_skin)
BAND_SPREAD = 1.0   # fill_band: the band's horizontal blur grows by this many px per row above the frame
BAND_FAR = 0.8      # fill_band: how much of the row's broad colour the band's top row is


def head_window(matte: np.ndarray) -> tuple[int, int, int] | None:
    """(x0, x1, y1): a box around the head, from the matte alone. The largest person region in the top 60% of the
    frame; its top rows' centre; +-0.3 H across and 0.36 H down from its top (past the brim, short of the
    shoulders)."""
    H, Wd = matte.shape
    m = (matte[: int(0.6 * H)] > 127).astype(np.uint8)
    n, lab, st, _ = cv2.connectedComponentsWithStats(m, connectivity=8)
    if n < 2:
        return None
    k = 1 + int(np.argmax(st[1:, cv2.CC_STAT_AREA]))
    if st[k, cv2.CC_STAT_AREA] < 0.002 * H * Wd:
        return None
    ya = int(st[k, cv2.CC_STAT_TOP])
    top = lab[ya : ya + max(4, int(0.08 * H))] == k
    cols = [np.where(r)[0] for r in top if r.any()]
    cx = float(np.median([(c[0] + c[-1]) / 2 for c in cols]))
    return int(max(0, cx - 0.3 * H)), int(min(Wd, cx + 0.3 * H)), int(min(H, ya + 0.36 * H))


def profile(frame: np.ndarray, matte: np.ndarray, s: float = 1.0, top: int = 0) -> dict | None:
    """The head's silhouette: y0 (first row), hw (half widths), c (centres), W (widest), yb (brim row), clipped.
    `top`: rows above it are treated as outside the frame (simulated clipping, for validation)."""
    win = head_window(matte)
    if win is None:
        return None
    x0, x1, y1 = win
    g = matte[:y1, x0:x1].astype(np.float32) / 255
    m = (g > 0.5).astype(np.uint8)
    if top:
        m[:top] = 0
        g = g.copy()
        g[:top] = 0
    n, lab, st, _ = cv2.connectedComponentsWithStats(m, connectivity=8)
    if n < 2:
        return None
    k = 1 + int(np.argmax(st[1:, cv2.CC_STAT_AREA]))
    m = lab == k
    rows = np.where(m.any(1))[0]
    if len(rows) < 30 * s:
        return None
    ya, yz = rows[0], rows[-1]
    mm = m[ya : yz + 1]
    xl = mm.argmax(1)
    xr = mm.shape[1] - 1 - mm[:, ::-1].argmax(1)
    gg = g[ya : yz + 1]
    r_ = np.arange(len(xl))

    def sub(xi, d):  # sub-pixel edge: the grey matte's crossing of 0.5
        a = gg[r_, np.clip(xi - d, 0, gg.shape[1] - 1)]
        b = gg[r_, xi]
        return xi - d * np.clip((b - 0.5) / np.maximum(b - a, 1e-3), 0, 1)

    xl, xr = sub(xl, 1), sub(xr, -1)
    luma = cv2.cvtColor(np.ascontiguousarray(frame[ya : yz + 1, x0:x1]), cv2.COLOR_BGR2GRAY)
    inset = 10 * s

    def inside_dark(xs, d):
        xi = np.clip((xs + d * inset).astype(int), 0, luma.shape[1] - 1)
        return luma[r_, xi] < DARK

    both = inside_dark(xl, 1) & inside_dark(xr, -1)
    kw = int(9 * s) | 1
    sm = np.convolve(both.astype(float), np.ones(kw) / kw, "same") > 0.5
    run = np.where(~sm)[0]
    lim = 20 * s
    yb_rel = (run[run > lim][0] if (run > lim).any() else len(sm)) - 1
    if yb_rel < lim:
        return None
    hw = (xr - xl)[: yb_rel + 1] / 2
    c = ((xr + xl) / 2)[: yb_rel + 1] + x0
    return dict(y0=int(ya), hw=hw.astype(np.float32), c=c.astype(np.float32), W=float(2 * hw.max()),
                yb=int(ya + yb_rel), clipped=bool(ya <= max(top, 0) + 1))


class Bank:
    """Normalised dome profiles from unclipped frames: hn(u) and cn(u) on a fixed grid of depth u = rows / W."""

    def __init__(self, profs: list[dict], idx: list[int], du: float = 0.004):
        self.u = np.arange(0, 0.9, du)
        if len(profs) > BANK_MAX:
            keep = np.linspace(0, len(profs) - 1, BANK_MAX).round().astype(int)
            profs, idx = [profs[i] for i in keep], [idx[i] for i in keep]
        H, C, ids = [], [], []
        for i, p in zip(idx, profs):
            W = p["W"]
            d = np.arange(len(p["hw"])) / W
            if d[-1] < DOME_U:
                continue
            H.append(np.interp(self.u, d, p["hw"] / W, right=np.nan))
            C.append(np.interp(self.u, d, (p["c"] - p["c"][0]) / W, right=np.nan))
            ids.append(i)
        self.H = np.nan_to_num(np.array(H, np.float32).reshape(-1, len(self.u)), nan=10.0)
        self.C = np.nan_to_num(np.array(C, np.float32).reshape(-1, len(self.u)), nan=0.0)
        self.idx = np.array(ids, int)

    def __len__(self) -> int:
        return len(self.idx)

    @staticmethod
    def _err(Ht, Ct, U, hn, cn):
        w = (U < DOME_U)[None].astype(np.float32)
        ws = np.maximum(w.sum(-1), 1)
        eh = np.sum(w * (Ht - hn[None, None]) ** 2, -1) / ws
        dc = cn[None, None] - Ct
        dcm = np.sum(w * dc, -1, keepdims=True) / ws[..., None]
        ec = np.sum(w * (dc - dcm) ** 2, -1) / ws
        return eh + 0.5 * ec + 2.0 * (Ht[:, :, 0] - hn[0]) ** 2

    def complete(self, p: dict, s: float = 1.0, exclude: int | None = None, k: int = 3) -> dict | None:
        """The hidden top y (<= the first visible row) and the best k templates, averaged: coarse search (every 4th
        row, 3 px steps), then 1 px on all rows for the best 8."""
        W = p["W"]
        ys = p["y0"] + np.arange(len(p["hw"]), dtype=np.float64)
        n = int(min(len(ys), DOME_U * W + 2))
        ys = ys[:n]
        hn = (p["hw"][:n] / W).astype(np.float32)
        cn = (p["c"][:n] / W).astype(np.float32)
        use = np.ones(len(self.idx), bool)
        if exclude is not None:
            use &= np.abs(self.idx - exclude) > 15
        if not use.any():
            return None
        Hs, Cs, ids = self.H[use], self.C[use], self.idx[use]
        du = self.u[1] - self.u[0]

        def ev(T, cand, rows):
            U = (ys[rows][None, :] - cand[:, None]) / W
            ui = np.clip(np.round(U / du).astype(int), 0, len(self.u) - 1)
            return self._err(Hs[T][:, ui], Cs[T][:, ui], U, hn[rows], cn[rows])

        lo = p["y0"] - 0.45 * W
        cand = np.arange(lo, p["y0"] + 1, 3.0 * s)
        e = ev(np.arange(len(ids)), cand, np.r_[0, np.arange(1, n, 4)])
        ti, ci = np.unravel_index(np.argsort(e, axis=None)[:8], e.shape)
        best = []
        rows = np.arange(n)
        for t, c in zip(ti, ci):
            cf = np.arange(max(cand[c] - 3 * s, lo), min(cand[c] + 3 * s, p["y0"]) + 0.01, max(1.0, s / 2))
            ef = ev(np.array([t]), cf, rows)[0]
            j = int(np.argmin(ef))
            best.append((float(ef[j]), int(t), float(cf[j])))
        best.sort()
        best = best[:k]
        es = np.array([b[0] for b in best])
        wts = 1 / (es + 1e-5)
        wts /= wts.sum()
        return dict(ytop=float(sum(w * b[2] for w, b in zip(wts, best))), W=W,
                    hn=sum(w * Hs[b[1]] for w, b in zip(wts, best)), cn=sum(w * Cs[b[1]] for w, b in zip(wts, best)),
                    err=float(es[0]), tmpl=[int(ids[b[1]]) for b in best])


def analyze(profiles: list[dict | None], s: float = 1.0) -> tuple[list[dict | None], Bank]:
    """Per frame: the fit (ytop, W, hn, cn, clipped; err and tmpl when completed), or None. `profiles` are in frame
    order and `s` is their scale; frame numbers in the result index that list."""
    un = [i for i, p in enumerate(profiles) if p and not p["clipped"]]
    bank = Bank([profiles[i] for i in un[::2]], un[::2])
    u = bank.u
    R: list[dict | None] = []
    for p in profiles:
        if p is None:
            R.append(None)
        elif not p["clipped"]:
            W = p["W"]
            d = np.arange(len(p["hw"])) / W
            R.append(dict(ytop=float(p["y0"]), W=W, hn=np.interp(u, d, p["hw"] / W),
                          cn=np.interp(u, d, (p["c"] - p["c"][0]) / W), clipped=False))
        elif len(bank) == 0:
            R.append(None)
        else:
            r = bank.complete(p, s)
            if r is not None:
                r["cn"] = r["cn"] - r["cn"][0]
                r["clipped"] = True
            R.append(r)
    return R, bank


def smooth(R: list[dict | None], sigma: float = 1.5, half: int = 4, w_unclipped: float = 3.0) -> list[dict | None]:
    """Centred Gaussian over +-half frames: ytop, W and the normalised profile. Unclipped frames (exact) weigh more;
    a frame with no fit is skipped."""
    out: list[dict | None] = []
    n = len(R)
    for i in range(n):
        if R[i] is None:
            out.append(None)
            continue
        acc = None
        ws = 0.0
        for j in range(max(0, i - half), min(n, i + half + 1)):
            r = R[j]
            if r is None:
                continue
            w = float(np.exp(-0.5 * ((j - i) / sigma) ** 2)) * (w_unclipped if not r["clipped"] else 1.0)
            v = [r["ytop"], r["W"], r["hn"], r["cn"]]
            acc = [w * x for x in v] if acc is None else [a + w * x for a, x in zip(acc, v)]
            ws += w
        ytop, W, hn, cn = [a / ws for a in acc]
        out.append(dict(R[i], ytop=float(ytop), W=float(W), hn=hn, cn=cn, ytop_raw=float(R[i]["ytop"])))
    return out


def motion(profiles: list[dict | None], RS: list[dict | None], s: float = 1.0) -> np.ndarray:
    """Head motion per frame (px/frame, x and y): the cap's centre 40 rows below its first visible row, and the
    smoothed top. Central differences, lightly smoothed. Zero where nothing was found."""
    n = len(profiles)
    if n == 0:
        return np.zeros((0, 2))
    r40 = int(40 * s)
    x = np.array([p["c"][min(r40, len(p["c"]) - 1)] if p else np.nan for p in profiles], float)
    y = np.array([r["ytop"] if r else np.nan for r in RS], float)
    for a in (x, y):
        ok = ~np.isnan(a)
        if not ok.any():
            a[:] = 0
        else:
            a[~ok] = np.interp(np.where(~ok)[0], np.where(ok)[0], a[ok])
    if n < 2:
        return np.zeros((n, 2))
    vx = cv2.GaussianBlur(np.gradient(x)[None], (0, 0), 1.0, borderType=cv2.BORDER_REPLICATE)[0]
    vy = cv2.GaussianBlur(np.gradient(y)[None], (0, 0), 1.0, borderType=cv2.BORDER_REPLICATE)[0]
    return np.stack([vx, vy], 1)


_NOISE: dict[float, np.ndarray] = {}


def noise_tile(s: float) -> np.ndarray:
    """A unit-std grain tile, grains ~0.7 px of a 1080 frame across."""
    k = round(s, 2)
    if k not in _NOISE:
        n = cv2.GaussianBlur(np.random.default_rng(123).normal(0, 1, (2048, 2048)).astype(np.float32), (0, 0), 0.7 * k)
        _NOISE[k] = n / n.std()
    return _NOISE[k]


def line_kernel(vx: float, vy: float, L: float) -> np.ndarray:
    """A normalised line kernel L px long along (vx, vy)."""
    n = max(int(np.ceil(L)) | 1, 1)
    k = np.zeros((n + 2, n + 2), np.float32)
    c = (n + 1) / 2
    nv = np.hypot(vx, vy) + 1e-6
    dx, dy = vx / nv * L / 2, vy / nv * L / 2
    cv2.line(k, (int(round((c - dx) * 16)), int(round((c - dy) * 16))), (int(round((c + dx) * 16)), int(round((c + dy) * 16))),
             1.0, 1, cv2.LINE_AA, 4)
    return k / max(float(k.sum()), 1e-6)


def scale_fit(r: dict | None, k: float) -> dict | None:
    """A fit made at one scale, in px of a frame k times larger (hn and cn are relative to W: unchanged)."""
    if r is None:
        return None
    out = dict(r, ytop=r["ytop"] * k, W=r["W"] * k)
    if "ytop_raw" in r:
        out["ytop_raw"] = r["ytop_raw"] * k
    return out


def seam_skin(frame: np.ndarray, matte: np.ndarray, prof: dict, s: float = 1.0, band: float = 28) -> bool:
    """Whether a clipped frame's seam (its top `band` rows, inside the head) shows skin in its middle, not cap: the
    head so close to the lens that the frame's top cuts below the crown, through the forehead under the brim. A cap
    coloured from that seam is a skin-coloured, streaked block. Skin: a middle bin (|v| < SEAM_MID of the half width)
    warmer (R - B) than the sides' mean by SKIN_WARM, or a middle as light as DARK. A dark cap is neutral or cool
    across; dark hair is warm across, so only the middle against the sides counts."""
    band_i = max(8, int(round(band * s)))
    vb, cb = prof["hw"][:band_i], prof["c"][:band_i]
    hw0 = max(float(prof["hw"][0]), 1.0)
    bh = len(vb)
    ba = int(max(0, (cb - vb).min() - 4 * s))
    bb = int(min(frame.shape[1], (cb + vb).max() + 5 * s))
    fb = frame[:bh, ba:bb].astype(np.float32)
    mb = matte[:bh, ba:bb].astype(np.float32) / 255
    X = np.arange(ba, bb, dtype=np.float32)[None] + 0.5
    inner = (vb[:, None] - np.abs(X - cb[:, None]) > 8 * s) & (mb > 0.98)
    v = ((X - cb[:, None]) / hw0)[inner]
    if len(v) < 50:
        return False
    px = fb[inner]
    nb = 12
    bins = np.clip(((v + 1) / 2 * nb).astype(int), 0, nb - 1)
    cnt = np.bincount(bins, None, nb)
    ok = cnt > 5
    cen = (np.arange(nb) + 0.5) / nb * 2 - 1
    luma = np.bincount(bins, px @ np.array([0.114, 0.587, 0.299], np.float32), nb) / np.maximum(cnt, 1)
    warm = np.bincount(bins, px[:, 2] - px[:, 0], nb) / np.maximum(cnt, 1)
    mid, side = ok & (np.abs(cen) < SEAM_MID), ok & (np.abs(cen) > 0.5)
    if not mid.any():
        return False
    if float(luma[mid].mean()) >= DARK:
        return True
    return bool(side.any() and warm[mid].max() - warm[side].mean() >= SKIN_WARM)


def band_only(skin: list[bool], grow: int = 6, gap: int = 15) -> list[bool]:
    """The frames left with the plain band: those whose seam is skin (seam_skin), grown by `grow` frames a side and
    with gaps shorter than `gap` closed, so the cap does not come and go from frame to frame through a close pass."""
    n = len(skin)
    out = np.zeros(n, bool)
    for i in np.where(skin)[0]:
        out[max(0, i - grow) : i + grow + 1] = True
    idx = np.where(out)[0]
    for a, b in zip(idx[:-1], idx[1:]):
        if 1 < b - a <= gap:
            out[a:b] = True
    return out.tolist()


def patch(frame: np.ndarray, matte: np.ndarray, prof: dict | None, r: dict | None, u: np.ndarray, P: int, s: float,
          rng: np.random.Generator, mv: tuple[float, float] | None = None, kblur: float = 0.5, soft0: float = 0.7,
          band: float = 28, soft: float = 1.1):
    """The made-up cap for rows -P..-1, and a synthetic continuation for rows 0..K-1 that feathers into the real cap.
    Returns (colour P+K x Wd x 3 float32, alpha P+K x Wd, feather K x Wd, info) — all zero when there is nothing to
    draw. info: the top row drawn (px, negative = above the frame) and the outline's (x, y) points.
    mv: head motion (px/frame): the made-up part is blurred along it, kblur x |mv| long, plus a soft0 Gaussian, both
    fading to sharp at the join. mv None and soft0 0: sharp."""
    H, Wd = matte.shape
    K = max(2, int(round(10 * s)))
    col = np.zeros((P + K, Wd, 3), np.float32)
    al = np.zeros((P + K, Wd), np.float32)
    fw = np.zeros((K, Wd), np.float32)
    info: dict = {}
    # A clipped frame is always drawn: its smoothed top can land inside the frame (unclipped neighbours pull it down
    # at the bottom of a dip), so it is first held within 6 px of the frame's own fit, then kept above the row the
    # template says the real cap's width at row 0 needs (below).
    if r is None or prof is None or not prof["clipped"] or len(prof["hw"]) < K + 4 * s:
        return col, al, fw, info
    W = r["W"]
    band_i = max(8, int(round(band * s)))
    if "ytop_raw" in r:  # the smoothed top stays near the raw fit: no overshoot at a turning point
        r = dict(r, ytop=float(np.clip(r["ytop"], r["ytop_raw"] - 6 * s, r["ytop_raw"] + 6 * s)))
    # the top must sit at least as high as the template says for the cap's real width at row 0
    hn_ = np.maximum.accumulate(np.nan_to_num(r["hn"]))
    d0 = float(np.interp(prof["hw"][0] / W, hn_, u)) if prof["hw"][0] / W < hn_[-1] else float(u[-1])
    ytop = max(min(r["ytop"], -d0 * W - 1), -P + 2)
    info["top"] = float(ytop)
    info["cut_by_canvas"] = bool(min(r["ytop"], -d0 * W - 1) < -P + 2)
    ys = np.arange(-P, K, dtype=np.float32) + 0.5
    d = (ys - ytop) / W
    hw = np.interp(d, u, r["hn"], left=0.0) * W
    cnr = np.interp(d, u, r["cn"]) * W
    c0t = np.interp((0 - ytop) / W, u, r["cn"]) * W
    hw0t = np.interp((0.5 - ytop) / W, u, r["hn"]) * W
    hw0, c0 = float(prof["hw"][0]), float(prof["c"][0])
    k_ = np.exp(np.minimum(ys, 0) / (0.10 * W))  # seam correction: 1 at the seam, decays upward
    hw = np.maximum(hw + (hw0 - hw0t) * k_, 0)
    cc = c0 + (cnr - c0t)
    hw[P:] = prof["hw"][:K]
    cc[P:] = prof["c"][:K]
    # the made-up outline smoothed along y (no bumps), the join kept exact, the dome's top rounded
    sm_hw = cv2.GaussianBlur(hw[None].astype(np.float64), (0, 0), 4.0 * s, borderType=cv2.BORDER_REPLICATE)[0]
    sm_cc = cv2.GaussianBlur(cc[None].astype(np.float64), (0, 0), 6.0 * s, borderType=cv2.BORDER_REPLICATE)[0]
    wj = np.clip(-ys / (12.0 * s), 0, 1)
    hw = np.where(ys < 0, hw * (1 - wj) + sm_hw * wj, hw)
    cc = np.where(ys < 0, cc * (1 - wj) + sm_cc * wj, cc)
    d1 = min(0.12, 0.6 * (0 - ytop) / W)
    topz = (d >= 0) & (d < d1) & (ys < 0)
    if d1 > 0:
        h1 = np.interp(d1, d, hw)
        hw[topz] = h1 * np.sqrt(d[topz] / d1)
    hw[d < 0] = 0
    rows = np.where(hw > 0)[0]
    if len(rows) == 0 or rows[0] >= P:
        return col, al, fw, info
    ra = rows[0]
    m12 = int(12 * s)
    xa = int(max(0, np.floor((cc[rows] - hw[rows]).min()) - m12))
    xb = int(min(Wd, np.ceil((cc[rows] + hw[rows]).max()) + m12 + 1))
    xs = np.arange(xa, xb, dtype=np.float32)[None] + 0.5
    ys = ys.astype(np.float32)
    hw = hw.astype(np.float32)
    cc = cc.astype(np.float32)
    info["outline"] = [(float(cc[i] - hw[i]), float(ys[i])) for i in rows[:: max(1, int(2 * s))]] + \
                      [(float(cc[i] + hw[i]), float(ys[i])) for i in rows[:: max(1, int(2 * s))][::-1]]
    e = hw[ra:, None] - np.abs(xs - cc[ra:, None])  # px inside the edge
    a = np.clip(e + 0.5, 0, 1)
    v = (xs - cc[ra:, None]) / max(hw0, 1)
    # --- colour from the visible band (rows 0..band) ---
    vb, cb = prof["hw"][:band_i], prof["c"][:band_i]
    bh = len(vb)
    ba = int(max(0, (cb - vb).min() - 4 * s))
    bb = int(min(Wd, (cb + vb).max() + 5 * s))
    fb = frame[:bh, ba:bb].astype(np.float32)
    mb = matte[:bh, ba:bb].astype(np.float32) / 255
    X = np.arange(ba, bb, dtype=np.float32)[None] + 0.5
    eb = vb[:, None] - np.abs(X - cb[:, None])
    vv = (X - cb[:, None]) / max(hw0, 1)
    inner = (eb > 8 * s) & (mb > 0.98)
    nb = 12
    bins = np.clip(((vv + 1) / 2 * nb).astype(int), 0, nb - 1)
    A = np.zeros((nb, 3), np.float32)
    for ch in range(3):
        A[:, ch] = np.bincount(bins[inner], fb[..., ch][inner], nb)
    cnt = np.bincount(bins[inner], None, nb).astype(np.float32)
    ok = cnt > 5
    cen = (np.arange(nb) + 0.5) / nb * 2 - 1
    if ok.sum() < 2:
        A[:] = np.median(fb[inner], 0) if inner.any() else 40
    else:
        A[ok] /= cnt[ok, None]
        for ch in range(3):
            A[:, ch] = np.interp(cen, cen[ok], A[ok, ch])
    g256 = np.linspace(-1.5, 1.5, 256)
    Alut = np.stack([np.interp(g256, cen, A[:, ch]) for ch in range(3)], -1).astype(np.float32)
    base = Alut[np.clip(((v + 1.5) / 3 * 255).astype(np.int32), 0, 255)]
    resid = fb - Alut[np.clip(((vv + 1.5) / 3 * 255).astype(np.int32), 0, 255)]
    rim = np.zeros((9, 3), np.float32)  # colour against distance inside the edge, 0..8 px (of a 1080 frame)
    ebs = eb / s
    for k2 in range(9):
        sel = (ebs >= k2) & (ebs < k2 + 1) & (mb > 0.9)
        if sel.sum() > 3:
            rim[k2] = np.median(resid[sel], 0)
    rim -= rim[8]
    rlut = np.stack([np.interp(np.linspace(0, 8, 65), np.arange(9), rim[:, ch]) for ch in range(3)], -1).astype(np.float32)
    rimv = rlut[(np.clip(e / s, 0, 8) * 8).astype(np.int32)]
    hp = fb - cv2.GaussianBlur(fb, (0, 0), 2.0 * s)
    gs = float(np.std(hp[inner])) if inner.sum() > 50 else 2.0
    tile = noise_tile(s)
    eh_, ew_ = e.shape
    if eh_ >= tile.shape[0] - 1 or ew_ >= tile.shape[1] - 1:
        tile = np.tile(tile, (eh_ // tile.shape[0] + 2, ew_ // tile.shape[1] + 2))
    oy = int(rng.integers(0, tile.shape[0] - eh_ - 1))
    ox = int(rng.integers(0, tile.shape[1] - ew_ - 1))
    noise = tile[oy : oy + eh_, ox : ox + ew_] * gs
    lum = fb.mean(-1)  # the visible band's vertical gradient (+ = lighter upward), continued upward, clamped
    if inner.sum() > 100:
        yy = np.broadcast_to(np.arange(bh, dtype=np.float32)[:, None], lum.shape)[inner]
        slope = float(-np.polyfit(yy, lum[inner], 1)[0])
    else:
        slope = 0.0
    slope = float(np.clip(slope, -0.1 / s, 0.25 / s))
    up = np.clip(slope * (K - ys[ra:]), -4.0, 10.0)[:, None, None]
    pc = base + rimv + up
    # per-column match to the real cap just under the feather (low-pass), fading out upward
    r4 = max(2, int(4 * s))
    rK = cv2.GaussianBlur(frame[K : K + r4, xa:xb].astype(np.float32).mean(0)[None], (0, 0), 3 * s)[0]
    mK = matte[K + 1, xa:xb].astype(np.float32) / 255 > 0.95
    diff = (rK - pc[-1]) * (mK & (e[-1] > 6 * s))[:, None]
    diff = cv2.GaussianBlur(diff[None], (0, 0), 2 * s)[0]
    pc = pc + diff[None] * np.exp((ys[ra:] - K) / (14.0 * s))[:, None, None]
    pc = pc + noise[..., None]
    a = cv2.GaussianBlur(a, (0, 0), soft * s)
    # feather weights for the real rows 0..K-1: the cap's interior only (its edges stay real), smoothstep 1 -> 0
    t = np.clip((ys[P:] + 0.5) / K, 0, 1)
    t = 1 - t * t * (3 - 2 * t)
    fwr = (t[:, None] * np.clip((e[P - ra :] - 3 * s) / (4 * s), 0, 1)).astype(np.float32)
    if mv is not None or soft0 > 0:  # motion blur and softening of the made-up part, premultiplied, sharp at the join
        pm = np.concatenate([pc * a[..., None], a[..., None]], -1)
        bl = pm
        if mv is not None:
            L = kblur * float(np.hypot(*mv))
            if L > 1.0:
                bl = cv2.filter2D(bl, -1, line_kernel(mv[0], mv[1], L), borderType=cv2.BORDER_CONSTANT)
        if soft0 > 0:
            bl = cv2.GaussianBlur(bl, (0, 0), soft0 * s)
        wb = np.clip(-ys[ra:] / (10.0 * s), 0, 1)[:, None, None]
        pm = pm * (1 - wb) + bl * wb
        a = pm[..., 3]
        pc = pm[..., :3] / np.maximum(a[..., None], 1e-4)
    np.clip(pc, 0, 255, out=pc)
    col[ra:, xa:xb] = pc
    al[ra:, xa:xb] = a
    fw[:, xa:xb] = fwr
    return col, al, fw, info


def fill_band(frame: np.ndarray, matte: np.ndarray | None, N: int, s: float = 1.0) -> np.ndarray:
    """N rows to go above the frame: its top rows with the person taken out (the matte, dilated), mirrored for the
    first few rows and then stretched upward, more blurred the further from the frame, and fading towards the
    row's broad colour (blurred by a twelfth of the width), so a pole, leaves or a window frame at the edge go soft
    within a few dozen rows instead of rising as a streak. Only has to read as background: the layouts this is for
    show the person cut out."""
    Wd = frame.shape[1]
    R = max(4, int(12 * s))
    strip = frame[:R].astype(np.float32)
    if matte is not None:
        person = cv2.dilate((matte[:R] > 40).astype(np.uint8), np.ones((3, int(30 * s) | 1), np.uint8)) > 0
        w = (~person).astype(np.float32)
    else:
        w = np.ones(strip.shape[:2], np.float32)
    ws = w.sum(0)
    colm = (strip * w[..., None]).sum(0) / np.maximum(ws, 1e-6)[:, None]
    ok = ws >= 1
    if not ok.any():
        colm[:] = strip.reshape(-1, 3).mean(0)
    elif not ok.all():
        xs = np.arange(Wd)
        for ch in range(3):
            colm[~ok, ch] = np.interp(xs[~ok], xs[ok], colm[ok, ch])
    # blur levels of the row, by distance from the frame (sigma grows 2 px -> 1 px per row above)
    sig = [2.0 * s]
    while sig[-1] < 2 * s + BAND_SPREAD * N:
        sig.append(sig[-1] * 1.6)
    lv = np.stack([cv2.GaussianBlur(colm[None], (0, 0), sx, borderType=cv2.BORDER_REFLECT)[0] for sx in sig])
    dist = np.arange(N, 0, -1, dtype=np.float32)  # row 0 of the band is N rows above the frame
    want = 2 * s + BAND_SPREAD * dist
    li = np.clip(np.interp(want, sig, np.arange(len(sig))), 0, len(sig) - 1)
    i0 = np.floor(li).astype(int)
    i1 = np.minimum(i0 + 1, len(sig) - 1)
    t = (li - i0)[:, None, None]
    out = lv[i0] * (1 - t) + lv[i1] * t
    # further up, towards the broad colour: up to BAND_FAR of it at the band's top
    far = cv2.GaussianBlur(colm[None], (0, 0), Wd / 12, borderType=cv2.BORDER_REFLECT)[0]
    wf = (BAND_FAR * np.clip((dist - 0.1 * N) / (0.9 * N), 0, 1))[:, None, None]
    out = out * (1 - wf) + far[None] * wf
    # the first R rows above the frame: its own top rows mirrored (person filled with the row colour), faded out
    bg = strip * w[..., None] + colm[None] * (1 - w[..., None])
    m = min(R, N)
    mir = bg[:m][::-1]  # band row N-1 (just above the frame) = frame row 0
    f = np.linspace(0, 1, m, dtype=np.float32)[:, None, None] ** 1.5  # 1 next to the frame
    out[N - m :] = out[N - m :] * (1 - f) + mir * f
    return np.clip(out, 0, 255).astype(np.uint8)


def compose(frame: np.ndarray, band: np.ndarray, col: np.ndarray, al: np.ndarray, fw: np.ndarray,
            out: np.ndarray | None = None) -> np.ndarray:
    """The taller frame: band on top, then the frame; the made-up cap over the band, and the feather into the real
    rows 0..K-1."""
    N = band.shape[0]
    H, Wd = frame.shape[:2]
    K = fw.shape[0]
    if out is None:
        out = np.empty((N + H, Wd, 3), np.uint8)
    out[N:] = frame
    if not al.any():
        out[:N] = band
        return out
    P = col.shape[0] - K  # == N
    a = al[:P, :, None]
    out[:N] = np.clip(band * (1 - a) + col[:P] * a, 0, 255).astype(np.uint8)
    f = fw[..., None]
    out[N : N + K] = np.clip(frame[:K] * (1 - f) + col[P:] * f, 0, 255).astype(np.uint8)
    return out
