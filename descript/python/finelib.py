"""finelib.py — the fine-RMS / noise-floor / edge-margin formulas, shared.

tile.py (chunked, in-memory) and imprint_fill.py (streaming, full-track) both
measure edge freedom as "dB above the noise floor of the quietest window near a
boundary". The FORMULAS live here so the two can't drift: same hop, same floor
definition, same dB conversion. The framing loops stay with each caller — tile
frames a chunk it already holds; imprint_fill streams a 2GB wav it can't.
"""
import numpy as np

HOP_MS = 5  # fine-RMS hop
EDGE_WIN = 0.02  # s — an edge's margin is the quietest window this wide
FLOOR_PCT = 20  # noise floor = this percentile of fine-RMS frames…
FLOOR_MULT = 1.5  # …times this headroom
FLOOR_MIN = 1e-4


def frame_rms(x, hop):
    """Fine-RMS frames of a mono float array at `hop` samples/frame."""
    n = len(x) // hop
    if n == 0:
        return np.zeros(0)
    return np.sqrt(np.maximum((x[: n * hop].reshape(n, hop) ** 2).mean(1), 1e-12))


def floor_of(fr):
    """Noise-floor estimate from fine-RMS frames."""
    return max(float(np.percentile(fr, FLOOR_PCT)) * FLOOR_MULT, FLOOR_MIN) if len(fr) else FLOOR_MIN


def db_above(m, floor):
    """dB of RMS value `m` above the floor, clamped ≥0 (~0 = dips to real silence)."""
    return max(0.0, 20.0 * float(np.log10(max(m, 1e-12) / floor)))
