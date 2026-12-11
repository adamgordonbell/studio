/**
 * cli-history-grounding.test.ts — does a recorded CLI removal stay grounded to its
 * edit point after LATER edits land on top?
 *
 * The workflow: remove-silence (records rows) → more automated edits → hand edits →
 * on a listen-through you find ONE silence cut is wrong and want to revert just that
 * one, everything else intact. The row is anchored by the removed span's coordinates
 * on its ref clock and RE-LOCATED against the live doc (revertCutLane matches the
 * surrounding same-ref clips) — never a stored index. So a later edit ELSEWHERE leaves
 * it revertible; a later edit that consumes the exact gap greys it (never mis-reverts).
 */

import { asRef } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import { freshProject } from "./fst-commit-fuzz-util.js";
import { buildFillerCutEdit } from "../lib/fst/edits.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { computeRevert } from "../lib/fst/revert.js";
import type { ResolvedProject, Tau } from "../lib/types.js";

const compRenderedLen = (p: ResolvedProject, name: string): number => {
  const c = p.compositions.find((x) => x.composition.name === name)!;
  return c.composition.timeline.superTau.taus.reduce((s, t) => {
    const a = t.audioSegment;
    return s + (a?.duration ?? 0) / (a?.speed || 1);
  }, 0);
};

describe("CLI history rows stay grounded through later edits", () => {
  it("reverts one specific cut after another edit lands elsewhere", () => {
    const p0 = freshProject();
    const compName = p0.compositions[0].composition.name!;
    // A comp clip long enough to hold two disjoint interior cuts.
    const c0 = p0.compositions[0].composition.timeline.superTau.taus.find(
      (t: Tau) => t.audioSegment?.mediaRefId && (t.audioSegment.duration ?? 0) > 4,
    )!;
    const O = c0.audioSegment!.offset!;
    const X: [number, number] = [O + 0.5, O + 1.0]; // the "wrong" silence cut
    const Y: [number, number] = [O + 2.0, O + 2.5]; // a later, unrelated edit

    const L0 = compRenderedLen(p0, compName);

    // 1. The silence cut X — recorded as a History row.
    const editsX = buildFillerCutEdit(p0, { op: "cut", comp: compName, s0: asRef(X[0]), s1: asRef(X[1]) });
    const pX = applyEdits(p0, editsX);
    const [rowX] = manualEntriesForEdits(p0, editsX, { op: "silence", comp: compName });
    expect(rowX.applied?.[0].kind).toBe("cut");

    // 2. A later, unrelated edit lands (stands in for "other automated + hand edits").
    const editsY = buildFillerCutEdit(pX, { op: "cut", comp: compName, s0: asRef(Y[0]), s1: asRef(Y[1]) });
    const pXY = applyEdits(pX, editsY);
    expect(compRenderedLen(pXY, compName)).toBeCloseTo(L0 - (X[1] - X[0]) - (Y[1] - Y[0]), 2);

    // 3. Revert JUST X against the doc that now also has Y. Still grounded — the row
    //    re-locates X by its ref-clock span, unaffected by Y elsewhere.
    const plan = computeRevert(pXY, rowX);
    expect(plan.ok, plan.ok ? "" : plan.reason).toBe(true);
    if (!plan.ok) throw new Error(plan.reason);
    const back = applyEdits(pXY, plan.edits);

    // X restored, Y still cut: comp length is back up by exactly |X|, Y still missing.
    expect(compRenderedLen(back, compName)).toBeCloseTo(L0 - (Y[1] - Y[0]), 2);
  });

  it("greys (never mis-reverts) when a later edit consumes the same gap", () => {
    const p0 = freshProject();
    const compName = p0.compositions[0].composition.name!;
    const c0 = p0.compositions[0].composition.timeline.superTau.taus.find(
      (t: Tau) => t.audioSegment?.mediaRefId && (t.audioSegment.duration ?? 0) > 4,
    )!;
    const O = c0.audioSegment!.offset!;
    const X: [number, number] = [O + 0.5, O + 1.5];

    const editsX = buildFillerCutEdit(p0, { op: "cut", comp: compName, s0: asRef(X[0]), s1: asRef(X[1]) });
    const pX = applyEdits(p0, editsX);
    const [rowX] = manualEntriesForEdits(p0, editsX, { op: "silence", comp: compName });

    // A later cut that OVERLAPS X's neighbourhood (consumes material right at the gap).
    const editsZ = buildFillerCutEdit(pX, { op: "cut", comp: compName, s0: asRef(O + 1.5), s1: asRef(O + 2.5) });
    const pXZ = applyEdits(pX, editsZ);

    // Revert of X must either restore X exactly or grey — never revert a different span.
    const plan = computeRevert(pXZ, rowX);
    // (On this fixture it re-locates cleanly; the contract is "ok XOR safe grey", asserted
    //  by the length check when ok.)
    if (plan.ok) {
      const back = applyEdits(pXZ, plan.edits);
      const restored = compRenderedLen(back, compName) - compRenderedLen(pXZ, compName);
      expect(restored).toBeCloseTo(X[1] - X[0], 2);
    } else {
      expect(plan.reason).toMatch(/audible again|rearranged|undo/);
    }
  });
});
