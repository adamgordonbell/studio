/**
 * remove-continuers.ts — Energy-based continuer detection.
 *
 * Detects short audio bursts on each track, then uses an energy-based
 * floor model to keep only those where the other speaker clearly dominates.
 * Ambiguous cases (both speakers active) are skipped.
 *
 * Detection functions are used by remove-continuers-edits.ts (store path).
 */

import { asTrack } from "./clock-types.js";
import type { Continuer } from "./types.js";
import { TAKEOVER_EXT, FINISHING_LEAD, turnReach, clearsGuard } from "./lint/rules/tau-crosstalk.js";
import { trackSnapThreshold } from "./audio/resolve-energy.js";

// --- Utterance grouping ---

const UTTERANCE_GAP = 1.0; // seconds gap between words = new utterance

export interface TrackWord {
  startTime: number;
  endTime: number;
  text: string;
}

export interface Utterance {
  startTime: number;
  endTime: number;
  words: TrackWord[];
}

/**
 * Group alignment words into utterances separated by gaps.
 */
export function groupIntoUtterances(words: TrackWord[], gap: number = UTTERANCE_GAP): Utterance[] {
  if (!words || words.length === 0) return [];
  const utterances: Utterance[] = [];
  let current: Utterance = { startTime: words[0].startTime, endTime: words[0].endTime, words: [words[0]] };

  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    const elapsed = w.startTime - current.endTime;
    if (elapsed > gap) {
      utterances.push(current);
      current = { startTime: w.startTime, endTime: w.endTime, words: [w] };
    } else {
      current.endTime = Math.max(current.endTime, w.endTime);
      current.words.push(w);
    }
  }
  utterances.push(current);
  return utterances;
}

// --- Track alignment ---

export interface TrackAlignment {
  mediaRefId: string;
  speakerId: string;
  words: TrackWord[];
}

// --- Energy-based floor model ---

const ENERGY_FLOOR_WINDOW = 3.0;       // seconds — window each side for energy comparison
const ENERGY_DOMINANCE_RATIO = 3.0;    // ratio required to declare one speaker dominant

/**
 * Compute the p90 speech level for each track from its full RMS array.
 * Only considers samples above a noise floor so silence doesn't drag down the percentile.
 */
export function computeSpeechLevels(
  trackAlignments: TrackAlignment[],
  trackEnergies: Map<string, { rms: Float64Array; hz: number }>,
): Map<string, number> {
  const levels = new Map<string, number>();
  for (const track of trackAlignments) {
    const energy = trackEnergies.get(track.mediaRefId);
    if (!energy) continue;
    const active: number[] = [];
    for (let i = 0; i < energy.rms.length; i++) {
      if (energy.rms[i] >= FLOAT_ENERGY_FLOOR) active.push(energy.rms[i]);
    }
    if (active.length === 0) {
      levels.set(track.mediaRefId, 1);
      continue;
    }
    active.sort((a, b) => a - b);
    const p90 = active[Math.floor(active.length * 0.9)];
    levels.set(track.mediaRefId, p90 || 1);
  }
  return levels;
}

/**
 * Energy-based floor holder detection.
 *
 * At time T, computes mean normalized energy in a ±window for each track.
 * Each track's energy is normalized by its own p90 speech level so that
 * a quiet speaker and a loud speaker are compared on equal footing.
 *
 * Returns the dominant speaker's speakerId if one track clearly dominates
 * (ratio >= ENERGY_DOMINANCE_RATIO), or null if ambiguous (both active).
 */
export function getFloorHolderByEnergy(
  trackAlignments: TrackAlignment[],
  trackEnergies: Map<string, { rms: Float64Array; hz: number }>,
  speechLevels: Map<string, number>,
  time: number,
  window: number = ENERGY_FLOOR_WINDOW,
): string | null {
  const scores: { speakerId: string; score: number }[] = [];

  for (const track of trackAlignments) {
    const energy = trackEnergies.get(track.mediaRefId);
    const p90 = speechLevels.get(track.mediaRefId);
    if (!energy || !p90) continue;

    const { rms, hz } = energy;
    const startSample = Math.max(0, Math.round((time - window) * hz));
    const endSample = Math.min(rms.length, Math.round((time + window) * hz));

    if (endSample <= startSample) continue;

    let sum = 0;
    for (let i = startSample; i < endSample; i++) {
      sum += rms[i];
    }
    const meanEnergy = sum / (endSample - startSample);
    const normalized = meanEnergy / p90;

    scores.push({ speakerId: track.speakerId, score: normalized });
  }

  if (scores.length < 2) return scores[0]?.speakerId ?? null;

  scores.sort((a, b) => b.score - a.score);

  const top = scores[0];
  const second = scores[1];

  if (second.score > 0 && top.score / second.score >= ENERGY_DOMINANCE_RATIO) {
    return top.speakerId;
  }

  return null;
}

