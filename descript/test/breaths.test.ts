/** A breath in a pause: at -30 dB under the voice it is part of the pause and stays whole, at -20 it splits it. */
import { describe, expect, it } from "vitest";
import { makeTau } from "../lib/doc-helpers.js";
import { asRef } from "../lib/clock-types.js";
import { FRONT_PAD, BACK_PAD, planSilence, removedBy } from "../lib/audio/silence-plan.js";
import { BREATH_PAD } from "../lib/audio/breaths.js";
import { mulberry32 } from "./fst-commit-fuzz-util.js";

const HZ = 100, REF = "rec", VOICE = -16;
/** 20 s of voice with a pause from 8 to `end`, and a breath of 0.4 s in it. */
function planned(breathDb: number | undefined, { at = 9, end = 11, keepBreaths = true } = {}) {
  const r = mulberry32(3);
  const db = (t: number): number => (t < 8 || t >= end ? VOICE - 4 + r() * 4 : breathDb !== undefined && t >= at && t < at + 0.4 ? VOICE + breathDb : VOICE - 48 + r() * 3);
  const rms = Float64Array.from({ length: 20 * HZ }, (_, i) => 10 ** (db((i + 0.5) / HZ) / 20));
  const taus = [Object.assign(makeTau({ text: "words\n", mediaRefId: REF, offset: asRef(0), duration: 20 }), { id: "a" })];
  const p = planSilence(taus, new Map([[REF, { rms, hz: HZ }]]), new Map(), { keepBreaths });
  return { pauses: p.regions.map((x) => x.duration), cuts: removedBy(p, taus).map((c) => [c.s0, c.s1]) };
}
const near = (a: number[][], b: number[][]): void => {
  expect(a.length).toBe(b.length);
  a.flat().forEach((x, i) => expect(x).toBeCloseTo(b.flat()[i], 1));
};

describe("a breath in a pause", () => {
  it("quiet: the pause is as long as it is with the breath in it, and the cuts go round the breath", () => {
    const { pauses, cuts } = planned(-30);
    expect(pauses).toHaveLength(1);
    expect(pauses[0]).toBeCloseTo(3, 1);
    near(cuts, [[8 + FRONT_PAD, 9 - BREATH_PAD], [9.4 + BREATH_PAD, 11 - BACK_PAD]]);
  });
  it("loud: it is a sound, with a pause before it and one after it", () => {
    const { pauses, cuts } = planned(-20);
    expect(pauses.map((x) => Math.round(x * 10) / 10)).toEqual([1, 1.6]);
    near(cuts, [[8 + FRONT_PAD, 9 - BACK_PAD], [9.4 + FRONT_PAD, 11 - BACK_PAD]]);
  });
  it("a loud one that leaves no long pause on either side: nothing is listed", () => {
    expect(planned(-20, { at: 8.4, end: 9.5 })).toEqual({ pauses: [], cuts: [] });
    expect(planned(-30, { at: 8.4, end: 9.5 }).pauses).toHaveLength(1);
  });
  it("without the option a pause is cut as it always was, breath or not", () => {
    for (const b of [undefined, -20, -30]) near(planned(b, { keepBreaths: false }).cuts, [[8 + FRONT_PAD, 11 - BACK_PAD]]);
  });
});
