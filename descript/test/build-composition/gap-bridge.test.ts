/**
 * Gap bridge — dominated cross-talk fragments placed as the gap between their
 * placed draft neighbours. Fixtures are the real ep124 (project 124, draft1)
 * cases: each fragment's words were dropped from the combined sequence by the
 * cross-speaker dedup, so the cascade returned NONE, and two of them ("making",
 * "it's one-to-one") were cut out of the audio because the gap between the
 * neighbours fell out of the composition.
 */

import { asRef } from "../../lib/clock-types.js";
import type { RefT } from "../../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { bridgeDominatedFragment, MAX_BRIDGE_GAP_S } from "../../lib/build/gap-bridge";
import type { AlignmentWord } from "../../lib/types";

const w = (word: string, startTime: number, endTime: number): AlignmentWord<RefT> => ({ word, startTime: asRef(startTime), endTime: asRef(endTime) });
const span = (startTime: number, endTime: number) => ({ startTime: asRef(startTime), endTime: asRef(endTime) });

function expectGap(r: ReturnType<typeof bridgeDominatedFragment>, start: number, end: number) {
  expect(r?.kind).toBe("gap");
  if (r?.kind !== "gap") return;
  expect(r.match.startTime).toBeCloseTo(start, 3);
  expect(r.match.endTime).toBeCloseTo(end, 3);
}

describe("bridgeDominatedFragment — ep124 cases", () => {
  it("Don's 'Oh.' between Adam's 'get you to bet' and 'First.'", () => {
    const don = [w("Oh", 449.73, 449.84), w("sure", 450.26, 450.63), w("Yeah", 450.63, 450.82)];
    expectGap(bridgeDominatedFragment("Oh.", don, span(446.784, 449.728), span(449.844, 450.214)), 449.728, 449.844);
  });

  it("Adam's 'Making.\"' — the tail of his sentence under Don's 'Yeah'", () => {
    const adam = [w("pattern", 1006.82, 1007.22), w("that", 1007.24, 1007.36), w("he's", 1007.36, 1007.47), w("making", 1007.5, 1007.89)];
    expectGap(bridgeDominatedFragment('Making."', adam, span(983.104, 1007.47), span(1007.89, 1011.1)), 1007.47, 1007.89);
  });

  it("Don's 'One-to-one.' — Descript glued it into one token", () => {
    const don = [w("Yeah", 4116.56, 4116.69), w("it's", 4116.94, 4117.03), w("onetoone", 4117.03, 4117.48)];
    expectGap(bridgeDominatedFragment("One to one.", don, span(4103.142, 4116.302), span(4117.542, 4129.454)), 4116.302, 4117.542);
  });

  it("Adam's 'Purposes.' under Don's 'doesn't have to be a true random'", () => {
    const adam = [w("enough", 7413.06, 7413.25), w("for", 7413.26, 7413.36), w("your", 7413.36, 7413.48), w("purposes", 7413.5, 7413.74)];
    expectGap(bridgeDominatedFragment("Purposes.", adam, span(7411.904, 7413.484), span(7413.744, 7445.584)), 7413.484, 7413.744);
  });
});

describe("bridgeDominatedFragment — guards", () => {
  const adam = [w("making", 1007.5, 1007.89)];

  it("refuses a gap longer than MAX_BRIDGE_GAP_S", () => {
    const next = span(1007.47 + MAX_BRIDGE_GAP_S + 0.1, 1012);
    expect(bridgeDominatedFragment("making", adam, span(1000, 1007.47), next)).toBeNull();
  });

  it("refuses when the fragment isn't in the speaker's raw words", () => {
    expect(bridgeDominatedFragment("purposes", adam, span(1000, 1007.47), span(1007.89, 1011))).toBeNull();
  });

  it("never returns a span wider than the gap (can't annex a neighbour's time)", () => {
    const r = bridgeDominatedFragment("making", adam, span(1000, 1007.6), span(1007.7, 1011));
    expectGap(r, 1007.6, 1007.7);
  });

  it("reports 'covered' when the neighbours touch and the fragment plays inside them", () => {
    const don = [w("Oh", 449.73, 449.84)];
    const r = bridgeDominatedFragment("Oh.", don, span(446.8, 449.85), span(449.85, 450.2));
    expect(r?.kind).toBe("covered");
  });

  it("places nothing when the fragment is entirely outside the gap", () => {
    const early = [w("making", 1005.0, 1005.3)];
    expect(bridgeDominatedFragment("making", early, span(1006.0, 1007.47), span(1007.89, 1011))).toBeNull();
  });
});
