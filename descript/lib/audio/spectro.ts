/**
 * spectro.ts — STFT spectrogram cells for the FST source lane.
 *
 * Sibling of buffer-math.ts (waveform peaks): same input (one mono f32 window off
 * the PCM cache), same tile grid, different reduction. Peaks reduce a window to
 * n [min,max] bins — amplitude only. This reduces it to n x bands **dB cells**,
 * so you can see what the waveform can't: where in the spectrum a click, a
 * dropout, or an edit seam actually sits.
 *
 * Node-import-free on purpose, exactly like buffer-math.ts, so the client bundle
 * can pull in the shared constants + the dB dequantiser without dragging in fs.
 *
 * ## Wire format
 *
 * One BYTE per (time, band) cell, not JSON and not a PNG. The reasoning:
 *
 *   - JSON is out. A tile is timeBins x bands values — ~128x a peak tile's
 *     payload. Numbers-as-text would dwarf the audio itself.
 *   - PNG costs a decode plus a ~2 MB RGBA bitmap resident per tile.
 *   - A flat Uint8Array is ~256 KB for a 2048x128 tile, which lands in the same
 *     ballpark as a peak tile's in-memory cost (2048 two-element JS arrays are
 *     nobody's idea of compact), so it slots into the existing weighted LRU
 *     alongside blend tiles instead of needing its own eviction story.
 *
 * The decisive win is that the COLOUR MAP STAYS ON THE CLIENT. Cells are dB, not
 * pixels, so the palette, dB floor and contrast are all repaintable from cache
 * with zero refetch — the thing a baked image can never give you.
 *
 * Byte 0 is the floor (`limit - drange`), byte 255 is `limit`. Cell (t,b) is at
 * `t * bands + b`, with b = 0 at the LOWEST frequency; the painter flips it,
 * since canvas y grows downward and spectrograms read low-at-the-bottom.
 */

/** Frequency axis floor. Below this is rumble and DC drift, not signal. */
export const SPECTRO_F_MIN = 40;
/** Default top of the dB range (byte 255). */
export const SPECTRO_LIMIT = -8;
/** Default dB span covered by the 0..255 byte range. */
export const SPECTRO_DRANGE = 70;
/**
 * Per-tile cell budget. Caps response size AND compute: the STFT cost is
 * timeBins x (W log W), so an uncapped request at a deep zoom bucket could ask
 * for a quarter-million FFTs. 2048x128 = 262144 is the shape this is sized for.
 */
export const SPECTRO_MAX_CELLS = 262144;
/**
 * Time bins per tile are capped well below the waveform's MAX_BINS. A spectrogram
 * column is inherently smeared over its analysis window, so bins finer than the
 * window buy nothing but compute — 1024 bins across a 2s tile is a 2ms hop,
 * already finer than any window worth using.
 */
export const SPECTRO_MAX_TIME_BINS = 1024;
/** Frequency bands per tile. One per device pixel of lane height is the intent. */
export const SPECTRO_MAX_BANDS = 256;

/** Byte -> dB, the inverse of the quantiser. The client needs this to label a cursor readout. */
export function cellToDb(v: number, limit = SPECTRO_LIMIT, drange = SPECTRO_DRANGE): number {
  return limit - drange + (v / 255) * drange;
}

/**
 * One-sided Parseval constant for a Hann window: mean(w^2) = 3/8, halved for the
 * one-sided spectrum. Turns summed bin power into signal RMS — see the use site.
 */
const PARSEVAL_HANN = 0.1875;

function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

// ── FFT ─────────────────────────────────────────────────────────────────────
// Iterative in-place radix-2 Cooley-Tukey. Written here rather than pulled from
// npm because it is 40 lines and lib/ carries almost no runtime deps.

const twiddleCache = new Map<number, { cos: Float64Array; sin: Float64Array }>();

function twiddles(n: number): { cos: Float64Array; sin: Float64Array } {
  let t = twiddleCache.get(n);
  if (t) return t;
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((-2 * Math.PI * i) / n);
    sin[i] = Math.sin((-2 * Math.PI * i) / n);
  }
  t = { cos, sin };
  twiddleCache.set(n, t);
  return t;
}

/** In-place complex FFT. `re`/`im` are length n, n a power of two. */
export function fft(re: Float64Array, im: Float64Array): void {
  const n = re.length;
  // bit-reversal permutation
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  const { cos, sin } = twiddles(n);
  for (let len = 2; len <= n; len <<= 1) {
    const step = n / len, half = len >> 1;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < half; k++) {
        const c = cos[k * step], s = sin[k * step];
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + half] * c - im[i + k + half] * s;
        const vi = re[i + k + half] * s + im[i + k + half] * c;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + half] = ur - vr; im[i + k + half] = ui - vi;
      }
    }
  }
}

const hannCache = new Map<number, Float64Array>();

export function hann(n: number): Float64Array {
  let w = hannCache.get(n);
  if (w) return w;
  w = new Float64Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
  hannCache.set(n, w);
  return w;
}

/**
 * Log-spaced band edges as FFT bin indices, [start,end) per band, end > start.
 *
 * Adjacent bands may READ THE SAME BIN, and that is the point. Near the bottom of
 * a log axis many bands fall inside one bin's width (at 16 kHz with W=512 the bins
 * are 31 Hz apart, so every band below ~600 Hz wants the same one). Forcing each
 * band onto a distinct bin instead — the obvious-looking fix — silently turns the
 * bottom of the axis linear and shifts every band above it, so a 1 kHz tone lands
 * in the wrong row. Repeating a bin is what a log-scaled image does; it just
 * stretches the low end vertically, which is exactly what's wanted.
 */
