/**
 * client-aud-rearm.test.ts — the ⌘Z audition-symmetry diff (client/aud-rearm.ts).
 *
 * The trickiest logic in the audition feature: after an undo/redo, the client re-arms the
 * audition range around what CHANGED by diffing kept comp intervals + refClips lane spans
 * before vs after the refresh (the server's undo stack holds doc snapshots, not edit
 * records, so it can't say). The Playwright specs cover it end-to-end at ~90s a pass; these
 * exercise the interval arithmetic and span mapping directly on synthetic layouts.
 */
import { asComp, asRef, asSeq } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { keptIvs, clipIvs, subIvs, rearmSpan, type SrcIv, type LaneClips } from "../client/aud-rearm.js";
import type { SrcCompSeg } from "../lib/fst/layout.js";

// a kept comp segment: [s0,s1] of source `ref` landing at comp [o0,o1]
const kept = (ref: string, s0: number, s1: number, o0: number): SrcCompSeg =>
  ({ type: "kept", sourceId: ref, sourceStart: asRef(s0), sourceEnd: asRef(s1), outStart: asComp(o0), outEnd: asComp(o0 + (s1 - s0)) });
const iv = (id: string, s0: number, s1: number, ref = id): SrcIv => ({ id, ref, s0: asRef(s0), s1: asRef(s1) });

describe("subIvs — per-id interval subtraction", () => {
  it("removes an exact overlap and keeps disjoint intervals", () => {
    const out = subIvs([iv("a", 0, 10)], [iv("a", 2, 4)]);
    expect(out).toEqual([iv("a", 0, 2), iv("a", 4, 10)]);
  });
  it("subtracts only within the same id — other lanes/refs pass through", () => {
    const out = subIvs([iv("a", 0, 10), iv("b", 0, 10)], [iv("a", 0, 10)]);
    expect(out).toEqual([iv("b", 0, 10)]);
  });
  it("drops sub-10ms slivers (float noise from the re-derive, not real change)", () => {
    expect(subIvs([iv("a", 0, 10)], [iv("a", 0.004, 10)])).toEqual([]);
    expect(subIvs([iv("a", 0, 10)], [iv("a", 0, 9.995)])).toEqual([]);
  });
});

describe("keptIvs / clipIvs — the two interval extractions", () => {
  it("keptIvs takes only kept segments with source coords", () => {
    const segs: SrcCompSeg[] = [kept("a", 0, 5, 0), { type: "removed", sourceId: "a", sourceStart: asRef(5), sourceEnd: asRef(7) }, kept("a", 7, 9, 5)];
    expect(keptIvs(segs)).toEqual([iv("a", 0, 5), iv("a", 7, 9)]);
  });
  it("clipIvs keys per (ref, lane) so overlapping lanes cannot cancel in the diff", () => {
    const rc: LaneClips = { a: [[[asSeq(0), asSeq(5)]], [[asSeq(0), asSeq(5)]]] };
    expect(clipIvs(rc)).toEqual([iv("a#0", 0, 5, "a"), iv("a#1", 0, 5, "a")]);
  });
});

describe("rearmSpan — undo/redo → the re-arm range on the AFTER view", () => {
  // baseline comp: a[0..10] kept whole at comp 0..10
  const whole = [kept("a", 0, 10, 0)];
  // after a cut of a[4..6]: two kept pieces, comp 0..4 and 4..8
  const cut = [kept("a", 0, 4, 0), kept("a", 4 + 2, 10, 4)];
  const noClips: LaneClips = {};

  it("undo of a cut arms the restored material's comp extent", () => {
    const span = rearmSpan(whole, noClips, cut, noClips);
    expect(span).not.toBeNull();
    const [c0, c1] = span!;
    // a[4..6] restored → comp 4..6 (± the 5ms endpoint insets)
    expect(c0).toBeCloseTo(4, 1);
    expect(c1).toBeCloseTo(6, 1);
  });

  it("redo of a cut (removed-only) arms the splice point", () => {
    const span = rearmSpan(cut, noClips, whole, noClips);
    expect(span).not.toBeNull();
    const [c0, c1] = span!;
    // a[4..6] re-removed → its midpoint maps to the splice at comp 4 (a point range)
    expect(c0).toBeCloseTo(4, 5);
    expect(c1).toBeCloseTo(4, 5);
  });

  it("undo of a redact arms via the refClips lane diff while the comp layout stands still", () => {
    // length-preserving: segs identical; lane 0 of ref a was split [0,4]+[6,10], undo merges it back
    const before: LaneClips = { a: [[[asSeq(0), asSeq(4)], [asSeq(6), asSeq(10)]]] };
    const after: LaneClips = { a: [[[asSeq(0), asSeq(10)]]] };
    const span = rearmSpan(whole, after, whole, before);
    expect(span).not.toBeNull();
    const [c0, c1] = span!;
    expect(c0).toBeCloseTo(4, 1);
    expect(c1).toBeCloseTo(6, 1);
  });

  it("returns null when the change maps to nothing in the displayed comp (foreign-comp undo)", () => {
    // ref b's lane changed (a redo re-silenced b[4..6]) but this comp keeps no material of b
    // — the splice-point mapping finds nothing, so the armed range is left alone
    const before: LaneClips = { b: [[[asSeq(0), asSeq(10)]]] };
    const after: LaneClips = { b: [[[asSeq(0), asSeq(4)], [asSeq(6), asSeq(10)]]] };
    expect(rearmSpan(whole, after, whole, before)).toBeNull();
  });

  it("identical before/after → null (keep whatever range is armed)", () => {
    const clips: LaneClips = { a: [[[asSeq(0), asSeq(10)]]] };
    expect(rearmSpan(whole, clips, whole, clips)).toBeNull();
  });
});
