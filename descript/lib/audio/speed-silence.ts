/**
 * speed-silence.ts — Speed up silent parts of compositions.
 *
 * Like trim-silence, but instead of cutting silence, sets playback speed > 1
 * on silent segments. Equivalent to auto-editor --silent-speed 2 --margin 0.15s.
 *
 * Reuses trim-silence's three-layer architecture:
 *   1. Render: stitch tau source ranges into a virtual WAV (RenderedAudio)
 *   2. Identify: find silent regions in the rendered audio
 *   3. Edit: split taus at silence boundaries and speed up the silent parts
 */

import { asComp, earlier, later, plus } from "../clock-types.js";
import type { PlayDur, RecDur, RefT } from "../clock-types.js";
import type {
  SilentRegion,
  TauMapping,
  RenderedAudio,
} from "../types.js";
import { audioTauAt } from "../types.js";
import { renderedDuration, tauCompStarts, clipSrc } from "../coordinate-clock.js";
import { pushTo } from "../maps.js";
import { isHeard } from "../heard.js";

// --- Speed edit planning ---

/** A segment within a tau: either silent (speed up) or audible (keep at 1x). */
export interface SpeedSegment {
  offset: RefT;     // source time
  duration: RecDur;
  speed: number;     // 1 = normal, >1 = sped up
}

/** Plan for one tau: split into segments with different speeds. */
export interface SpeedEdit {
  tauIndex: number;
  segments: SpeedSegment[];
}

/**
 * Convert silent regions into speed edits by projecting through the tau map.
 *
 * For each tau touched by silence: split into audible (1x) and silent (Nx) segments.
 * Only emits edits for taus that actually have silent portions.
 */
export function planSpeedEdits(
  regions: SilentRegion[],
  mapping: TauMapping,
  audio: RenderedAudio,
  silentSpeed: number,
  pad: number,
): SpeedEdit[] {
  const { taus } = mapping;
  const { sampleRate } = audio;

  // Per-tau output-clock starts (rendered = duration / speed) — the same
  // space renderAudio/buildTauMap stitched. Owned by the coordinate clock.
  const tauStarts = tauCompStarts(taus);

  // Collect padded silence cuts per tau (in source-time space)
  const cutsByTau = new Map<number, { start: RefT; end: RefT }[]>();

  for (const region of regions) {
    const cutStart = region.start + pad;
    const cutEnd = region.end - pad;
    if (cutEnd <= cutStart) continue;

    // Find which taus this cut overlaps
    const startSample = Math.floor(cutStart * sampleRate);
    const endSample = Math.floor(cutEnd * sampleRate);

    const touchedTaus = new Set<number>();
    for (let s = Math.max(0, startSample); s < Math.min(mapping.tauIndex.length, endSample); s++) {
      touchedTaus.add(mapping.tauIndex[s]);
    }

    for (const ti of touchedTaus) {
      const tau = taus[ti];
      // Not a spacer, nor a clip that plays nothing: a struck one saves no time, and a muted one is
      // silent on purpose (a patched word, whose new take is laid over it at this length).
      if (!isHeard(tau)) continue;

      const as = tau.audioSegment;
      const renderStart = tauStarts[ti];
      const renderEnd = plus(renderStart, renderedDuration(as));

      // Output clock → source time: srcT = offset + (outT - outStart) * speed
      // (coordinate-clock `clip`'s formula, applied per tau).
      const srcStart = clipSrc(as, renderStart, later(asComp(cutStart), renderStart));
      const srcEnd = clipSrc(as, renderStart, earlier(asComp(cutEnd), renderEnd));
      if (srcEnd <= srcStart) continue;

      pushTo(cutsByTau, ti, { start: srcStart, end: srcEnd });
    }
  }

  // Convert cuts into speed segments per tau
  const edits: SpeedEdit[] = [];

  for (const [ti, cuts] of cutsByTau) {
    const as = audioTauAt(taus, ti).audioSegment;
    const tauStart = as.offset;
    const tauEnd = plus(as.offset, as.duration);
    // A tau that's already sped keeps its speed on audible segments; silent
    // segments never slow back down (max with the existing speed).
    const origSpeed = as.speed || 1;
    const silentSegSpeed = Math.max(silentSpeed, origSpeed);

    // Merge overlapping cuts
    cuts.sort((a, b) => a.start - b.start);
    const merged: { start: RefT; end: RefT }[] = [cuts[0]];
    for (let i = 1; i < cuts.length; i++) {
      const last = merged[merged.length - 1];
      if (cuts[i].start <= last.end) {
        last.end = later(last.end, cuts[i].end);
      } else {
        merged.push(cuts[i]);
      }
    }

    // Build alternating audible/silent segments
    const segments: SpeedSegment[] = [];
    let pos: RefT = tauStart;

    for (const cut of merged) {
      // Audible before this cut
      if (cut.start > pos + 0.01) {
        segments.push({ offset: pos, duration: cut.start - pos, speed: origSpeed });
      }
      // Silent region → speed up
      segments.push({ offset: cut.start, duration: cut.end - cut.start, speed: silentSegSpeed });
      pos = cut.end;
    }
    // Audible after last cut
    if (tauEnd > pos + 0.01) {
      segments.push({ offset: pos, duration: tauEnd - pos, speed: origSpeed });
    }

    // Only emit if some segment actually changes speed — re-running on
    // already-sped silence at the same silentSpeed must be a no-op.
    if (segments.some(s => s.speed !== origSpeed)) {
      edits.push({ tauIndex: ti, segments });
    }
  }

  // Sort descending so splicing doesn't shift indices
  edits.sort((a, b) => b.tauIndex - a.tauIndex);
  return edits;
}

// --- Types ---

export interface SpeedSilenceStats {
  compositionName: string;
  totalTaus: number;
  audioTaus: number;
  renderedDuration: number;
  silentRegions: number;
  totalSilence: PlayDur;
  tausSplit: number;
  segmentsSped: number;
  silenceSpedDuration: PlayDur;
  timeSaved: number;
  tausAfter: number;
  silentSpeed: number;
  testSpots: { time: string; description: string }[];
}