function bandBins(fftSize: number, sr: number, bands: number, fMin: number): Int32Array {
  const key = `${fftSize}|${sr}|${bands}|${fMin}`;
  const hit = bandCache.get(key);
  if (hit) return hit;
  const nyq = sr / 2;
  const binHz = sr / fftSize;
  const edges = new Int32Array(bands + 1);
  const lo = Math.log(fMin), hi = Math.log(nyq);
  const maxBin = fftSize / 2;
  for (let b = 0; b <= bands; b++) {
    const f = Math.exp(lo + ((hi - lo) * b) / bands);
    edges[b] = Math.min(maxBin, Math.max(1, Math.round(f / binHz)));
  }
  bandCache.set(key, edges);
  return edges;
}
const bandCache = new Map<string, Int32Array>();

export interface SpectroOpts {
  /** dB value mapped to byte 255. */
  limit?: number;
  /** dB span mapped across 0..255. */
  drange?: number;
  /** Lowest frequency on the axis. */
  fMin?: number;
  /** FFT size. Default adapts to the hop so the analysis window always covers it. */
  fftSize?: number;
}

/**
 * STFT of one mono window, reduced to `timeBins x bands` quantised dB cells.
 *
 * `pcm` is expected to be exactly the tile's window; time bin t is centred at
 * `(t + 0.5) * pcm.length / timeBins`. Windows that run off either end are
 * zero-padded rather than dropped, so tile edges stay aligned to the grid — a
 * shifted edge would show up as a seam between adjacent tiles.
 */
export function spectroFromArray(
  pcm: Float32Array, sr: number, timeBins: number, bands: number, opts: SpectroOpts = {},
): Uint8Array {
  const limit = opts.limit ?? SPECTRO_LIMIT;
  const drange = opts.drange ?? SPECTRO_DRANGE;
  const fMin = opts.fMin ?? SPECTRO_F_MIN;
  const nt = Math.max(1, Math.min(timeBins, SPECTRO_MAX_TIME_BINS));
  const nb = Math.max(1, Math.min(bands, SPECTRO_MAX_BANDS));
  const out = new Uint8Array(nt * nb);
  if (pcm.length === 0) return out;

  const hop = pcm.length / nt;
  // The window must span at least its own hop (else the tile has gaps between columns),
  // but sizing it PURELY off the hop was the bug that made this look coarse next to a
  // real spectrogram. At a tight zoom the hop is ~2 ms, which gave W=256 — 62.5 Hz bins
  // at the 16 kHz cache rate. On a log axis from 40 Hz that is brutal: everything under
  // ~600 Hz lands in the first ten bins, so the bottom HALF of the lane was ten distinct
  // values stretched over hundreds of pixels, which is precisely the wide horizontal
  // plateaus it drew. Time resolution was never the scarce thing here; frequency was.
  //
  // So the floor is the frequency resolution we actually want (1024 @ 16 kHz = 15.6 Hz
  // bins, a 64 ms window) and the hop only pushes it UP, for zoomed-out tiles whose
  // columns are wider than that. Successive columns now overlap heavily — which is what
  // an STFT is supposed to do, and what the old formula's factor of 2 was avoiding.
  const W = opts.fftSize ?? Math.max(1024, Math.min(2048, nextPow2(Math.ceil(hop * 2))));
  const win = hann(W);
  const edges = bandBins(W, sr, nb, fMin);
  const re = new Float64Array(W), im = new Float64Array(W);
  const power = new Float64Array(W / 2 + 1);
  const floor = limit - drange;
  // 1e-20 keeps log10 finite on digital silence; -200 dB is far below any floor.
  const EPS = 1e-20;

  for (let t = 0; t < nt; t++) {
    const centre = (t + 0.5) * hop;
    const start = Math.round(centre - W / 2);
    for (let i = 0; i < W; i++) {
      const s = start + i;
      re[i] = s >= 0 && s < pcm.length ? pcm[s] * win[i] : 0;
      im[i] = 0;
    }
    fft(re, im);
    for (let k = 0; k <= W / 2; k++) power[k] = re[k] * re[k] + im[k] * im[k];
    const row = t * nb;
    for (let b = 0; b < nb; b++) {
      let sum = 0;
      const b0 = edges[b];
      // end > start always: bands narrower than one bin read that single bin.
      const b1 = Math.max(edges[b + 1], b0 + 1);
      for (let k = b0; k < b1; k++) sum += power[k];
      // Band ENERGY (sum, not mean) → RMS in dBFS, via Parseval with the Hann
      // window's power gain: for a one-sided spectrum of a Hann-windowed real
      // signal of RMS r, sum|X_k|^2 ≈ 0.1875 * W^2 * r^2. So a full-scale sine
      // reads -3 dBFS and a band holding all of a -20 dBFS signal reads -20.
      // Mean-per-bin instead of sum reads ~50 dB low — every cell floors to 0.
      const mag = Math.sqrt(sum / PARSEVAL_HANN / (W * W));
      const db = 20 * Math.log10(mag + EPS);
      const v = ((db - floor) / drange) * 255;
      out[row + b] = v <= 0 ? 0 : v >= 255 ? 255 : v | 0;
    }
  }
  return out;
}
