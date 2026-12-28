/**
 * heard-pauses.ts — every pause of a composition, near enough as a speech detector hears them, by level alone.
 *
 *   in      a composition's clips, how loud each recording is, the recordings' words
 *   out     each stretch where nobody talks, LEAST_S and longer
 *   owns    how far under the voice is not talk, and how short a sound does not end a pause
 *   not     which pauses to count (pace.ts), which to trim (silence-plan.ts, whose bar is higher)
 *
 * It was a fixed −50 dB. On audio with its room left in, the breaths and the small sounds of a mouth go over that and
 * cut every long pause in pieces: one episode read 0.02 a minute where a speech detector on the same file has 0.65.
 */
import type { SilentRegion, Tau } from "../types.js";
import type { EnergyMap } from "./audio-energy.js";
import { kthSmallest } from "./order-stat.js";
import { findSilentRegions, outsidePauses, renderAudio } from "./render.js";
import { silencesBetweenWords, type WordTimingMap } from "./trim-silence.js";

/** under the local voice: 30 dB */
const UNDER = 10 ** (-30 / 20);
/** s — a sound this short does not end a pause */
const BLIP_S = 0.1;
const LEAST_S = 0.1;
/** s — the voice's level is read a block at a time, from two blocks before to two after (as audio/room.ts does) */
const BLOCK_S = 5;

export function heardPauses(taus: Tau[], mix: EnergyMap, words: WordTimingMap): SilentRegion[] {
  const audio = renderAudio(taus, mix), { samples, sampleRate: hz } = audio, block = BLOCK_S * hz;
  const bar = new Float64Array(samples.length);
  for (let i = 0; i < samples.length; i += block) {
    const near = Float64Array.from(samples.subarray(Math.max(0, i - 2 * block), i + 3 * block));
    bar.fill(kthSmallest(near, near.length, Math.floor(near.length * 0.9)) * UNDER, i, i + block);
  }
  const level = Float64Array.from(samples);
  for (let i = 0; i < level.length; i++) {
    if (level[i] < bar[i]) continue;
    let j = i;
    while (j < level.length && level[j] >= bar[j]) j++;
    if (j - i <= BLIP_S * hz) level.fill(0, i, j);
    i = j;
  }
  return silencesBetweenWords(outsidePauses(findSilentRegions({ ...audio, samples: level }, bar, LEAST_S), taus, LEAST_S), taus, words);
}
