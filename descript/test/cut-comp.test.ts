/**
 * cut-comp.test.ts — which compositions count as cut (lib/cut-comp.ts).
 */
import { describe, it, expect } from "vitest";
import { isCutComp } from "../lib/cut-comp";
import { asRef } from "../lib/clock-types";
import type { Tau } from "../lib/types";

const text = { string: "x", attributes: [] };
const clips = (n: number): Tau[] =>
  Array.from({ length: n }, (_, i) => ({ id: `t${i}`, text, audioSegment: { mediaRefId: "R", offset: asRef(i), duration: 1 } }));

describe("isCutComp", () => {
  it("is false below four audio clips", () => {
    expect(isCutComp([])).toBe(false);
    expect(isCutComp(clips(1))).toBe(false);
    expect(isCutComp(clips(3))).toBe(false);
  });

  it("is true at four and above", () => {
    expect(isCutComp(clips(4))).toBe(true);
    expect(isCutComp(clips(5))).toBe(true);
  });

  it("does not count clips without media", () => {
    const noSegment: Tau = { id: "script", text };
    const noRef: Tau = { id: "spacer", text, audioSegment: { offset: asRef(0), duration: 1 } };
    expect(isCutComp([...clips(3), noSegment, noRef])).toBe(false);
    expect(isCutComp([...clips(4), noSegment, noRef])).toBe(true);
  });
});
