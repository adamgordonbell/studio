/**
 * pcm-compare.ts — the Gate 2 PCM-equivalence comparator.
 *
 * Pure buffer math, browser-clean (zero node imports): the reality-audio spec bundles
 * this file into the page (esbuild) and runs the comparison next to the rendered
 * PCM, so only a small JSON verdict crosses the Playwright boundary.
 *
 * A = the oracle (/audio server render, decoded), B = the candidate (client schedule
 * rendered through PreviewPlayer on an OfflineAudioContext at the same sample rate).
 *
 * Tolerances are FROZEN once the red-tests pass: a
 * legitimate window that fails here means the schedule is wrong or the comparison
 * mis-encodes a server behavior — never that a tolerance needs widening.
 */

export interface CompareConfig {
  sr: number; // sample rate both PCMs share
  scheduleDuration: number; // the candidate schedule's computed duration (seconds)
  seamTimes: number[]; // schedule-time centers of cut joins (seconds), for the click detector
}

export interface CompareVerdict {
  duration: { lenA: number; lenB: number; diffMs: number; ok: boolean };
  alignment: { lagMs: number; peak: number; ok: boolean };
  envelope: {
    corr: number;
    maxDbDiff: number;
    silentMismatch: number; // count of bins silent on one side but voiced on the other
    binsCompared: number;
    ok: boolean;
  };
  seams: {
    t: number;
    maxDiffA: number;
    maxDiffB: number;
    ratio: number;
    dbBump: number;
    residualDb: number; // seam-halo residual (B−A) RMS relative to the oracle's RMS there
    ok: boolean;
  }[];
  seamsOk: boolean;
  ok: boolean;
}

// ── frozen tolerances ──
const DUR_TOL_MS = 1;
const ALIGN_TOL_MS = 1;
const ALIGN_SEARCH_MS = 30; // xcorr lag search range
const ENV_BIN_SEC = 0.01; // 10ms RMS bins
const ENV_CORR_MIN = 0.99;
const ENV_DB_TOL = 1;
const NOISE_FLOOR = 1e-3; // -60 dBFS bin RMS: below this a bin counts as silent
const SEAM_HALO_SEC = 0.02; // click search halo around a seam center
const SEAM_RATIO_MAX = 2; // candidate |diff| spike vs the ORACLE's own spike at the same seam
const SEAM_ABS_FLOOR = 0.02; // spikes under this absolute first-difference never count
const SEAM_DB_BUMP_MAX = 2; // seam-local candidate-over-oracle RMS excess (the doubling bump)
const SEAM_RESIDUAL_DB_MAX = -12; // seam-halo (B−A) RMS vs oracle RMS; correct renders sit < −40dB
const SEAM_RESIDUAL_ABS_FLOOR = 1e-3; // residual under the noise floor never counts (silent seams)

const db = (rms: number): number => 20 * Math.log10(Math.max(rms, 1e-9));

export function rmsBins(pcm: Float32Array, sr: number, binSec = ENV_BIN_SEC): Float64Array {
  const binLen = Math.max(1, Math.round(binSec * sr));
  const n = Math.max(1, Math.floor(pcm.length / binLen));
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    const a = i * binLen;
    const b = Math.min(pcm.length, a + binLen);
    for (let j = a; j < b; j++) s += pcm[j] * pcm[j];
    out[i] = Math.sqrt(s / Math.max(1, b - a));
  }
  return out;
}

/** Cross-correlation peak lag (samples) of B vs A over ±searchSamples. Positive lag = B late. */
function xcorrPeakLag(a: Float32Array, b: Float32Array, searchSamples: number): { lag: number; peak: number } {
  const n = Math.min(a.length, b.length);
  // Correlate on a decim-free window but skip the outer search margin so every lag
  // compares the same number of samples.
  const m = n - searchSamples;
  if (m <= 0) return { lag: 0, peak: 0 };
  let ea = 0;
  let eb = 0;
  for (let i = 0; i < n; i++) ea += a[i] * a[i];
  for (let i = 0; i < n; i++) eb += b[i] * b[i];
  // Degenerate input guard, not a tolerance: an (all-)silent side has no alignable
  // content — lag is meaningless and the envelope/silence checks own the comparison.
  if (ea < 1e-9 || eb < 1e-9) return { lag: 0, peak: 0 };
  const norm = Math.sqrt(ea * eb) || 1;
  let bestLag = 0;
  let best = -Infinity;
  for (let lag = -searchSamples; lag <= searchSamples; lag++) {
    let s = 0;
    for (let i = searchSamples; i < m; i++) s += a[i] * b[i + lag];
    if (s > best) {
      best = s;
      bestLag = lag;
    }
  }
  return { lag: bestLag, peak: best / norm };
}

function pearson(xs: number[], ys: number[]): number {
  const n = xs.length;
  if (n < 2) return 1;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += xs[i];
    my += ys[i];
  }
  mx /= n;
  my /= n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  const d = Math.sqrt(sxx * syy);
  return d === 0 ? 1 : sxy / d;
}

/**
 * The seam click detector, oracle-referenced: at a cut join the candidate must behave
 * like the server's own render of that join. Two defect signatures, both measured in a
 * ±20ms halo around the seam against the ORACLE at the same span:
 *  - a first-difference spike (hard butt joint / discontinuity): max|dB| > 2× max|dA|
 *  - a doubling bump (overlap without fades): seam-local RMS exceeds the oracle's by >2dB
 * A correct render tracks the oracle at the seam, so both ratios sit near 1.
 *
 * The decisive check is the RESIDUAL: rms(B−A) over the halo vs rms(A) there. A correct
 * render's residual is curve-interpolation noise (< −40dB); ANY seam defect — dropped
 * fade, doubled overlap, hard joint — leaves residual at signal order (≥ −6dB). The
 * spike/bump checks stay as coarse absolute backstops for gross artifacts.
 */
