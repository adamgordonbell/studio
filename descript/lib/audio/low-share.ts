/**
 * low-share.ts — how much of a piece of music is bass.
 *
 *   in      samples
 *   out     the part of their energy that is under LOW_HZ, 0 to 1
 *   not     what counts as bass-heavy (lib/fst/music-limits.ts)
 */

/** Hz — a bass is mostly under it; a voice, a guitar, keys and a marimba have more over it. */
const LOW_HZ = 250;
/** The two halves of a 4th order Butterworth low pass: 24 dB an octave, so that notes just over LOW_HZ do not count. */
const HALVES = [0.5412, 1.3066];

function lowPass(pcm: Float32Array, sr: number, q: number): Float32Array {
  const w = (2 * Math.PI * LOW_HZ) / sr, cos = Math.cos(w), alpha = Math.sin(w) / (2 * q), a0 = 1 + alpha;
  const b = (1 - cos) / 2 / a0, a1 = (-2 * cos) / a0, a2 = (1 - alpha) / a0, out = new Float32Array(pcm.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < pcm.length; i++) {
    const x = pcm[i], y = b * (x + 2 * x1 + x2) - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y; out[i] = y;
  }
  return out;
}
const energy = (pcm: Float32Array): number => { let e = 0; for (const x of pcm) e += x * x; return e; };

/** Of several stretches, all of them together. */
export function lowShare(stretches: readonly Float32Array[], sr: number): number {
  let low = 0, all = 0;
  for (const pcm of stretches) { all += energy(pcm); low += energy(HALVES.reduce((x, q) => lowPass(x, sr, q), pcm)); }
  return all > 0 ? low / all : 0;
}