// --- Energy burst detection ---

// Float-scale thresholds for high-res RMS (0.0–1.0 range, from ffmpeg PCM)
const FLOAT_ENERGY_FLOOR = 0.003;       // minimum RMS to start a burst (catches breathing)
const FLOAT_ENERGY_TAIL = 0.002;        // lower threshold for extending into attack/decay
const FLOAT_ENERGY_PEAK_MIN = 0.005;    // burst must peak above this
const FLOAT_MERGE_GAP = 0.8;            // seconds — merge nearby bursts (covers double-humps)
const FLOAT_MIN_DURATION = 0.05;        // seconds — minimum burst length
// Was 2.5 — too generous. Lowered to 0.8 after a duration sweep on one
// two-speaker interview (240 detections). Above ~0.8s, bursts on the non-floor-holder
// track are almost always content interjections, not backchannels: real
// "yeah"/"right"/"mhm" + brief laughs cap out around 0.7s.
//
// Sweep result on that interview (tuned on one pair of speakers' recordings;
// adjust per voice):
//   cap=2.5 (old): 240 kept, 75 false positives (real content clipped)
//   cap=1.0     :  217 kept, 52 FPs, 0 backchannels lost
//   cap=0.8     :  209 kept, 45 FPs, 1 untranscribed sound lost
//   cap=0.7     :  198 kept, 38 FPs, 5 backchannels lost  ← starts costing real continuers
//
// 0.8s drops 30 content clips ("It might take you longer", "Good point",
// "I mean I'm a regular", "There's no rush there", etc.) at the cost of
// one ~0.82s untranscribed sound.
const FLOAT_MAX_DURATION = 0.8;         // seconds — max burst length
const FLOAT_MIN_PAD_SAMPLES = 3;        // minimum padding (~30ms at 100hz)

/**
 * Find ALL energy bursts on a track.
 * Uses float-scale thresholds for high-res RMS data (0.0–1.0 range).
 *
 * After finding burst edges (where energy crosses FLOAT_ENERGY_FLOOR),
 * extends each edge outward into the attack/decay tail — keeps going
 * while energy stays above FLOAT_ENERGY_TAIL, with a minimum pad.
 */
export function findEnergyBursts(energy: { rms: Float64Array; hz: number }): { startTime: number; endTime: number }[] {
  if (!energy) return [];
  const { rms, hz } = energy;

  const bursts: { startSample: number; endSample: number; peak: number }[] = [];
  let burstStart = -1;
  let burstPeak = 0;

  for (let i = 0; i < rms.length; i++) {
    const active = rms[i] >= FLOAT_ENERGY_FLOOR;
    if (active && burstStart < 0) {
      burstStart = i;
      burstPeak = rms[i];
    } else if (active && burstStart >= 0) {
      burstPeak = Math.max(burstPeak, rms[i]);
    } else if (!active && burstStart >= 0) {
      bursts.push({ startSample: burstStart, endSample: i, peak: burstPeak });
      burstStart = -1;
      burstPeak = 0;
    }
  }
  if (burstStart >= 0) {
    bursts.push({ startSample: burstStart, endSample: rms.length, peak: burstPeak });
  }

  // Extend each burst into the attack/decay tail
  for (const b of bursts) {
    let extended = 0;
    while (b.startSample > 0 && rms[b.startSample - 1] >= FLOAT_ENERGY_TAIL) {
      b.startSample--;
      extended++;
    }
    for (let p = 0; p < FLOAT_MIN_PAD_SAMPLES && b.startSample > 0; p++) {
      if (extended >= FLOAT_MIN_PAD_SAMPLES) break;
      b.startSample--;
      extended++;
    }

    extended = 0;
    while (b.endSample < rms.length && rms[b.endSample] >= FLOAT_ENERGY_TAIL) {
      b.endSample++;
      extended++;
    }
    for (let p = 0; p < FLOAT_MIN_PAD_SAMPLES && b.endSample < rms.length; p++) {
      if (extended >= FLOAT_MIN_PAD_SAMPLES) break;
      b.endSample++;
      extended++;
    }
  }

  // Merge bursts that are close together
  const mergeGapSamples = Math.round(FLOAT_MERGE_GAP * hz);
  const merged: { startSample: number; endSample: number; peak: number }[] = [];
  for (const b of bursts) {
    const last = merged[merged.length - 1];
    if (last && b.startSample - last.endSample <= mergeGapSamples) {
      last.endSample = b.endSample;
      last.peak = Math.max(last.peak, b.peak);
    } else {
      merged.push({ ...b });
    }
  }

  return merged
    .filter(b => b.peak >= FLOAT_ENERGY_PEAK_MIN)
    .map(b => ({
      startTime: b.startSample / hz,
      endTime: b.endSample / hz,
    }))
    .filter(b => {
      const dur = b.endTime - b.startTime;
      return dur >= FLOAT_MIN_DURATION && dur <= FLOAT_MAX_DURATION;
    });
}

