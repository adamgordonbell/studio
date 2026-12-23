/**
 * tight-seam-in-comp.test.ts — where a tight seam sits in a composition (tightSeamInComp),
 * which decides whether FST shows it. Seam: A ends at 10.0, B starts at 10.1.
 */

import { describe, it, expect } from "vitest";
import { tightSeamInComp } from "../lib/lint/rules/tau-tight-seam";

const clip = (offset: number, end: number) => ({ audioSegment: { mediaRefId: "seq", offset, duration: end - offset } });

describe("tightSeamInComp", () => {
  it("through: one kept clip spans the seam with room — plays as recorded", () => {
    expect(tightSeamInComp([clip(5, 15)], 10.0, 0.1)).toBe("through");
  });
  it("absent: the comp doesn't play that stretch", () => {
    expect(tightSeamInComp([clip(0, 5), clip(20, 30)], 10.0, 0.1)).toBe("absent");
  });
  it("clean-cut: only A plays and the cut lands in the gap", () => {
    expect(tightSeamInComp([clip(5, 10.05), clip(20, 30)], 10.0, 0.1)).toBe("clean-cut");
  });
  it("grabs: only A plays and its clip runs into B's onset", () => {
    expect(tightSeamInComp([clip(5, 10.3), clip(20, 30)], 10.0, 0.1)).toBe("grabs");
  });
  it("grabs: only B plays and its clip starts inside A's tail", () => {
    expect(tightSeamInComp([clip(0, 3), clip(9.8, 15)], 10.0, 0.1)).toBe("grabs");
  });
  it("a clip nobody hears grabs nothing", () => {
    const grab = clip(5, 10.3);
    expect(tightSeamInComp([{ ...grab, isBlocked: true }], 10.0, 0.1)).toBe("absent");
    expect(tightSeamInComp([{ audioSegment: { ...grab.audioSegment, gain: 0 } }], 10.0, 0.1)).toBe("absent");
  });
  it("near-cut: both play but an edit sits beside the seam", () => {
    expect(tightSeamInComp([clip(5, 10.05), clip(10.05, 15)].map((c, i) => i ? { audioSegment: { ...c.audioSegment, offset: 10.08 } } : c), 10.0, 0.1)).toBe("near-cut");
  });
});
