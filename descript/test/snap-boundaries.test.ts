import { describe, it, expect } from "vitest";
import { snapEndPost, snapStartPost, type Env } from "../lib/snap-boundaries.js";

const HZ = 100;
const THR = 0.05;

/** Build a synthetic energy track: `voiced` spans (seconds) are loud, the rest is
 *  the silence floor. hz=100 → 10ms buckets. */
function makeEnv(voiced: [number, number][], dur = 3): Env {
  const n = Math.round(dur * HZ);
  const rms = new Float64Array(n).fill(0.001); // sub-threshold floor
  for (const [s, e] of voiced) for (let i = Math.round(s * HZ); i < Math.round(e * HZ); i++) rms[i] = 0.5;
  return { rms, hz: HZ, threshold: THR };
}

// The raw-RMS fallback the build uses only when a kept word has no labeling
// anchor: walk from the raw alignment mark to the adjacent silence edge.
describe("snap fallback (raw RMS trough walk)", () => {
  it("END: walks forward through the word to its trailing silence edge", () => {
    const e = makeEnv([[1.0, 1.2], [1.2, 1.4]]); // word runs 1.2→1.4, silence after
    expect(snapEndPost(e, 1.2)).toBeCloseTo(1.4, 5);
  });

  it("END: already at a silence edge stays put (does not run into the next word)", () => {
    const e = makeEnv([[1.0, 1.2], [1.4, 1.6]]); // pause right after 1.2
    const s = snapEndPost(e, 1.2);
    expect(s).toBeCloseTo(1.2, 5);
    expect(s).toBeLessThan(1.6);
  });

  it("START: walks back over the word to its leading silence edge", () => {
    const e = makeEnv([[1.0, 1.2], [1.2, 1.4]]); // silence before 1.0
    expect(snapStartPost(e, 1.2)).toBeCloseTo(0.99, 5);
  });

  it("START: a real pause before the word stops the back-walk at the word's onset", () => {
    const e = makeEnv([[0.6, 0.8], [1.2, 1.4]]); // gap 0.8→1.2 before the word
    const s = snapStartPost(e, 1.2);
    expect(s).toBeCloseTo(1.19, 5);
    expect(s).toBeGreaterThan(0.8);
  });
});
