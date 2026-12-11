/**
 * compute-speed-edits.ts — Detection + store-layer edit mapping for speed-silence.
 *
 * Combines the detection phase (audio download, energy analysis, silent region
 * identification, speed edit planning) with the bridge function that converts
 * SpeedEdit[] to store-layer Edit[].
 */

import {
  computeAdaptiveThreshold,
  findComposition,
  type AudioFetcher,
} from "./audio-energy.js";
import {
  renderAudio,
  buildTauMap,
  findSilentRegions,
} from "./render.js";
import { planSpeedEdits } from "./speed-silence.js";
import { speedEditsToStoreEdits } from "./speed-silence-edits.js";
import { energyForTaus } from "./resolve-energy.js";
import { formatTime } from "../utils.js";
import type { Tau, ResolvedProject } from "../types.js";
import type { Edit } from "../store/types.js";
import type { SpeedSilenceStats } from "./speed-silence.js";

// --- Constants (match speed-silence.ts) ---

const DEFAULT_SILENT_SPEED = 2;
const MIN_SILENCE = 0.6;
const PAD = 0.25;

interface ComputeSpeedOptions {
  compositionName?: string;
  fetchAudio: AudioFetcher;
  /** Local source WAVs; energy comes from these instead of a download (see energyForTaus). */
  sources?: string[];
  silentSpeed?: number;
  silenceThreshold?: number;
  minSilence?: number;
  pad?: number;
}

export async function computeSpeedSilenceEdits(
  project: ResolvedProject,
  options: ComputeSpeedOptions,
): Promise<{ edits: Edit[]; stats: SpeedSilenceStats }> {
  const {
    compositionName,
    fetchAudio,
    sources,
    silentSpeed = DEFAULT_SILENT_SPEED,
    silenceThreshold,
    minSilence = MIN_SILENCE,
    pad = PAD,
  } = options;

  const comp = findComposition(project.compositions, compositionName);
  if (!comp) {
    throw new Error(
      `No composition found${compositionName ? ` named "${compositionName}"` : ""}`,
    );
  }

  const taus: Tau[] = comp.timeline.superTau.taus;
  const audioTaus = taus.filter(t => t.audioSegment?.mediaRefId).length;

  // Layer 1: Render — 100hz RMS from local source WAVs when we have them, else download
  const energyMap = await energyForTaus(project, taus, fetchAudio, sources);

  const audio = renderAudio(taus, energyMap);
  const mapping = buildTauMap(taus, audio.sampleRate);

  const effectiveThreshold = silenceThreshold ?? computeAdaptiveThreshold(audio.samples);
  console.log(`  Energy: ${audio.sampleRate}hz, ${audio.samples.length} samples (threshold: ${effectiveThreshold.toFixed(6)})`);

  // Layer 2: Identify
  const regions = findSilentRegions(audio, effectiveThreshold, minSilence);
  const totalSilence = regions.reduce((s, r) => s + r.duration, 0);

  // Layer 3: Speed edits (internal SpeedEdit format)
  const speedEdits = planSpeedEdits(regions, mapping, audio, silentSpeed, pad);

  // Compute stats. "Sped" = faster than the tau's existing speed; time saved
  // is on the output clock (previously played at origSpeed, now at seg.speed).
  let segmentsSped = 0;
  let silenceSpedDuration = 0;
  let timeSaved = 0;
  for (const edit of speedEdits) {
    const origSpeed = taus[edit.tauIndex].audioSegment?.speed || 1;
    for (const seg of edit.segments) {
      if (seg.speed > origSpeed) {
        segmentsSped++;
        silenceSpedDuration += seg.duration;
        timeSaved += seg.duration / origSpeed - seg.duration / seg.speed;
      }
    }
  }

  // Convert to store-layer edits
  const edits = speedEditsToStoreEdits(speedEdits, taus);

  // Approximate tausAfter: each edited tau becomes N segments
  const tausAfter = taus.length + speedEdits.reduce((sum, e) => sum + e.segments.length - 1, 0);

  const stats: SpeedSilenceStats = {
    compositionName: comp.name || "Untitled",
    totalTaus: taus.length,
    audioTaus,
    renderedDuration: audio.duration,
    silentRegions: regions.length,
    totalSilence,
    tausSplit: speedEdits.length,
    segmentsSped,
    silenceSpedDuration,
    timeSaved,
    tausAfter,
    silentSpeed,
    testSpots: [],
  };

  // Test spots: biggest silent regions
  const sortedRegions = [...regions].sort((a, b) => b.duration - a.duration);
  stats.testSpots = sortedRegions.slice(0, 10).map(r => ({
    time: formatTime(r.start),
    description: `${r.duration.toFixed(2)}s silence (${formatTime(r.start)}-${formatTime(r.end)})`,
  }));

  // Print report
  console.log(`\nComposition: "${stats.compositionName}"`);
  console.log(`Rendered: ${formatTime(audio.duration)} (${taus.length} taus, ${audioTaus} audio)`);
  console.log(`Found ${regions.length} silent regions, ${totalSilence.toFixed(1)}s total silence`);
  console.log(`Speed edits: ${speedEdits.length} taus split, ${segmentsSped} segments → ${silentSpeed}x`);
  console.log(`Silence sped: ${silenceSpedDuration.toFixed(1)}s → saves ${timeSaved.toFixed(1)}s`);
  console.log(`Result: ${tausAfter} taus`);

  if (regions.length > 0) {
    console.log(`\nSilent regions:`);
    for (const r of regions.slice(0, 30)) {
      console.log(`  ${formatTime(r.start)}-${formatTime(r.end)} (${r.duration.toFixed(2)}s)`);
    }
    if (regions.length > 30) console.log(`  ... and ${regions.length - 30} more`);
  }

  if (stats.testSpots.length > 0) {
    console.log(`\nBiggest silences:`);
    for (const spot of stats.testSpots) {
      console.log(`  ${spot.time}: ${spot.description}`);
    }
  }

  return { edits, stats };
}
