import { describe, expect, it } from "vitest";
import { seeded } from "../src/compositor/seeded";

/** mulberry32 with its state kept unsigned */
function unsignedState(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** mulberry32 with its state kept signed */
function signedState(seed: number): () => number {
  let s = seed | 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const draws = (r: () => number, n = 200) => Array.from({ length: n }, r);

describe("seeded", () => {
  it("draws what mulberry32 does, with its state signed or unsigned, whatever the seed", () => {
    // a script can write any number as a collage's seed=
    const seeds = [0, -0, 0.5, 7.9, -7.9, 1e12 + 0.25, NaN, Infinity, -Infinity];
    for (const edge of [2 ** 31, 2 ** 32, 2 ** 33]) for (const d of [-1, 0, 1]) seeds.push(edge + d, -edge + d);
    for (let i = 1; i <= 1000; i++) seeds.push(i, -i, (i * 2654435761) % 2 ** 32);
    const differ = seeds.filter((seed) => {
      const got = draws(seeded(seed)).join();
      return got !== draws(unsignedState(seed)).join() || got !== draws(signedState(seed)).join();
    });
    expect(differ).toEqual([]);
  });

  it("stays in [0, 1) and differs from seed to seed", () => {
    const a = draws(seeded(7));
    expect(a.every((x) => x >= 0 && x < 1)).toBe(true);
    expect(a).not.toEqual(draws(seeded(8)));
  });
});
