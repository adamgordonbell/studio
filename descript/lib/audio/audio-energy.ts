/**
 * audio-energy.ts — Shared audio energy analysis infrastructure.
 *
 * Provides high-res RMS energy computation, caching, and adaptive
 * silence thresholds. Used by trim-silence and speed-silence.
 */

import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { AUDIO_CACHE_DIR, noteCacheUse } from "../audio-cache-dir.js";
import { resolveAll, outEnd, type Seg } from "../coordinate-clock.js";
import { kthSmallest, positives } from "./order-stat.js";
import type { Tau, ResolvedProject, ResolvedComposition, Composition, AudioEnergies } from "../types.js";
import { requireComposition } from "../pick-comp.js";

/** Downloads audio for an asset and returns the local file path. */
export type AudioFetcher = (assetGuid: string) => Promise<string>;

// --- Constants ---

export const HIGH_RES_HZ = 100;          // 10ms windows
const SILENCE_THRESHOLD_FLOAT = 0.01;
export const DESCRIPT_ENERGY_HZ = 10;    // Descript's stored energy rate (100ms windows)
const ENERGY_MAX = 65535;                // Descript's Uint16 energy scale (bundle export `my`)

// --- Types ---

export type EnergyMap = Map<string, { rms: Float64Array; hz: number }>;

// --- Energy map ---

/**
 * Build energy map from actual audio files via ffmpeg (100hz RMS).
 *
 * For direct refs (with assetGuid): downloads audio and computes RMS.
 * For composite refs (with trackSceneIds): resolves through to the
 * underlying sequence scene mediaRefs, computes RMS for each track,
 * and combines them (max across tracks — silence = all tracks quiet).
 */
export async function buildHighResEnergyMap(
  project: ResolvedProject,
  taus: Tau[],
  fetchAudio: AudioFetcher,
): Promise<EnergyMap> {
  const map: EnergyMap = new Map();

  // Only process mediaRefIds used in the target composition's taus
  const usedRefIds = new Set<string>();
  for (const tau of taus) {
    if (tau.audioSegment?.mediaRefId) usedRefIds.add(tau.audioSegment.mediaRefId);
  }

  for (const refId of usedRefIds) {
    const ref = project.mediaRefById.get(refId);
    if (!ref) continue;

    if (ref.assetGuid) {
      // Direct ref — download and compute
      const rms = await fetchOrCacheRMS(ref.assetGuid, fetchAudio);
      map.set(ref.id, { rms, hz: HIGH_RES_HZ });
      continue;
    }

    // Composite ref — use resolved tracks to find underlying assets
    const matchingSeq = project.sequences.find(s => s.mediaRef.id === ref.id);
    if (matchingSeq) {
      console.log(`  ${ref.id.substring(0, 8)}: composite ref, resolving ${matchingSeq.tracks.length} tracks...`);

      // Each track's raw RMS indexes its SOURCE clock; the map entry is keyed by
      // the SEQUENCE ref, and consumers (renderAudio's `as.offset` indexing)
      // read it on the SEQUENCE clock. Lay every track onto the sequence clock
      // through its scene (audio taus, gain > 0, speed-aware) before combining —
      // a redacted span (gain-0 spacer) is genuinely silent in the sequence, and
      // a shifted clip lands where it actually plays, not at its raw offset.
      // (The old raw-index max-combine assumed identity scenes; see
      // lib/audio/track-clock.ts.)
      const laid: { rms: Float64Array; segs: Seg[] }[] = [];
      let seqLen = 0;
      for (const track of matchingSeq.tracks) {
        if (!track.mediaRef.assetGuid) {
          console.log(`    track ${track.scene.id.substring(0, 8)}: no assetGuid, skipping`);
          continue;
        }
        const rms = await fetchOrCacheRMS(track.mediaRef.assetGuid, fetchAudio);
        const { segs, end } = sceneSegsForTrack(track, rms.length);
        laid.push({ rms, segs });
        if (end > seqLen) seqLen = end;
        console.log(`    track ${track.scene.id.substring(0, 8)}: ${rms.length} samples from ref ${track.mediaRef.id.substring(0, 8)} (${segs.length} scene segs)`);
      }

      if (laid.length === 0) {
        throw new Error(
          `mediaRef ${ref.id.substring(0, 8)}: composite ref resolved to 0 downloadable tracks. ` +
          `Cannot compute energy.`
        );
      }

      const combined = combineOnSequenceClock(laid, seqLen);

      map.set(ref.id, { rms: combined, hz: HIGH_RES_HZ });
      console.log(`    combined: ${laid.length} tracks → ${combined.length} samples (sequence clock)`);
    } else {
      throw new Error(
        `mediaRef ${ref.id.substring(0, 8)} has no assetGuid and is not the sequence ref — ` +
        `cannot resolve to downloadable audio.`
      );
    }
  }

  return map;
}

