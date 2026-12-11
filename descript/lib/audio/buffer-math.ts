/**
 * buffer-math.ts — pure Float32Array buffer math for waveform peaks and cut joins.
 *
 * The browser-clean half of the audio concern: takes decoded sample buffers in,
 * returns plain arrays out. **Zero node imports** — this is what lets the client
 * bundle (esbuild `platform:"browser"`) pull these functions in without dragging
 * `node:child_process`/`node:fs` along (the whole reason it was split out of
 * wav-peaks.ts, whose top imports node builtins for its I/O half).
 *
 * wav-peaks.ts re-exports the public surface here, so server importers are
 * unchanged; its own I/O-bound functions (peaksFromPcm, blendPeaksFromPcm)
 * still call peaksFromArray/blendPeaksFromArrays via that re-export.
 */

export const MAX_BINS = 4000;
export const MIX_SCALE = 0.85; // matches fst.py's multi-source mix attenuation

export type PeakBin = [number, number]; // [min, max] of mixed samples in the bin
export type BlendBin = [number, number, number[]]; // [min, max, per-track energy fraction]
export type PeakMode = "peak" | "rms";

// RMS is computed over a small fixed sub-window (~4ms) and a display bin takes the
// loudest sub-window in it — a "small-bin" energy contour that stays lively when
// zoomed out instead of averaging a whole pixel's worth of samples into mush.
// 64 samples ≈ 4ms at the 16kHz peak-cache rate (readMixWindow's decode rate).
const RMS_SUB = 64;

function binRms(buf: Float32Array, a: number, b: number): number {
  if (b <= a) return 0;
  let peak = 0;
  for (let w = a; w < b; w += RMS_SUB) {
    const e = Math.min(b, w + RMS_SUB);
    let s = 0;
    for (let j = w; j < e; j++) s += buf[j] * buf[j];
    const r = Math.sqrt(s / (e - w));
    if (r > peak) peak = r;
  }
  return peak;
}

/**
 * Bins from an in-memory mono window (e.g. a sequence-aligned buffer).
 * mode "peak" → [min, max] envelope; mode "rms" → symmetric [-rms, +rms] contour.
 */
export function peaksFromArray(mix: Float32Array, n: number, mode: PeakMode = "peak"): PeakBin[] {
  const bins = Math.max(1, Math.min(Math.floor(n), MAX_BINS));
  const out: PeakBin[] = Array.from({ length: bins }, () => [0, 0] as PeakBin);
  const count = mix.length;
  if (count === 0) return out;
  for (let i = 0; i < bins; i++) {
    const a = Math.floor((i / bins) * count);
    const b = Math.min(count, Math.floor(((i + 1) / bins) * count));
    if (b <= a) continue;
    if (mode === "rms") {
      const r = binRms(mix, a, b);
      out[i] = [-r, r];
      continue;
    }
    let lo = mix[a];
    let hi = mix[a];
    for (let j = a + 1; j < b; j++) {
      const v = mix[j];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    out[i] = [lo, hi];
  }
  return out;
}

/**
 * Blend math shared by blendPeaksFromPcm and callers that read per-track windows
 * themselves (e.g. non-co-timed tracks, where each track's source window differs
 * but every window covers the SAME sequence-time span — so sample index i lines
 * up across tracks). Shape from the mix, colour weights from per-track RMS.
 */
export function blendPeaksFromArrays(tracks: Float32Array[], n: number, mode: PeakMode = "peak"): BlendBin[] {
  const bins = Math.max(1, Math.min(Math.floor(n), MAX_BINS));
  if (tracks.length === 0) return [];
  const m = tracks.reduce((acc, t) => Math.min(acc, t.length), Infinity);
  if (!isFinite(m) || m === 0) return [];
  const nt = tracks.length;
  const mix = new Float32Array(m);
  for (const t of tracks) for (let i = 0; i < m; i++) mix[i] += t[i];
  if (nt > 1) for (let i = 0; i < m; i++) mix[i] *= MIX_SCALE;
  const flat = [1, ...new Array(nt - 1).fill(0)];
  const out: BlendBin[] = [];
  for (let i = 0; i < bins; i++) {
    const a = Math.floor((i / bins) * m);
    const b = Math.min(m, Math.floor(((i + 1) / bins) * m));
    if (b <= a) {
      out.push([0, 0, flat]);
      continue;
    }
    let lo: number, hi: number;
    if (mode === "rms") {
      const r = binRms(mix, a, b);
      lo = -r;
      hi = r;
    } else {
      lo = mix[a];
      hi = mix[a];
      for (let j = a + 1; j < b; j++) {
        const v = mix[j];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    const es = tracks.map((t) => {
      let s = 0;
      for (let j = a; j < b; j++) s += t[j] * t[j];
      return Math.sqrt(s / (b - a));
    });
    const tot = es.reduce((x, y) => x + y, 0) || 1;
    out.push([lo, hi, es.map((e) => Math.round((e / tot) * 1000) / 1000)]);
  }
  return out;
}

/** Concatenate PCM chunks with a short equal-power crossfade at the joins (de-clicks cuts). */
export function concatWithXfade(chunks: Float32Array[], sr: number, xfadeSec = 0.005): Float32Array {
  const nf = Math.max(0, Math.floor(xfadeSec * sr));
  let out = new Float32Array(0);
  for (const c of chunks) {
    if (c.length === 0) continue;
    if (out.length >= nf && c.length >= nf && nf >= 2) {
      const merged = new Float32Array(out.length - nf + c.length);
      merged.set(out.subarray(0, out.length - nf), 0);
      for (let i = 0; i < nf; i++) {
        const f = i / (nf - 1);
        merged[out.length - nf + i] = out[out.length - nf + i] * Math.cos((f * Math.PI) / 2) + c[i] * Math.sin((f * Math.PI) / 2);
      }
      merged.set(c.subarray(nf), out.length);
      out = merged;
    } else {
      const merged = new Float32Array(out.length + c.length);
      merged.set(out, 0);
      merged.set(c, out.length);
      out = merged;
    }
  }
  let m = 0;
  for (let i = 0; i < out.length; i++) {
    const a = Math.abs(out[i]);
    if (a > m) m = a;
  }
  if (m > 1) for (let i = 0; i < out.length; i++) out[i] /= m;
  return out;
}