/**
 * Is this burst part of a real TURN rather than a backchannel — a floor switch in the
 * crosstalk rule's sense (tau-crosstalk classifyTurn)? Measured exactly as the lint
 * measures the interloper, with its `turnReach` (source clock here):
 *   - turn start: the speaker carries on — words chain past the burst's utterance run
 *     across gaps ≤ TURN_CHAIN_GAP for ≥ TAKEOVER_EXT ("Now" in "Now okay so the paper
 *     has…", "Yeah" in "Yeah, and every time you click one…");
 *   - turn end: the burst's utterance run (words ≤ RUN_GAP apart) started
 *     ≥ FINISHING_LEAD earlier (the outgoing speaker finishing while the other came in).
 * `words` should already be bleed-guarded the lint's way (detectContinuers filters them
 * with clearsGuard). Cutting either shape chops a word off a real turn. Pure — exported
 * for tests.
 */
export function isTurnBurst(words: TrackWord[], burst: { startTime: number; endTime: number }): boolean {
  const ws = words.map((w) => ({ t: w.startTime, e: w.endTime }));
  const { start, end } = turnReach(ws, burst.startTime, burst.endTime);
  return end - burst.endTime >= TAKEOVER_EXT || burst.startTime - start >= FINISHING_LEAD;
}

/**
 * Detect continuers via energy analysis.
 *
 * Finds ALL short audio bursts on each track, then uses the energy-based
 * floor model to keep only those where the other speaker clearly dominates.
 *
 * Its own detector, independent of the tau-continuer lint rows: the lint's 2026-12-03
 * turn-based reclassification (content interjections are continuer ROWS now, for the
 * FST listen-through) does not reach this batch — it still removes only short
 * (≤ FLOAT_MAX_DURATION) bursts under a dominant floor holder. The one change is a
 * narrowing: a burst that is part of a real turn (isTurnBurst) is never removed;
 * `onTurnSkip` reports each one.
 */
export function detectContinuers(
  trackAlignments: TrackAlignment[],
  trackEnergies: Map<string, { rms: Float64Array; hz: number }>,
  onTurnSkip?: (c: Continuer) => void,
  /** Every track's level as it plays against the given track's clock (rmsAsPlayedOn) —
   *  the track itself unchanged. Who holds the floor at a burst is a question about what
   *  plays TOGETHER; without this the tracks are compared at the same recording instant,
   *  which is only right while no spread has offset them. */
  energiesOn?: (mediaRefId: string) => Map<string, { rms: Float64Array; hz: number }>,
): Continuer[] {
  if (!trackEnergies || trackEnergies.size === 0) return [];

  const speechLevels = computeSpeechLevels(trackAlignments, trackEnergies);
  const continuers: Continuer[] = [];

  for (const track of trackAlignments) {
    const energy = trackEnergies.get(track.mediaRefId);
    if (!energy) continue;

    const together = energiesOn?.(track.mediaRefId) ?? trackEnergies;
    const bursts = findEnergyBursts(energy);
    // turn shape reads only words that pass the lint's bleed guard (this track's noise floor)
    const floor = { ...energy, threshold: trackSnapThreshold(energy.rms) };
    const turnWords = track.words.filter((w) => clearsGuard(floor, asTrack(w.startTime), asTrack(w.endTime))); // a track's own words: track time

    for (const burst of bursts) {
      const midpoint = (burst.startTime + burst.endTime) / 2;
      const floorHolder = getFloorHolderByEnergy(trackAlignments, together, speechLevels, midpoint);

      if (floorHolder && floorHolder !== track.speakerId) {
        // Look up transcribed text if any words overlap this burst
        const text = track.words
          .filter(w => w.startTime >= burst.startTime - 0.1 && w.endTime <= burst.endTime + 0.1)
          .map(w => w.text)
          .join(" ");

        const c: Continuer = {
          mediaRefId: track.mediaRefId,
          speakerId: track.speakerId,
          startTime: burst.startTime,
          endTime: burst.endTime,
          text: text || "",
        };
        if (isTurnBurst(turnWords, burst)) {
          onTurnSkip?.(c); // a floor switch — never cut a word off a real turn
          continue;
        }
        continuers.push(c);
      }
    }
  }

  return continuers;
}
