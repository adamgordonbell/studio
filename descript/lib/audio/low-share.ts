/**
 * low-share.ts — how much of a piece of music is bass.
 *
 *   in      samples
 *   out     the part of their energy that is under LOW_HZ, 0 to 1
 *   not     what counts as bass-heavy (lib/fst/music-limits.ts)
 */

/** Hz — the lowest two octaves and a half of a bass are under it; a voice, a guitar and keys are mostly over it. */
const LOW_HZ = 200;

/** Of several stretches, all of them together. */
export function lowShare(stretches: readonly Float32Array[], sr: number): number {
  const k = 1 - Math.exp((-2 * Math.PI * LOW_HZ) / sr);
  let low = 0, all = 0;
  for (const pcm of stretches) {
    let a = 0, b = 0;
    for (const x of pcm) { a += k * (x - a); b += k * (a - b); low += b * b; all += x * x; }
  }
  return all > 0 ? low / all : 0;
}
