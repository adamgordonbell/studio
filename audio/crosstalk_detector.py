"""Per-frame speaker detection for two mics in one room: who is talking, A, B, both or neither.

Imported by crosstalk_gate.py (which names the packages); not a command by itself.

Each mic hears its own speaker and, more quietly, the other one (the bleed). Level alone picks the
louder speaker; the hard part is telling a quiet real reply on the other mic from bleed. So the
bleed is subtracted: a multi-tap FIR predicts one mic from the other and what is left over (the
residual) is what that mic heard that the other did not. The quiet speaker counts as really
talking when two things hold:

  residual excess : the residual, in dB above the quiet mic's own noise floor. A real reply sits
                    around +27 dB, pure bleed around +12 dB.
  envelope corr.  : correlation of the two mics' envelopes. Bleed follows the loud mic (0.6-0.9),
                    an independent voice does not (0.1-0.3).

The bleed path does not change while the room and mics stay put, so one FIR is fitted per call,
on the stretches where the partner is quiet (A-dominant frames model the A-to-B bleed, B-dominant
the other way), and applied as a fixed filter. Fitting per window instead is far slower and, on
overlapped speech, lets the taps absorb the partner's voice into the bleed model.

The thresholds were set against clips of 20-30 s judged by ear (0.84 agreement), and the noise
floors are percentiles of the audio passed in, so call this on chunks of about that length.

  classify(a, b, sr) -> uint8 per 10 ms frame: NEITHER, A, B or BOTH
"""
import numpy as np
from scipy.signal import butter, hilbert, resample_poly, sosfiltfilt

NEITHER, A, B, BOTH = 0, 1, 2, 3           # the state codes, also the values in a saved state track

FRAME_MS = 10
WORK_SR = 16000
BAND = (150, 6000)
NOV_WIN_MS, NOV_HOP_MS = 500, 20           # residual / correlation window and hop
VAD_WIN_MS = 40                            # short window for energy (keeps the dynamic range)
FIR_PRE_MS, FIR_POST_MS = 4, 40            # FIR tap span (a 40 ms tail; 80 ms bought nothing)
VAD_MARGIN_DB = 6.0                        # above a mic's floor = some activity on that mic
GAP_DOM_DB = 6.0                           # |balanced level gap| beyond this = one speaker dominates
GAP_OFFSET_DB = 5.0                        # default balance point (A mic minus B mic, dB, at which
                                           # neither speaker is louder); the gate measures it per run
NOISE_PCT = 5                              # this percentile of a mic's energy = its noise floor
RESID_EXCESS_DB = 12.0                     # the quiet mic's residual must clear its noise floor by this
ENVCORR_MAX = 0.5                          # above this the quiet mic is only following the loud one
MIN_FIT_S = 0.4                            # seconds of partner-quiet audio needed to anchor the FIR
                                           # fit; with less, fit over the whole chunk
FIT_CAP = 50000                            # cap on fit samples: 70x overdetermined for 705 taps,
                                           # and more only grows the solve


def _band(x, sr):
    x = resample_poly(np.asarray(x, float), WORK_SR, sr).astype(np.float64) if sr != WORK_SR else np.asarray(x, float)
    return sosfiltfilt(butter(4, BAND, btype="band", fs=WORK_SR, output="sos"), x)


def _edb_track(x, win, hop, n_out):
    out = np.full(n_out, -120.0)
    for i in range(n_out):
        w = x[i * hop:i * hop + win]
        if len(w):
            out[i] = 10 * np.log10(np.mean(w ** 2) + 1e-12)
    return out


def _envcorr_track(a, b, win, hop, n_out, smooth_ms=10):
    k = max(1, int(smooth_ms / 1000 * WORK_SR))
    ea = np.convolve(np.abs(hilbert(a)), np.ones(k) / k, mode="same")
    eb = np.convolve(np.abs(hilbert(b)), np.ones(k) / k, mode="same")
    out = np.zeros(n_out)
    for i in range(n_out):
        s = i * hop
        u, v = ea[s:s + win], eb[s:s + win]
        if len(u) < win:
            break
        u = u - u.mean(); v = v - v.mean()
        nu, nv = np.linalg.norm(u), np.linalg.norm(v)
        out[i] = float(u @ v / (nu * nv)) if nu > 1e-9 and nv > 1e-9 else 0.0
    return out


