/**
 * breaths.ts — the breaths in a pause.
 *
 *   in      a rendered composition's level, and the silent regions found in it
 *   out     each breath with a place in a region: where it is, and whether it is loud
 *   owns    what counts as a breath, and from how loud on it is a sound of its own
 *   not     what a trim then does (silence-plan.ts, trim-silence.ts)
 *
 * The bar for silence is 10 dB under the local voice, so nearly every breath is under it and a trim that cuts the
 * middle of a pause cuts through the breath or takes it away. A breath LOUD_BREATH_DB or more under the voice
 * is a part of the pause: it stays whole, and the quiet on its two sides is what gets shorter. A louder one is
 * heard as a sound: the pause ends at it and another begins after it.
 */
import type { RenderedAudio, SilentRegion } from "../types.js";
import { dbFromAmp } from "../energy-db.js";

/** dB under the local voice — a breath over this is a sound of its own. */
export const LOUD_BREATH_DB = -25;
/** dB over the quiet of its region — less is the room's own unevenness. */
const OVER_QUIET_DB = 8;
/** dB under the voice — nobody hears a breath below this. */
const HEARD_DB = -55;
/** s — a shorter sound is a click or a lip, not a breath. */
const MIN_BREATH_S = 0.1;
/** s — either side of the region, for the level of the voice near it (as for the bar, audio-energy.ts). */
const VOICE_S = 8;
/** s — kept on each side of a breath, so that a cut does not sit on its start or its tail. */
export const BREATH_PAD = 0.05;

export interface Breath { start: number; end: number; loud: boolean }

const at = (sorted: number[], p: number): number => sorted[Math.floor(sorted.length * p)];

/** The breaths in one silent region. Sound that touches an end of it is the word there, starting or dying away. */
export function breathsIn({ samples, sampleRate: hz }: RenderedAudio, region: SilentRegion): Breath[] {
  const i0 = Math.round(region.start * hz), i1 = Math.min(samples.length, Math.round(region.end * hz));
  const near = [...samples.subarray(Math.max(0, i0 - VOICE_S * hz), i1 + VOICE_S * hz)].filter((x) => x > 0).sort((a, b) => a - b);
  if (near.length === 0) return [];
  const voice = dbFromAmp(at(near, 0.9));
  // over 5 frames, or a breath's own flutter makes several of it
  const level = Array.from({ length: Math.max(0, i1 - i0) }, (_, k) => {
    const w = samples.subarray(Math.max(i0, i0 + k - 2), Math.min(i1, i0 + k + 3));
    return dbFromAmp(Math.sqrt(w.reduce((s, x) => s + x * x, 0) / w.length)) - voice;
  });
  if (level.length === 0) return [];
  const bar = Math.max(HEARD_DB, at([...level].sort((a, b) => a - b), 0.3) + OVER_QUIET_DB);
  const out: Breath[] = [];
  for (let i = 0; i < level.length; i++) {
    if (level[i] < bar) continue;
    let j = i, top = -Infinity;
    for (; j < level.length && level[j] >= bar; j++) top = Math.max(top, level[j]);
    if (i > 0 && j < level.length && (j - i) / hz >= MIN_BREATH_S) out.push({ start: (i0 + i) / hz, end: (i0 + j) / hz, loud: top > LOUD_BREATH_DB });
    i = j;
  }
  return out;
}

/** A stretch without these pieces of it: what is left before, between and after them. */
export function without<T extends { start: number; end: number }>(span: T, pieces: { start: number; end: number }[]): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let from = span.start;
  for (const p of [...pieces, { start: span.end, end: span.end }]) {
    if (p.start > from) out.push({ start: from, end: Math.min(p.start, span.end) });
    from = Math.max(from, p.end);
  }
  return out;
}
