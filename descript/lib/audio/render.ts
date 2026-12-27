/**
 * render.ts — Shared render/identify layer for audio-based tau operations.
 *
 * Extracted from trim-silence so both trim-silence and speed-silence
 * can import without circular dependencies.
 *
 * Two layers:
 *   1. Render: stitch tau source ranges into a virtual WAV (RenderedAudio)
 *   2. Identify: find silent regions in the rendered audio (pure audio analysis)
 *
 * The rendered timeline is the composition's OUTPUT clock (coordinate-clock
 * `tauCompStarts`): a tau occupies `duration / speed` seconds, and a sped tau's
 * source samples are read at `speed` source-samples per output sample. Silence
 * durations and minSilence therefore measure what actually plays.
 */

import type {
  Tau,
  RenderedAudio,
  TauMapping,
  SilentRegion,
} from "../types.js";
import type { EnergyMap } from "./audio-energy.js";
import { compPlaces } from "../coordinate-clock.js";

// --- Constants ---

const SILENCE_THRESHOLD_FLOAT = 0.01;   // default RMS threshold for findSilentRegions
const MIN_SILENCE = 0.8;                // only trim gaps > 800ms

// --- Layer 1: Render ---

/**
 * Stitch tau source ranges into a continuous virtual WAV.
 * Each tau's rendered audio is looked up from the source mediaRef's energy data.
 * Taus without energy data get silence (zeros).
 */
/**
 * Per-tau [start, end) on the output clock, plus total rendered duration.
 * `tauCompStarts` owns the arithmetic (rendered = duration / speed; text-only
 * taus have no audioSegment → 0, and a struck one plays nothing → 0, so tau indices stay aligned without them
 * ever owning rendered samples). Computing each boundary from the shared
 * starts array keeps per-tau rounding from drifting.
 */
function tauOutRanges(taus: Tau[]): { starts: number[]; totalDuration: number } {
  const places = compPlaces(taus);
  return { starts: places.map((p) => p.start), totalDuration: places.at(-1)?.end ?? 0 };
}

export function renderAudio(taus: Tau[], energyMap: EnergyMap): RenderedAudio {
  // All energy data is at the same hz — grab it from the first entry
  let sampleRate = 10;
  for (const e of energyMap.values()) { sampleRate = e.hz; break; }

  const { starts, totalDuration } = tauOutRanges(taus);
  const totalSamples = Math.ceil(totalDuration * sampleRate);
  const samples = new Float64Array(totalSamples);

  for (let ti = 0; ti < taus.length; ti++) {
    const as = taus[ti].audioSegment;
    const speed = as?.speed || 1;
    const outEnd = ti + 1 < taus.length ? starts[ti + 1] : totalDuration;
    const sampleStart = Math.round(starts[ti] * sampleRate);
    const sampleEnd = Math.min(Math.round(outEnd * sampleRate), totalSamples);

    if (as?.mediaRefId) {
      const energy = energyMap.get(as.mediaRefId);
      if (energy) {
        const srcStart = Math.floor(as.offset * energy.hz);
        for (let i = sampleStart; i < sampleEnd; i++) {
          // A sped tau consumes `speed` source samples per output sample.
          const srcIdx = srcStart + Math.round((i - sampleStart) * speed);
          if (srcIdx >= 0 && srcIdx < energy.rms.length) {
            samples[i] = energy.rms[srcIdx];
          }
        }
      }
    }
    // Non-audio taus or missing energy → zeros (silence) — already default
  }

  return { samples, sampleRate, duration: totalDuration };
}

/**
 * Build a parallel array mapping each sample to its owning tau index.
 */
export function buildTauMap(taus: Tau[], sampleRate: number): TauMapping {
  const { starts, totalDuration } = tauOutRanges(taus);
  const totalSamples = Math.ceil(totalDuration * sampleRate);
  const tauIndex = new Uint16Array(totalSamples);

  for (let i = 0; i < taus.length; i++) {
    const outEnd = i + 1 < taus.length ? starts[i + 1] : totalDuration;
    const sampleStart = Math.round(starts[i] * sampleRate);
    const sampleEnd = Math.min(Math.round(outEnd * sampleRate), totalSamples);
    for (let s = sampleStart; s < sampleEnd; s++) {
      tauIndex[s] = i;
    }
  }

  return { tauIndex, taus };
}

// --- Layer 2: Identify ---

/**
 * Find contiguous silent regions in rendered audio.
 * Pure audio analysis — no knowledge of taus.
 */
export function findSilentRegions(
  audio: RenderedAudio,
  threshold: number | Float64Array = SILENCE_THRESHOLD_FLOAT,
  minDuration: number = MIN_SILENCE,
): SilentRegion[] {
  const { samples, sampleRate } = audio;
  const regions: SilentRegion[] = [];
  let silenceStart = -1;
  // threshold may be a scalar (global) or a per-sample envelope (local/windowed).
  const thrAt = typeof threshold === "number" ? () => threshold : (i: number) => threshold[i];

  for (let i = 0; i < samples.length; i++) {
    const isSilent = samples[i] < thrAt(i);

    if (isSilent && silenceStart < 0) {
      silenceStart = i;
    } else if (!isSilent && silenceStart >= 0) {
      const start = silenceStart / sampleRate;
      const end = i / sampleRate;
      const duration = end - start;
      if (duration >= minDuration) {
        regions.push({ start, end, duration });
      }
      silenceStart = -1;
    }
  }

  // Handle silence at the very end
  if (silenceStart >= 0) {
    const start = silenceStart / sampleRate;
    const end = samples.length / sampleRate;
    const duration = end - start;
    if (duration >= minDuration) {
      regions.push({ start, end, duration });
    }
  }

  return regions;
}

/**
 * The silent regions without the pauses in them. A clip that plays no recording is a pause somebody
 * asked for, as long as they asked. The quiet of the clips on its two sides counts by itself, or a
 * pause of 0.35 s between two short quiet ends reads as one long silence, and a pass takes from the
 * ends what the pause was put there to add. A side shorter than `minDuration` is no silence.
 */
export function outsidePauses(regions: SilentRegion[], taus: Tau[], minDuration: number = MIN_SILENCE): SilentRegion[] {
  const pauses = compPlaces(taus).filter(({ tau, start, end }) => tau.audioSegment && !tau.audioSegment.mediaRefId && end > start);
  if (pauses.length === 0) return regions;
  return regions.flatMap((r) => {
    const within = pauses.filter((p) => p.start < r.end && p.end > r.start);
    if (within.length === 0) return [r];
    const sides: SilentRegion[] = [];
    let from = r.start;
    for (const p of [...within, { start: r.end, end: r.end }]) {
      if (p.start - from >= minDuration) sides.push({ start: from, end: p.start, duration: p.start - from });
      from = Math.max(from, p.end);
    }
    return sides;
  });
}
