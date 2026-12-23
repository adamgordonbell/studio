/**
 * client-seam.test.ts — where the post-cut reseat lands.
 *
 * The bug this guards: the splice used to be computed PRE-edit from `clip.outStart`, a comp
 * coordinate read off segments the cut path itself declares stale mid-burst. Cut one filler
 * and it is right; cut a run of them with F8/x and every reseat after the first is off by the
 * total duration removed to its left, so the view frames the wrong word. The document is
 * correct either way — only the view is wrong — so no edit-correctness test can catch it.
 */

import { asComp, asRef } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { seamCompForCut, type SeamSeg } from "../lib/fst/cut-seam.js";

/** A kept clip. Comp span is [outStart,outEnd), source span [sourceStart,sourceEnd). */
const clip = (sourceStart: number, sourceEnd: number, outStart: number, sourceId = "adam"): SeamSeg => ({
  type: "kept",
  sourceId,
  sourceStart: asRef(sourceStart),
  sourceEnd: asRef(sourceEnd),
  outStart: asComp(outStart),
  outEnd: asComp(outStart + (sourceEnd - sourceStart)),
});

describe("seamCompForCut", () => {
  it("returns the out edge of the piece left of the cut", () => {
    // One clip src [10,20) at comp [100,110); cut [14,15) → left piece src [10,14) ends at comp 104.
    const after = [clip(10, 14, 100), clip(15, 20, 104)];
    expect(seamCompForCut(after, 14, 15, "adam")).toBe(104);
  });

  it("uses the right piece when the cut took the clip's head", () => {
    // Cut [10,11) off the front: no left piece survives, and the splice is the remainder's start.
    const after = [clip(11, 20, 100)];
    expect(seamCompForCut(after, 10, 11, "adam")).toBe(100);
  });

  it("is correct for the SECOND cut of a burst — the case that regressed", () => {
    // Start: one clip src [0,100) at comp [0,100).
    // Cut A removes src [10,12) → comp shrinks by 2, everything right of it slides LEFT by 2.
    // Cut B then removes src [50,51). Its true splice is comp 48 (50 - 2 already removed).
    // Pre-edit arithmetic off stale segs would have said 50: outStart 0 + (50 - 0).
    const afterBoth = [clip(0, 10, 0), clip(12, 50, 10), clip(51, 100, 48)];
    expect(seamCompForCut(afterBoth, 50, 51, "adam")).toBe(48);
  });

  it("stays correct as removals accumulate across a longer burst", () => {
    // Three earlier cuts removed 2 + 1 + 3 = 6s to the left of src 80.
    const after = [clip(0, 10, 0), clip(12, 30, 10), clip(31, 60, 28), clip(63, 80, 57), clip(81, 100, 74)];
    expect(seamCompForCut(after, 80, 81, "adam")).toBe(74);
  });

  it("does not cross tracks on a coincidentally equal source edge", () => {
    // Both speakers' source clocks run independently, so don's clip can end at exactly 14 too.
    // Scoping by sourceId is what stops the reseat jumping to the other speaker's comp position.
    const after = [clip(10, 14, 900, "don"), clip(10, 14, 100, "adam"), clip(15, 20, 104, "adam")];
    expect(seamCompForCut(after, 14, 15, "adam")).toBe(104);
    expect(seamCompForCut(after, 14, 15, "don")).toBe(904);
  });

  it("ignores clips that are not kept", () => {
    const after = [{ ...clip(10, 14, 100), type: "gap" }, clip(10, 14, 200), clip(15, 20, 204)];
    expect(seamCompForCut(after, 14, 15, "adam")).toBe(204);
  });

  it("tolerates float drift on the edge match", () => {
    const after = [clip(10, 14.0000000001, 100), clip(15, 20, 104)];
    expect(seamCompForCut(after, 14, 15, "adam")).toBeCloseTo(104, 6);
  });

  it("returns null rather than guessing when neither side is present", () => {
    // The refresh has not landed, or a later edit removed the clip outright. Reseating to a
    // wrong place is worse than leaving the view alone, so the caller must get null.
    expect(seamCompForCut([clip(0, 5, 0)], 40, 41, "adam")).toBeNull();
    expect(seamCompForCut([], 40, 41, "adam")).toBeNull();
  });

  it("falls back to matching any track when no sourceId is known", () => {
    // doFillerCut can fail to find the clip in stale segs; the cut still applies (the server
    // re-resolves by span), so the reseat should still work rather than refuse.
    const after = [clip(10, 14, 100, "adam"), clip(15, 20, 104, "adam")];
    expect(seamCompForCut(after, 14, 15, undefined)).toBe(104);
  });
});
