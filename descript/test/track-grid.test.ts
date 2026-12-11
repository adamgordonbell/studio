/** Spread cuts sit on the 0.1 s track grid, inside the same silence (lib/track-grid.ts). */
import { describe, expect, it } from "vitest";
import { phraseEdgeAnchor } from "../lib/spread-edits.js";
import { onGrid, TRACK_GRID } from "../lib/track-grid.js";
import { asTrack } from "../lib/clock-types.js";

const w = (t: number, e: number) => ({ t: asTrack(t), e: asTrack(e) });
const isGrid = (x: number) => Math.trunc(x * 10) === x * 10;

describe("track grid", () => {
  it("every grid value truncates to itself at 10 Hz", () => {
    for (let k = 0; k < 20000; k++) expect(Math.trunc((k / 10) * 10)).toBe(k);
    expect(TRACK_GRID).toBe(0.1);
  });
  it("onGrid cleans float noise and leaves an off-grid value alone", () => {
    expect(onGrid(5402.7 - 5398.3)).toBe(4.4);
    expect(onGrid(1.2345)).toBe(1.2345);
  });
  it("the cut after a phrase lands on the grid, in the silence, clear of both words", () => {
    const words = [w(10.03, 10.47), w(11.21, 11.6)];
    const at = phraseEdgeAnchor(words, [], asTrack(10.1), asTrack(10.3), 1, true);
    expect(isGrid(at)).toBe(true);
    expect(at).toBeGreaterThan(10.47);
    expect(at).toBeLessThan(11.21);
  });
  it("the cut before a phrase lands on the grid, in the silence", () => {
    const words = [w(10.03, 10.47), w(11.21, 11.6)];
    const at = phraseEdgeAnchor(words, [], asTrack(11.3), asTrack(11.5), -1, true);
    expect(isGrid(at)).toBe(true);
    expect(at).toBeGreaterThan(10.47);
    expect(at).toBeLessThan(11.21);
  });
  it("a short silence: the cut still never lands in a word", () => {
    const tight = [w(10.03, 10.41), w(10.99, 11.4)];
    const at = phraseEdgeAnchor(tight, [], asTrack(10.1), asTrack(10.3), 1, true);
    expect(tight.some((x) => at > x.t && at < x.e)).toBe(false);
  });
});
