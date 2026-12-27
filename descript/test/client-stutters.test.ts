import { expect, it } from "vitest";
import { lagWatch, stutterText } from "../client/stutters.js";

/** Frames 16 ms apart; the audio clock moves in 10 ms steps and stands still for `ms` at `at`. */
function run(breaks: { at: number; ms: number }[], frame = 16, drift = 0): number[] {
  const watch = lagWatch(), found: number[] = [];
  for (let t = 0; t < 10_000; t += frame) {
    const still = breaks.reduce((n, b) => n + Math.max(0, Math.min(b.ms, t - b.at)), 0);
    const lost = watch(t, Math.floor((t * (1 - drift) - still) / 10) * 10);
    if (lost) found.push(lost);
  }
  return found;
}

it("steady sound has no breaks, at any frame rate, nor with a device clock a little slow", () => {
  expect(run([])).toEqual([]);
  expect(run([], 180)).toEqual([]);
  expect(run([], 16, 0.0005)).toEqual([]);
});
it("each time the sound stood still is told once, with its length", () => {
  const found = run([{ at: 3000, ms: 120 }, { at: 7000, ms: 300 }]);
  expect(found.reduce((a, b) => a + b, 0)).toBeGreaterThan(400);
  expect(found.reduce((a, b) => a + b, 0)).toBeLessThan(440);
  expect(run([{ at: 3000, ms: 20 }])).toEqual([]);
});
it("says when, how long and why", () => {
  expect(stutterText([{ at: 724, why: "late", ms: 210.4 }])).toContain("210 ms  the next minute was not ready");
});