/**
 * Fetch RMS for an asset, using cache if available.
 */
async function fetchOrCacheRMS(
  assetGuid: string,
  fetchAudio: AudioFetcher,
): Promise<Float64Array> {
  const rmsPath = path.join(AUDIO_CACHE_DIR, `${assetGuid}.rms`);

  if (fs.existsSync(rmsPath)) {
    noteCacheUse(rmsPath);
    return readRmsFile(rmsPath);
  }

  const audioPath = await fetchAudio(assetGuid);
  const rms = computeRMS(audioPath);

  // Cache
  fs.mkdirSync(AUDIO_CACHE_DIR, { recursive: true });
  const hzBuf = new Float64Array([HIGH_RES_HZ]);
  const outBuf = Buffer.concat([
    Buffer.from(hzBuf.buffer),
    Buffer.from(rms.buffer),
  ]);
  fs.writeFileSync(rmsPath, outBuf);

  return rms;
}

// --- RMS computation ---

/**
 * Decode audio to raw PCM via ffmpeg and compute RMS per 10ms window (100hz).
 * Writes to a temp file to avoid ENOBUFS on large audio files.
 */
function computeRMS(audioPath: string): Float64Array {
  fs.mkdirSync(AUDIO_CACHE_DIR, { recursive: true });
  const tmpPcm = path.join(AUDIO_CACHE_DIR, `tmp-${process.pid}.pcm`);
  execSync(
    `ffmpeg -y -i ${JSON.stringify(audioPath)} -ac 1 -f f32le -ar 44100 ${JSON.stringify(tmpPcm)} 2>/dev/null`,
  );
  // Read the decoded samples a window-aligned block at a time: the whole file in one buffer
  // hits Node's 2 GB limit at about 3.3 hours of audio.
  const sampleRate = 44100;
  const windowSize = Math.floor(sampleRate / HIGH_RES_HZ); // 441 samples per 10ms window
  const totalSamples = Math.floor(fs.statSync(tmpPcm).size / 4);
  const rms = new Float64Array(Math.ceil(totalSamples / windowSize));
  const block = Buffer.alloc(windowSize * 4 * 4096);
  const fd = fs.openSync(tmpPcm, "r");
  try {
    let w = 0;
    for (let done = 0; done < totalSamples; ) {
      const want = Math.min(block.length, (totalSamples - done) * 4);
      let got = 0;
      while (got < want) {
        const n = fs.readSync(fd, block, got, want - got, done * 4 + got);
        if (n <= 0) break;
        got += n;
      }
      const n = Math.floor(got / 4);
      if (n === 0) break;
      const samples = new Float32Array(block.buffer, block.byteOffset, n);
      for (let start = 0; start < n; start += windowSize) {
        const end = Math.min(start + windowSize, n);
        let sumSq = 0;
        for (let k = start; k < end; k++) sumSq += samples[k] * samples[k];
        rms[w++] = Math.sqrt(sumSq / (end - start));
      }
      done += n;
    }
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(tmpPcm);
  }
  return rms;
}

/** The .rms files read in this process, by path, with the size and mtime they were read at. A
 *  server re-derives the track energy after every edit, and re-reading ~8 MB a track each time
 *  also handed out a NEW array for the same audio — so nothing downstream could tell "same
 *  envelope" without comparing it. A changed file (size or mtime) is read again. Callers treat
 *  an envelope as read-only (nothing writes into one once made). */
