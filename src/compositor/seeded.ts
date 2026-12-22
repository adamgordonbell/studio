// Random numbers that are the same every time, for motion and layout that vary but must not change between frames,
// renders or engines. Pure: no React, no Remotion.

/**
 * A generator (mulberry32) of numbers in [0, 1), the same sequence for the same seed. The seed is taken as a 32-bit
 * integer: a fraction is dropped, and seeds 2^32 apart are the same one.
 */
export function seeded(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
