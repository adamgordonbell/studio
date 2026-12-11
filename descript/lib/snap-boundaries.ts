/**
 * snap-boundaries.ts — the raw-RMS edge fallback for build's cut placement.
 *
 * The canonical edge/silence truth now lives in the per-track LABEL file
 * (python/tile.py v5 → `.labels/`, read via lib/labels.ts): corrected word
 * anchors plus per-edge floor-margin (startDb/endDb) and neighbour-tile kind
 * (startKind/endKind). Build, the lints, and the viewer all read THAT one file,
 * so there's a single implementation of "where a word begins/ends and whether
 * its edge is free."
 *
 * What stays here is only the fallback the build still needs when a kept word
 * has no labeling anchor (a word the tiler couldn't place / a track with no
 * labeling): a direct RMS trough walk from the raw alignment mark to the silence
 * edge. This is "check the RMS when we have to," NOT a reimplementation of the
 * tiling — there are no five-post WordBounds / dB / kind derivation here anymore
 * (that moved to tile.py).
 *
 * Structural `Env` type (rms/hz/threshold) — depends on neither build/ nor
 * audio/, so both can import it without crossing a concern boundary.
 */

export type Env = { rms: Float64Array; hz: number; threshold: number };

// How far the trough search may run from a content edge (build's SNAP_MAX).
const REACH = 0.3;
// Cross the imprecise alignment mark by this to catch the true onset/offset.
const SLACK = 0.05;

/**
 * START cut post: from a word's onset, walk BACK to the silence edge nearest the
 * word — the last sub-threshold sample before the rise — bounded by REACH. No
 * silence in range (continuous speech) → the relative minimum, allowed to bleed
 * SLACK forward into the word (the onset may sit before the true valley).
 * Returns a source time.
 *
 * Seed on the RAW alignment onset: the refinement that strips a word's leading
 * attack can cut INSIDE the word — e.g. before the burst of a stop consonant.
 * The raw mark bounds the full word; the trough-walk then self-corrects to the
 * real silence.
 */
export function snapStartPost(e: Env, rawStart: number): number {
  const { rms, hz, threshold } = e;
  const i0 = Math.min(rms.length - 1, Math.round(rawStart * hz));
  const lo = Math.max(0, Math.round((rawStart - REACH) * hz));
  let i = i0;
  while (i > lo && rms[i] >= threshold) i--; // back to onset-silence edge
  if (rms[i] < threshold) return i / hz;
  const hi = Math.min(rms.length - 1, Math.round((rawStart + SLACK) * hz));
  let m = lo;
  for (let j = lo; j <= hi; j++) if (rms[j] < rms[m]) m = j;
  return m / hz;
}

/**
 * END cut post: from a word's offset, walk FORWARD to where the speaker drops
 * below threshold (the word's trailing edge), bounded by REACH. No silence in
 * range → relative minimum (allowed to bleed SLACK back into the word). Returns
 * a source time. The cross-track trailing carry (riding the other speaker's
 * bleed to its trough) stays a separate, combined-signal pass in the build —
 * this is the per-track edge only.
 *
 * Seed on the RAW alignment offset so a trailing plosive release isn't clipped.
 */
export function snapEndPost(e: Env, rawEnd: number): number {
  const { rms, hz, threshold } = e;
  const i0 = Math.max(0, Math.round(rawEnd * hz));
  const hi = Math.min(rms.length - 1, Math.round((rawEnd + REACH) * hz));
  let i = i0;
  while (i < hi && rms[i] >= threshold) i++; // forward to word-end silence
  if (rms[i] < threshold) return i / hz;
  const lo = Math.max(0, Math.round((rawEnd - SLACK) * hz));
  let m = lo;
  for (let j = lo; j <= hi; j++) if (rms[j] < rms[m]) m = j;
  return m / hz;
}
