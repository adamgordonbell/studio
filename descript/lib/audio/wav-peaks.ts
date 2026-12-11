/**
 * wav-peaks.ts — min/max sample peaks over a time window, for waveform drawing.
 *
 * The folded-timeline viewer draws **peaks** (the raw-sample min/max per pixel
 * bin — transient shape), not RMS. This is the TS equivalent of fst.py's
 * `peaks()` / `_mix()`: decode just the requested window with ffmpeg (`-ss`
 * seeks without decoding the whole file, so memory stays bounded even for
 * multi-hour sources), sum the source mics into a mix, and reduce to n [min,max]
 * bins. RMS (lib/audio/audio-energy) stays separate, for cut *decisions*.
 *
 * Inside the audio concern boundary: takes file paths, never jwt/projectId.
 */

import { execFileSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { AUDIO_CACHE_DIR as CACHE_DIR, maybeTrimAudioCache, noteCacheUse } from "../audio-cache-dir.js";
import { MAX_BINS, MIX_SCALE, peaksFromArray, blendPeaksFromArrays, type PeakMode } from "./buffer-math.js";

// Re-export the pure buffer-math surface so server importers keep importing from
// wav-peaks.js (the I/O + math façade). The math itself now lives in buffer-math.ts
// (node-import-free) so the client bundle can pull it in — see that file's header.
export { peaksFromArray, blendPeaksFromArrays, concatWithXfade } from "./buffer-math.js";
export type { PeakBin, BlendBin, PeakMode } from "./buffer-math.js";
import type { PeakBin, BlendBin } from "./buffer-math.js";

export const PEAKS_SR = 44100;
const CACHE_SR = 16000; // peak-cache decode rate — plenty for waveform shape, 1/3 the size of 44.1k

/** Decode one mono f32 window [s0,s1) of a source file via ffmpeg. */
export function decodeWindow(audioPath: string, s0: number, s1: number, sr = PEAKS_SR): Float32Array {
  const dur = s1 - s0;
  if (dur <= 0) return new Float32Array(0);
  const buf = execFileSync(
    "ffmpeg",
    [
      "-v", "error",
      "-ss", String(Math.max(0, s0)),
      "-t", String(dur),
      "-i", audioPath,
      "-ac", "1",
      "-f", "f32le",
      "-ar", String(sr),
      "pipe:1",
    ],
    { maxBuffer: 1 << 30 },
  );
  // Buffer may not be 4-byte aligned for a Float32Array view; copy if so.
  const usable = buf.byteLength - (buf.byteLength % 4);
  if (buf.byteOffset % 4 === 0) {
    return new Float32Array(buf.buffer, buf.byteOffset, usable / 4);
  }
  const copy = Buffer.from(buf.subarray(0, usable));
  return new Float32Array(copy.buffer, copy.byteOffset, usable / 4);
}

/**
 * Peaks of the source mix over [s0,s1], as n [min,max] bins. Mixes all given
 * source files (sum, attenuated when >1) exactly as fst.py does, so the bounced
 * combined sequence is reproduced from the per-track mics.
 */
export function peaks(audioPaths: string[], s0: number, s1: number, n: number, sr = PEAKS_SR): PeakBin[] {
  const bins = Math.max(1, Math.min(Math.floor(n), MAX_BINS));
  const out: PeakBin[] = Array.from({ length: bins }, () => [0, 0] as PeakBin);
  if (s1 <= s0 || audioPaths.length === 0) return out;

  let mix: Float32Array | null = null;
  for (const p of audioPaths) {
    const x = decodeWindow(p, s0, s1, sr);
    if (!mix) {
      mix = Float32Array.from(x);
    } else {
      const m = Math.min(mix.length, x.length);
      for (let i = 0; i < m; i++) mix[i] += x[i];
    }
  }
  if (!mix || mix.length === 0) return out;
  if (audioPaths.length > 1) for (let i = 0; i < mix.length; i++) mix[i] *= MIX_SCALE;

  const len = mix.length;
  for (let i = 0; i < bins; i++) {
    const a = Math.floor((i / bins) * len);
    const b = Math.min(len, Math.floor(((i + 1) / bins) * len));
    if (b <= a) continue;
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

// ── pre-decoded PCM cache (fast path) ──
// Per-window ffmpeg is too slow for live drawing (spawn + seek-decode each call).
// Decode each source ONCE to a cached mono f32 file, then serve peaks by reading
// byte ranges from it — the moral equivalent of soundfile's seek+read in fst.py.

function cacheKey(p: string): string {
  const st = fs.statSync(p);
  return createHash("md5").update(`${p}:${st.size}:${st.mtimeMs}`).digest("hex").slice(0, 16);
}

const execFileAsync = promisify(execFile);

/**
 * Decode a source to a cached mono f32 PCM at CACHE_SR (once, keyed by file
 * identity). **Async on purpose** — a cold decode of a multi-hour source takes
 * tens of seconds, and a synchronous spawn would freeze the whole server event
 * loop (no peaks, no segments, no spinner) until it finished.
 */
export async function decodeToCachedPcm(audioPath: string): Promise<string> {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const out = path.join(CACHE_DIR, `peaks-${cacheKey(audioPath)}.${CACHE_SR}.f32`);
  if (fs.existsSync(out) && fs.statSync(out).size > 0) {
    noteCacheUse(out); // a hit is a use — the filesystem won't record it for us
    return out;
  }
  const tmp = `${out}.tmp-${process.pid}`;
  await execFileAsync(
    "ffmpeg",
    ["-v", "error", "-y", "-i", audioPath, "-ac", "1", "-f", "f32le", "-ar", String(CACHE_SR), tmp],
    { maxBuffer: 1 << 30 },
  );
  fs.renameSync(tmp, out);
  // A cold decode is the cache's biggest single writer (~230 MB per hour of source), so it's
  // also the right moment to collect. Throttled inside; `out` is protected from its own trim.
  maybeTrimAudioCache([out]);
  return out;
}

export const PEAKS_CACHE_SR = CACHE_SR;

/**
 * The cached-PCM path for a source IF it is already decoded, else null.
 * Lets a caller distinguish "ready to read" from "needs a cold decode" without
 * starting one — the /chain lanes use it to report decode progress instead of
 * blocking a request for the tens of seconds a multi-hour source takes.
 */
export function cachedPcmIfReady(audioPath: string): string | null {
  try {
    const out = path.join(CACHE_DIR, `peaks-${cacheKey(audioPath)}.${CACHE_SR}.f32`);
    if (!(fs.existsSync(out) && fs.statSync(out).size > 0)) return null;
    noteCacheUse(out);
    return out;
  } catch {
    return null; // source itself is missing — the caller reports it as a dead lane
  }
}

/** Mixed samples for [s0,s1] read by byte-range from the cached PCM file(s). */
export function readMixWindow(pcmPaths: string[], s0: number, s1: number, sr = CACHE_SR): Float32Array {
  const f0 = Math.max(0, Math.floor(s0 * sr));
  const count = Math.floor(s1 * sr) - f0;
  if (count <= 0 || pcmPaths.length === 0) return new Float32Array(0);
  const mix = new Float32Array(count);
  noteCacheUse(pcmPaths); // byte-range reads are the hot path; they must count as use
  let any = false;
  for (const p of pcmPaths) {
    const totalFrames = Math.floor(fs.statSync(p).size / 4);
    const a = Math.min(f0, totalFrames);
    const len = Math.min(f0 + count, totalFrames) - a;
    if (len <= 0) continue;
    any = true;
    const buf = Buffer.allocUnsafe(len * 4);
    const fd = fs.openSync(p, "r");
    try {
      fs.readSync(fd, buf, 0, len * 4, a * 4);
    } finally {
      fs.closeSync(fd);
    }
    const x = new Float32Array(buf.buffer, buf.byteOffset, len);
    const m = Math.min(count, x.length);
    for (let i = 0; i < m; i++) mix[i] += x[i];
  }
  if (!any) return new Float32Array(0);
  if (pcmPaths.length > 1) for (let i = 0; i < mix.length; i++) mix[i] *= MIX_SCALE;
  return mix;
}

/** Peaks from pre-decoded f32 PCM cache files — byte-range reads, no ffmpeg per call. */
export function peaksFromPcm(
  pcmPaths: string[], s0: number, s1: number, n: number, sr = CACHE_SR, mode: PeakMode = "peak",
): PeakBin[] {
  return peaksFromArray(readMixWindow(pcmPaths, s0, s1, sr), n, mode);
}

/**
 * Per-bin blended peaks: shape from the mix, colour weights from each track's
 * per-bin RMS — so one waveform line blends both mics (who's speaking). The TS
 * port of fst.py's `peaks_blend`. Delegates the bin math to blendPeaksFromArrays
 * (buffer-math.ts) after reading each track's window off the PCM cache.
 */
export function blendPeaksFromPcm(pcmPaths: string[], s0: number, s1: number, n: number, sr = CACHE_SR): BlendBin[] {
  if (s1 <= s0 || pcmPaths.length === 0) return [];
  const tracks = pcmPaths.map((p) => readMixWindow([p], s0, s1, sr)); // single-elem → no MIX_SCALE
  return blendPeaksFromArrays(tracks, n);
}

/** Encode mono f32 samples as a 16-bit PCM WAV (widely playable in browsers). */
export function encodeWav16(samples: Float32Array, sr: number): Buffer {
  const n = samples.length;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sr, 24);
  buf.writeUInt32LE(sr * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(n * 2, 40);
  let o = 44;
  for (let i = 0; i < n; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE((v * 32767) | 0, o);
    o += 2;
  }
  return buf;
}