def _resid_track(target, source, lags, win, hop, n_out, fit_mask):
    """Fit one FIR (source -> target) on the fit_mask samples, apply it everywhere, and return the
    residual energy (dB) per window."""
    n = len(source)
    idx = np.where(fit_mask)[0]
    if len(idx) < MIN_FIT_S * WORK_SR:
        idx = np.arange(n)
    if len(idx) > FIT_CAP:                                   # evenly subsample (deterministic)
        idx = idx[np.linspace(0, len(idx) - 1, FIT_CAP).astype(int)]
    cols = source[np.clip(idx[:, None] - lags[None, :], 0, n - 1)]   # (n_fit, n_lags)
    yc = target[idx]
    G = cols.T @ cols + 1e-6 * np.eye(cols.shape[1])
    coef = np.linalg.solve(G, cols.T @ yc)
    pred = np.zeros(n)
    for j, l in enumerate(lags):
        pred += coef[j] * np.roll(source, l)
    resid = target - pred
    out = np.full(n_out, -120.0)
    for i in range(n_out):
        w = resid[i * hop:i * hop + win]
        if len(w) < win:
            break
        out[i] = 10 * np.log10(np.mean(w ** 2) + 1e-12)
    return out


def _dom_mask(sel, win, hop, n):
    """Sample-level mask of the windows in `sel` (one speaker dominant, the partner quiet)."""
    m = np.zeros(n, bool)
    for i in np.where(sel)[0]:
        m[i * hop:i * hop + win] = True
    return m


def classify(a_mic, b_mic, sr, frame_ms=FRAME_MS, gap_offset_db=GAP_OFFSET_DB):
    """State code per frame_ms frame for one chunk of the two mics (same length, same rate)."""
    a = _band(a_mic, sr); b = _band(b_mic, sr)
    n = min(len(a), len(b)); a, b = a[:n], b[:n]
    win = int(NOV_WIN_MS / 1000 * WORK_SR); hop = int(NOV_HOP_MS / 1000 * WORK_SR)
    vwin = int(VAD_WIN_MS / 1000 * WORK_SR)
    n_nov = max(1, (n - win) // hop + 1)
    lags = np.arange(-int(FIR_PRE_MS / 1000 * WORK_SR), int(FIR_POST_MS / 1000 * WORK_SR) + 1)

    a_db = _edb_track(a, vwin, hop, n_nov)
    b_db = _edb_track(b, vwin, hop, n_nov)
    gap = (a_db - b_db) - gap_offset_db
    b_res = _resid_track(b, a, lags, win, hop, n_nov, _dom_mask(gap > GAP_DOM_DB, win, hop, n))    # B mic minus A's bleed
    a_res = _resid_track(a, b, lags, win, hop, n_nov, _dom_mask(gap < -GAP_DOM_DB, win, hop, n))   # A mic minus B's bleed
    ec = _envcorr_track(a, b, win, hop, n_nov)

    a_floor = np.percentile(a_db, 12); b_floor = np.percentile(b_db, 12)
    a_noise = np.percentile(a_db, NOISE_PCT); b_noise = np.percentile(b_db, NOISE_PCT)
    nov = np.zeros(n_nov, np.uint8)
    for i in range(n_nov):
        a_on = a_db[i] > a_floor + VAD_MARGIN_DB
        b_on = b_db[i] > b_floor + VAD_MARGIN_DB
        if not a_on and not b_on:
            continue
        # a real partner: residual well above its own noise floor and not just following the dominant mic
        b_partner = (b_res[i] - b_noise) > RESID_EXCESS_DB and ec[i] < ENVCORR_MAX
        a_partner = (a_res[i] - a_noise) > RESID_EXCESS_DB and ec[i] < ENVCORR_MAX
        if gap[i] > GAP_DOM_DB:                       # A dominates
            a_act, b_act = True, (b_on and b_partner)
        elif gap[i] < -GAP_DOM_DB:                    # B dominates
            b_act, a_act = True, (a_on and a_partner)
        else:                                         # comparable level: trust the energy on both
            a_act, b_act = a_on, b_on
        nov[i] = BOTH if a_act and b_act else A if a_act else B if b_act else NEITHER

    fhop = int(WORK_SR * frame_ms / 1000)
    centers = np.arange(n // fhop) * fhop + fhop // 2
    return nov[np.clip((centers - win // 2) // hop, 0, n_nov - 1)]