const rmsRead = new Map<string, { size: number; mtimeMs: number; rms: Float64Array }>();
const RMS_READ_MAX = 16;
function readRmsFile(rmsPath: string): Float64Array {
  const st = fs.statSync(rmsPath);
  const hit = rmsRead.get(rmsPath);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.rms;
  const buf = fs.readFileSync(rmsPath);
  const rms = new Float64Array(buf.buffer, buf.byteOffset + 8, (buf.byteLength - 8) / 8);
  rmsRead.delete(rmsPath);
  rmsRead.set(rmsPath, { size: st.size, mtimeMs: st.mtimeMs, rms });
  if (rmsRead.size > RMS_READ_MAX) rmsRead.delete(rmsRead.keys().next().value!);
  return rms;
}

/** Stable cache key for a local file: resolved path + size + mtime. */
function fileIdentityKey(filePath: string): string {
  const st = fs.statSync(filePath);
  return createHash("md5")
    .update(`${path.resolve(filePath)}:${st.size}:${st.mtimeMs}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * RMS for a local source file, cached on disk by file identity (path+size+mtime)
 * so it survives across project clones/renames and is computed once. Cache lives
 * beside the asset RMS cache.
 */
export function computeRMSCachedByFile(filePath: string): Float64Array {
  fs.mkdirSync(AUDIO_CACHE_DIR, { recursive: true });
  const rmsPath = path.join(AUDIO_CACHE_DIR, `file-${fileIdentityKey(filePath)}.rms`);
  if (fs.existsSync(rmsPath)) {
    noteCacheUse(rmsPath);
    return readRmsFile(rmsPath);
  }
  const rms = computeRMS(filePath);
  const hzBuf = new Float64Array([HIGH_RES_HZ]);
  fs.writeFileSync(rmsPath, Buffer.concat([Buffer.from(hzBuf.buffer), Buffer.from(rms.buffer)]));
  return rms;
}

/** One sequence track's playable pieces on the SEQUENCE clock (audio taus, gain > 0,
 *  speed-aware), and where the track ends. A track with no scene taus is an identity
 *  layout of its raw audio. Shared by the download path and the local-file path so the
 *  two can't disagree about where a shifted clip plays. */
export function sceneSegsForTrack(
  track: ResolvedProject["tracks"][number],
  rmsLength: number,
): { segs: Seg[]; end: number } {
  const taus = track.scene.timeline?.superTau?.taus ?? [];
  const segs: Seg[] = [];
  let end = 0;
  for (const slot of resolveAll(taus)) {
    const slotEnd = slot.kind === "audio" ? outEnd(slot.seg) : slot.outEnd;
    if (slotEnd > end) end = slotEnd;
    if (slot.kind === "audio" && (slot.tau.audioSegment?.gain ?? 1) > 0) segs.push(slot.seg);
  }
  if (taus.length === 0) {
    segs.push({ outStart: 0, refId: track.mediaRef.id, srcStart: 0, srcEnd: rmsLength / HIGH_RES_HZ, speed: 1 });
    end = rmsLength / HIGH_RES_HZ;
  }
  return { segs, end };
}

/** Max energy across tracks at each SEQUENCE sample position (silence = every track
 *  quiet, or not playing, at that instant). */
export function combineOnSequenceClock(laid: { rms: Float64Array; segs: Seg[] }[], seqLen: number): Float64Array {
  const combined = new Float64Array(Math.ceil(seqLen * HIGH_RES_HZ));
  for (const { rms, segs } of laid) {
    for (const seg of segs) {
      const n = Math.floor(((seg.srcEnd - seg.srcStart) / seg.speed) * HIGH_RES_HZ);
      const out0 = Math.round(seg.outStart * HIGH_RES_HZ);
      const src0 = Math.round(seg.srcStart * HIGH_RES_HZ);
      for (let k = 0; k < n; k++) {
        const outIdx = out0 + k;
        const srcIdx = src0 + Math.round(k * seg.speed);
        if (outIdx < 0 || outIdx >= combined.length || srcIdx < 0 || srcIdx >= rms.length) continue;
        if (rms[srcIdx] > combined[outIdx]) combined[outIdx] = rms[srcIdx];
      }
    }
  }
  return combined;
}

/**
 * Encode an RMS array into Descript's stored `mediaRef.audio.energies` shape,
 * the input the cross-talk dominance dedup actually runs on.
 *
 * Why this exists: Descript's own client posts `MEDIA/SET_ENERGIES_FOR_MEDIA_REFS`
 * some minutes after a project is created. Anything that derives the combined
 * sequence before then — `create-project` above all — finds no energies and
 * the roll-up's pick loses its loudness input (lib/text/app-rollup.ts) and decides by its
 * other rules alone. That fallback is not the algorithm Descript
 * uses for the rest of the project's life, so the sequence is built once by one
 * rule and maintained forever after by another. Computing energies ourselves
 * from the local source audio closes that window.
 *
 * Format (mirrors `decodeRms` in lib/resolve-formatted-words.ts, which was read
 * off Descript's bundle): Uint16 samples on a 0–65535 scale, little-endian,
 * base64'd, carried as offset/length chunks. Our RMS is normalized float
 * amplitude at `HIGH_RES_HZ`, so it is mean-downsampled to `hz` and scaled.
 * Downsampling by MEAN (not max) is deliberate — Descript's `Wx` averages
 * samples across a word's span, so a max-pooled array would read systematically
 * hot and bias every dominance comparison toward whichever track we encoded.
 *
 * Emitted as a single chunk: chunking exists for sparse/streamed energy in
 * Descript's client, and a whole-file array has nothing to be sparse about.
 */
export function encodeRmsToAudioEnergies(
  rms: Float64Array,
  opts: { srcHz?: number; hz?: number } = {},
): AudioEnergies {
  const srcHz = opts.srcHz ?? HIGH_RES_HZ;
  const hz = opts.hz ?? DESCRIPT_ENERGY_HZ;
  const ratio = srcHz / hz;
  if (!Number.isFinite(ratio) || ratio < 1) {
    throw new Error(`encodeRmsToAudioEnergies: cannot resample ${srcHz}hz → ${hz}hz (no upsampling)`);
  }
  const out = new Uint16Array(Math.ceil(rms.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const start = Math.round(i * ratio);
    const end = Math.min(Math.round((i + 1) * ratio), rms.length);
    let sum = 0;
    for (let j = start; j < end; j++) sum += rms[j];
    const mean = end > start ? sum / (end - start) : 0;
    // Clamp: float RMS is nominally 0–1 but a hot/clipped source can exceed it.
    out[i] = Math.max(0, Math.min(ENERGY_MAX, Math.round(mean * ENERGY_MAX)));
  }
  return {
    hz,
    rmsValuesEncoded: [
      {
        offset: 0,
        length: out.length,
        rmsValuesEncoded: Buffer.from(out.buffer, out.byteOffset, out.byteLength).toString("base64"),
      },
    ],
  };
}

/** Compute energies for a local source file, in Descript's stored shape. */
export function energiesForFile(filePath: string): AudioEnergies {
  return encodeRmsToAudioEnergies(computeRMSCachedByFile(filePath));
}


// --- Adaptive threshold ---

/**
 * Compute an adaptive silence threshold from the rendered audio.
 *
 * Uses p90 (90th percentile) of non-zero energy as a proxy for speech level,
 * then sets threshold at 35% of that. This finds the silence/speech boundary
 * rather than just the noise floor, matching auto-editor's behavior across
 * files with different recording qualities.
 *
 * Falls back to SILENCE_THRESHOLD_FLOAT for very short audio.
 */
export function computeAdaptiveThreshold(samples: Float64Array): number {
  // Collect non-zero samples (zero = no energy data, not true silence)
  const nonZero: number[] = [];
  for (let i = 0; i < samples.length; i++) {
    if (samples[i] > 0) nonZero.push(samples[i]);
  }
  if (nonZero.length < 100) return SILENCE_THRESHOLD_FLOAT;

  nonZero.sort((a, b) => a - b);
  const p5 = nonZero[Math.floor(nonZero.length * 0.05)];
  const p90 = nonZero[Math.floor(nonZero.length * 0.90)];

  // Fraction of speech level (p90) — the main tuning knob.
  //   0.10 = conservative, less silence detected
  //   0.20 = moderate, good default for trim-silence
  //   0.35 = aggressive, matches auto-editor behavior
  const SPEECH_FRACTION = 0.20;
  const threshold = Math.max(p90 * SPEECH_FRACTION, p5 * 3);
  console.log(`  Adaptive threshold: ${threshold.toFixed(6)} (p5=${p5.toFixed(6)}, p90=${p90.toFixed(6)}, fraction=${SPEECH_FRACTION})`);
  return threshold;
}

/**
 * Per-sample (local/windowed) adaptive silence threshold.
 *
 * computeAdaptiveThreshold sets ONE global cutoff from the whole-file p90. On
 * material that mixes loud and quiet speech (two mics, soft delivery), the
 * global p90 is dominated by the loud sections, so the cutoff lands near the
 * *median* speech level — and quiet speech gets classified as silence and
 * trimmed. This estimates the speech level *locally* over a sliding window, so
 * the bar tracks each passage: low where speech is quiet, high where it's loud.
 *
 * Clamped to an absolute band derived from global stats:
 *   - floor (max(p5×3, p90×0.05)) so a window that sees only silence (a long
 *     pause longer than the window) still produces a bar real silence falls
 *     below — long gaps stay detectable.
 *   - ceil (p90×0.35) so a brief loud burst can't raise the bar into speech.
 *
 * Returns a Float64Array aligned 1:1 with `samples` (same hz). Computed on a
 * 0.5s grid (window subsampled for the percentile) and linearly interpolated —
 * O(n), fast enough for full episodes.
 */
export function computeLocalThreshold(
  samples: Float64Array,
  hz: number,
  fraction = 0.20,
  windowSec = 8,
): Float64Array {
  const n = samples.length;
  const out = new Float64Array(n);
  if (n === 0) return out;

  // Global stats → clamp band + short-audio fallback. Percentiles by selection, not a sort:
  // the same values (lib/audio/order-stat.ts), a fraction of the time.
  const { a: nz, n: nzLen } = positives(samples);
  if (nzLen < 100) {
    out.fill(SILENCE_THRESHOLD_FLOAT);
    return out;
  }
  const gp5 = kthSmallest(nz, nzLen, Math.floor(nzLen * 0.05));
  const gp90 = kthSmallest(nz, nzLen, Math.floor(nzLen * 0.90));
  const absFloor = Math.max(gp5 * 3, gp90 * 0.05);
  const absCeil = gp90 * 0.35;

  const half = Math.max(1, Math.round(windowSec * hz));
  const grid = Math.max(1, Math.round(0.5 * hz)); // recompute every 0.5s
  const stride = 4; // subsample the window for the percentile estimate

  const pts: { at: number; thr: number }[] = [];
  const win = new Float64Array(Math.ceil((2 * half) / stride) + 1);
  for (let g = 0; g < n; g += grid) {
    const lo = Math.max(0, g - half);
    const hi = Math.min(n, g + half);
    let len = 0;
    for (let i = lo; i < hi; i += stride) if (samples[i] > 0) win[len++] = samples[i];
    let thr: number;
    if (len < 20) {
      thr = absFloor; // window is essentially all silence → low floor so it registers
    } else {
      thr = kthSmallest(win, len, Math.floor(len * 0.9)) * fraction;
    }
    pts.push({ at: g, thr: Math.min(absCeil, Math.max(absFloor, thr)) });
  }

  // Expand the grid to per-sample by linear interpolation.
  for (let k = 0; k < pts.length; k++) {
    const a = pts[k];
    const b = pts[k + 1] ?? a;
    const span = Math.max(1, b.at - a.at);
    const end = Math.min(n, b.at);
    for (let i = a.at; i < end; i++) out[i] = a.thr + ((b.thr - a.thr) * (i - a.at)) / span;
  }
  const last = pts[pts.length - 1];
  for (let i = last.at; i < n; i++) out[i] = last.thr;

  const db = (x: number) => (20 * Math.log10(x + 1e-12)).toFixed(0);
  console.log(
    `  Local threshold: ${pts.length} grid pts, band [${db(absFloor)}dB..${db(absCeil)}dB], window ±${windowSec}s, fraction=${fraction}`,
  );
  return out;
}

// --- Composition finder ---

/** The composition an op works on: the one named (lib/pick-comp.ts; a miss throws), else the last
 *  that is not "raw". */
export function findComposition(comps: ResolvedComposition[], compositionName?: string): Composition | null {
  if (compositionName) return requireComposition(comps, compositionName).composition;
  for (let i = comps.length - 1; i >= 0; i--) {
    if (comps[i].composition.name !== "raw") return comps[i].composition;
  }
  return null;
}