function seamClicks(
  a: Float32Array,
  b: Float32Array,
  sr: number,
  seamTimes: number[],
): { t: number; maxDiffA: number; maxDiffB: number; ratio: number; dbBump: number; residualDb: number; ok: boolean }[] {
  if (seamTimes.length === 0) return [];
  const halo = Math.round(SEAM_HALO_SEC * sr);
  const maxDiff = (x: Float32Array, c: number): number => {
    let m = 0;
    for (let i = Math.max(1, c - halo); i <= Math.min(x.length - 1, c + halo); i++) {
      const d = Math.abs(x[i] - x[i - 1]);
      if (d > m) m = d;
    }
    return m;
  };
  const haloRms = (x: Float32Array, c: number): number => {
    const lo = Math.max(0, c - halo);
    const hi = Math.min(x.length, c + halo);
    let s = 0;
    for (let i = lo; i < hi; i++) s += x[i] * x[i];
    return Math.sqrt(s / Math.max(1, hi - lo));
  };
  const residualRms = (c: number): number => {
    const lo = Math.max(0, c - halo);
    const hi = Math.min(Math.min(a.length, b.length), c + halo);
    let s = 0;
    for (let i = lo; i < hi; i++) {
      const r = b[i] - a[i];
      s += r * r;
    }
    return Math.sqrt(s / Math.max(1, hi - lo));
  };
  return seamTimes.map((t) => {
    const c = Math.round(t * sr);
    const maxDiffA = maxDiff(a, c);
    const maxDiffB = maxDiff(b, c);
    const ratio = maxDiffA > 0 ? maxDiffB / maxDiffA : maxDiffB > SEAM_ABS_FLOOR ? Infinity : 0;
    const dbBump = db(haloRms(b, c)) - db(haloRms(a, c));
    const res = residualRms(c);
    const residualDb = db(res) - db(haloRms(a, c));
    const spikeOk = maxDiffB <= SEAM_ABS_FLOOR || ratio <= SEAM_RATIO_MAX;
    const residualOk = res < SEAM_RESIDUAL_ABS_FLOOR || residualDb <= SEAM_RESIDUAL_DB_MAX;
    const ok = spikeOk && dbBump <= SEAM_DB_BUMP_MAX && residualOk;
    return { t, maxDiffA, maxDiffB, ratio, dbBump, residualDb, ok };
  });
}

export function comparePcm(a: Float32Array, b: Float32Array, cfg: CompareConfig): CompareVerdict {
  const { sr } = cfg;

  // 1. duration — the schedule's computed length vs the server render's actual length.
  const lenA = a.length;
  const lenB = b.length;
  const diffMs = Math.abs(cfg.scheduleDuration - lenA / sr) * 1000;
  const duration = { lenA, lenB, diffMs, ok: diffMs <= DUR_TOL_MS };

  // 2. alignment — xcorr peak within ±1ms of zero lag.
  const search = Math.round((ALIGN_SEARCH_MS / 1000) * sr);
  const { lag, peak } = xcorrPeakLag(a, b, search);
  const lagMs = (lag / sr) * 1000;
  const alignment = { lagMs, peak, ok: Math.abs(lagMs) <= ALIGN_TOL_MS };

  // 3. envelope — RMS per 10ms bin over the common length; corr + max dB diff over
  // voiced bins; silent bins must agree as silent.
  const n = Math.min(lenA, lenB);
  const binsA = rmsBins(a.subarray(0, n), sr);
  const binsB = rmsBins(b.subarray(0, n), sr);
  const nb = Math.min(binsA.length, binsB.length);
  const dbA: number[] = [];
  const dbB: number[] = [];
  let silentMismatch = 0;
  for (let i = 0; i < nb; i++) {
    const va = binsA[i];
    const vb = binsB[i];
    const sa = va < NOISE_FLOOR;
    const sb = vb < NOISE_FLOOR;
    if (sa && sb) continue; // both silent — agree
    // one silent, one voiced: only a mismatch when the voiced side is clearly above
    // the floor (3× hysteresis absorbs bins straddling the threshold at seam ramps).
    if (sa !== sb) {
      if (Math.max(va, vb) > NOISE_FLOOR * 3) silentMismatch++;
      continue;
    }
    dbA.push(db(va));
    dbB.push(db(vb));
  }
  let maxDbDiff = 0;
  for (let i = 0; i < dbA.length; i++) maxDbDiff = Math.max(maxDbDiff, Math.abs(dbA[i] - dbB[i]));
  const corr = pearson(dbA, dbB);
  const envelope = {
    corr,
    maxDbDiff,
    silentMismatch,
    binsCompared: dbA.length,
    ok: corr >= ENV_CORR_MIN && maxDbDiff <= ENV_DB_TOL && silentMismatch === 0,
  };

  // 4. seams — oracle-referenced click detector at each cut join.
  const seams = seamClicks(a, b, sr, cfg.seamTimes);
  const seamsOk = seams.every((s) => s.ok);

  return { duration, alignment, envelope, seams, seamsOk, ok: duration.ok && alignment.ok && envelope.ok && seamsOk };
}
