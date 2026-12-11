/**
 * compute-trim-edits.ts — Detection + store-layer edit mapping for trim-silence.
 *
 * Combines the detection phase (audio download, energy analysis, silent region
 * identification, edit planning) with the bridge function that converts
 * TauEdit[] to store-layer Edit[].
 *
 * RMS BY DESIGN — silence trimming walks raw RMS on the RENDERED composition and
 * deliberately does NOT read the labeling file (.labels/). This is a considered
 * choice, not an un-migrated holdout (build, the filler
 * lint and FST all read the labels). Three reasons RMS is the RIGHT source
 * for THIS operation:
 *
 *   1. Non-transcribed sound survives. A laugh, breath, or "mm" sitting in a
 *      transcript GAP has energy, so the RMS walk sees it above threshold and keeps
 *      it. A label-driven pass works off word anchors, so that same gap reads as
 *      `silence` (no word there) and would CUT the laugh. tile.py might tag it a
 *      `noise` tile — but that's a producer classification call that can miss;
 *      RMS-on-the-actual-audio cannot miss energy that is right there. For silence
 *      removal specifically, the audio is the safer truth than the labels.
 *   2. It runs on the rendered composition timeline (post-build, post-rearrange),
 *      where the only honest measure is the audio that will actually play. The labels
 *      live in source / per-track time; using them would need a source↔comp remap and
 *      still wouldn't reflect inserted edits.
 *   3. It floors, never zeroes — each gap keeps FRONT_PAD + BACK_PAD (~0.5s) of
 *      silence (see planEdits), so phrases never hard-butt. That residual beat is a
 *      naturalness lever tuned in audio terms, not a label property.
 *
 * Spacers: intentional text-only gap/spacer taus are skipped (no mediaRefId →
 * planEdits :~141 `continue`, and they contribute 0 to the render so no region maps
 * to them). The only thing this can't tell from a natural pause is an AUDIO-BACKED
 * inserted silence (deliberately placed room-tone) — that would still be trimmed.
 * Rare; left as a known limit rather than detection machinery.
 */

import { findComposition, type AudioFetcher } from "./audio-energy.js";
import { planSilence, buildWordTimingMap, MIN_SILENCE, FRONT_PAD, BACK_PAD, type SilencePlanOptions } from "./silence-plan.js";
import { formatTime } from "../utils.js";
import { energyForTaus } from "./resolve-energy.js";
import type { Tau, ResolvedProject } from "../types.js";
import type { Edit } from "../store/types.js";
import type { TrimStats } from "./trim-silence.js";

// --- Constants (shared via silence-plan.ts) ---

interface ComputeTrimOptions {
  compositionName?: string;
  fetchAudio: AudioFetcher;
  /** Local source WAVs (the build's `--source-audio` / project manifest): energy comes
   *  from these instead of downloading the refs, which fails past 2 GB (a 49-min 1080p
   *  video ref) and re-decodes nothing. */
  sources?: string[];
  silenceThreshold?: number;
  minSilence?: number;
  frontPad?: number;
  backPad?: number;
  /** A silence the editor dismissed in FST (tau-silence row → Ignore) is listed but never
   *  trimmed — the same veto remove-fillers and resolve-slivers honour. */
  isIgnored?: SilencePlanOptions["isIgnored"];
}

export async function computeTrimSilenceEdits(
  project: ResolvedProject,
  options: ComputeTrimOptions,
): Promise<{ edits: Edit[]; stats: TrimStats }> {
  const {
    compositionName,
    fetchAudio,
    sources,
    silenceThreshold,
    minSilence = MIN_SILENCE,
    frontPad = FRONT_PAD,
    backPad = BACK_PAD,
    isIgnored,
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
  const wordTimingMap = buildWordTimingMap(project);

  // Layers 2+3: one plan — regions, per-region items, and the batch minus dismissals.
  const plan = planSilence(taus, energyMap, wordTimingMap, { silenceThreshold, minSilence, frontPad, backPad, isIgnored });
  const { audio, regions, totalSilence, tauEdits, edits } = plan;
  const thrDesc = silenceThreshold != null ? silenceThreshold.toFixed(6) : process.env.TRIM_THRESHOLD === "global" ? "global p90" : "local per-sample";
  console.log(`  Energy: ${audio.sampleRate}hz, ${audio.samples.length} samples (threshold: ${thrDesc})`);
  const shrinks = tauEdits.filter(e => e.type === "shrink").length;
  const splits = tauEdits.filter(e => e.type === "split").length;
  const removes = tauEdits.filter(e => e.type === "remove").length;
  const timeSaved = plan.saved;

  // tausAfter: a remove deletes one tau; a split replaces one tau with
  // `keeps.length` taus (net +keeps.length-1). Summing per split — not just
  // counting split *edits* — is exact: a tau cut at N silences yields N+1
  // fragments, so `taus.length + splits` badly under-counts.
  const tausAfter = tauEdits.reduce((n, e) => {
    if (e.type === "remove") return n - 1;
    if (e.type === "split") return n + (e.keeps.length - 1);
    return n;
  }, taus.length);
  const stats: TrimStats = {
    compositionName: comp.name || "Untitled",
    totalTaus: taus.length,
    audioTaus,
    renderedDuration: audio.duration,
    silentRegions: regions.length,
    totalSilence,
    edits: { shrinks, splits, removes },
    tausAfter,
    totalTimeSaved: timeSaved,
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
  console.log(`Edits: ${shrinks} shrinks, ${splits} splits, ${removes} removes${plan.ignored ? ` (${plan.ignored} dismissed in FST — kept)` : ""}`);
  console.log(`Result: ${tausAfter} taus, ${timeSaved.toFixed(1)}s saved`);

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
