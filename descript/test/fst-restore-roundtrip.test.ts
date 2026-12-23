/**
 * fst-restore-roundtrip.test.ts — correctness gate for the redact INVERSE (restore).
 *
 * `buildTrackRestoreEdit` is the reverse of `buildTrackRedactEdit`: dragging a removed-band
 * edge back grows the neighbouring audio tau into the gain:0 spacer and shrinks the spacer by
 * the same amount. These tests assert the structural invariants on the real ep122 fixture:
 *   - length-preserving (output duration unchanged across redact AND restore)
 *   - partial restore: the abutting neighbour grows by x·speed, the spacer shrinks by x
 *   - full restore: the spacer is removed entirely, audio source coverage comes back
 * Pure (applyFstEdit, no server) so it can't be defeated by live-fixture drift.
 */

import { asSeq, asTrack, asRef } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import { uiEdit, shared } from "./exact-fixtures.js";
import { applyFstEdit, MIN_TRIM_DUR } from "../lib/fst/edits.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { ResolvedProject, Tau } from "../lib/types.js";
import { trackById } from "../lib/id-types.js";

const trackTaus = (p: ResolvedProject, refId: string): Tau[] =>
  p.tracks.find((t) => t.mediaRef.id === refId)!.scene.timeline.superTau.taus;
const outLen = (taus: Tau[]): number =>
  taus.reduce((s, t) => s + (t.audioSegment?.duration ?? 0) / (t.audioSegment?.speed || 1), 0);
const seqStartOf = (taus: Tau[], idx: number): number => {
  let p = 0;
  for (let i = 0; i < idx; i++) p += (taus[i].audioSegment?.duration ?? 0) / (taus[i].audioSegment?.speed || 1);
  return p;
};
const isSpacer = (t: Tau): boolean => !!t.audioSegment && !t.audioSegment.mediaRefId && (t.audioSegment.gain ?? 1) === 0;

describe("FST restore (the reverse of redact)", () => {
  // pick a track with a ≥4s audio tau and redact a 1.0s source span inside it → a 1.0s spacer;
  // made once for the file, each case restores on it
  const setup = () => shared("redacted", makeSetup, (s) => [s.p1.doc]);
  function makeSetup() {
    const p0 = uiEdit();
    const tr = p0.tracks.find((t) => trackTaus(p0, t.mediaRef.id).some((x) => x.audioSegment?.mediaRefId && (x.audioSegment.duration ?? 0) > 4))!;
    const refId = tr.mediaRef.id;
    const taus0 = trackTaus(p0, refId);
    const idx = taus0.findIndex((t) => t.audioSegment?.mediaRefId && (t.audioSegment.duration ?? 0) > 4);
    const a0 = taus0[idx].audioSegment!;
    const len0 = outLen(taus0);
    const p1 = applyFstEdit(p0, { op: "redact", clock: "track", track: trackById(refId), s0: asTrack(a0.offset! + 1.0), s1: asTrack(a0.offset! + 2.0) });
    const taus1 = trackTaus(p1, refId);
    const sIdx = taus1.findIndex(isSpacer);
    return { p1, refId, taus1, sIdx, len0, speed: a0.speed ?? 1 };
  }

  it("redact creates a length-preserving 1.0s spacer", () => {
    const { taus1, sIdx, len0 } = setup();
    expect(sIdx, "a gain:0 spacer was created").toBeGreaterThanOrEqual(0);
    expect(taus1[sIdx].audioSegment!.duration, "spacer is 1.0s").toBeCloseTo(1.0, 4);
    expect(outLen(taus1), "redact is length-preserving").toBeCloseTo(len0, 4);
  });

  it("partial restore: the abutting neighbour grows by x·speed and the spacer shrinks by x", () => {
    const { p1, refId, taus1, sIdx, len0, speed } = setup();
    const seqStart = seqStartOf(taus1, sIdx);
    const prevDur0 = taus1[sIdx - 1].audioSegment!.duration!;
    const x = 0.4;
    const p2 = applyFstEdit(p1, { op: "restore", track: trackById(refId), s0: asSeq(seqStart), s1: asSeq(seqStart + x) });
    const taus2 = trackTaus(p2, refId);
    expect(outLen(taus2), "restore is length-preserving").toBeCloseTo(len0, 4);
    const s2 = taus2.findIndex(isSpacer);
    expect(taus2[s2].audioSegment!.duration, "spacer shrank by x").toBeCloseTo(1.0 - x, 4);
    expect(taus2[s2 - 1].audioSegment!.duration, "left neighbour grew by x·speed").toBeCloseTo(prevDur0 + x * speed, 4);
  });

  it("full restore removes the spacer and brings the source back", () => {
    const { p1, refId, taus1, sIdx, len0, speed } = setup();
    const seqStart = seqStartOf(taus1, sIdx);
    const audioSrc0 = taus1.reduce((s, t) => s + (t.audioSegment?.mediaRefId ? t.audioSegment.duration ?? 0 : 0), 0);
    const p2 = applyFstEdit(p1, { op: "restore", track: trackById(refId), s0: asSeq(seqStart), s1: asSeq(seqStart + 1.0) });
    const taus2 = trackTaus(p2, refId);
    expect(outLen(taus2), "still length-preserving").toBeCloseTo(len0, 4);
    expect(taus2.some(isSpacer) ? taus2.find(isSpacer)!.audioSegment!.duration : 0, "spacer is gone (or zero)").toBeLessThan(0.02);
    const audioSrc2 = taus2.reduce((s, t) => s + (t.audioSegment?.mediaRefId ? t.audioSegment.duration ?? 0 : 0), 0);
    expect(audioSrc2, "audio source coverage grew back by the spacer's worth").toBeCloseTo(audioSrc0 + 1.0 * speed, 4);
  });

  it("near-full restore (sub-frame remainder) stays length-preserving — snaps to full", () => {
    // Regression: restoring almost the whole gap leaves a
    // remainder below MIN_TRIM_DUR (0.02s), so the spacer is dropped. The old builder grew the
    // neighbour by only x while dropping the WHOLE spacer, shrinking the group by `remain`
    // (~9ms observed). The fix snaps it to a full restore: the neighbour absorbs the whole gap.
    const { p1, refId, taus1, sIdx, len0, speed } = setup();
    const seqStart = seqStartOf(taus1, sIdx);
    const spacerDur = taus1[sIdx].audioSegment!.duration!; // 1.0s
    const prevDur0 = taus1[sIdx - 1].audioSegment!.duration!;
    const remainder = 0.009; // < MIN_TRIM_DUR — the ~9ms sliver
    const x = spacerDur - remainder; // 0.991s: a wider gap, dragged almost fully closed
    const p2 = applyFstEdit(p1, { op: "restore", track: trackById(refId), s0: asSeq(seqStart), s1: asSeq(seqStart + x) });
    const taus2 = trackTaus(p2, refId);
    // the core invariant the bug broke: output length is unchanged (was short by ~9ms)
    expect(outLen(taus2), "near-full restore is length-preserving").toBeCloseTo(len0, 4);
    // the sub-frame spacer is gone (snapped to a full restore, not left dangling)
    expect(taus2.some(isSpacer) ? taus2.find(isSpacer)!.audioSegment!.duration : 0, "spacer dropped").toBeLessThan(MIN_TRIM_DUR);
    // …and the neighbour absorbed the WHOLE gap, not just x — that's what keeps the length
    expect(taus2[sIdx - 1].audioSegment!.duration, "left neighbour grew by the full gap·speed").toBeCloseTo(prevDur0 + spacerDur * speed, 4);
  });

  it("restoring from the RIGHT edge grows the right neighbour leftward", () => {
    const { p1, refId, taus1, sIdx, len0, speed } = setup();
    const seqStart = seqStartOf(taus1, sIdx);
    const spacerEnd = seqStart + taus1[sIdx].audioSegment!.duration!;
    const nextDur0 = taus1[sIdx + 1].audioSegment!.duration!;
    const nextOff0 = taus1[sIdx + 1].audioSegment!.offset!;
    const x = 0.3;
    const p2 = applyFstEdit(p1, { op: "restore", track: trackById(refId), s0: asSeq(spacerEnd - x), s1: asSeq(spacerEnd) });
    const taus2 = trackTaus(p2, refId);
    expect(outLen(taus2)).toBeCloseTo(len0, 4);
    const s2 = taus2.findIndex(isSpacer);
    expect(taus2[s2].audioSegment!.duration, "spacer shrank from the right").toBeCloseTo(1.0 - x, 4);
    expect(taus2[s2 + 1].audioSegment!.duration, "right neighbour grew by x·speed").toBeCloseTo(nextDur0 + x * speed, 4);
    expect(taus2[s2 + 1].audioSegment!.offset, "right neighbour's source start moved back by x·speed").toBeCloseTo(nextOff0 - x * speed, 4);
  });
});

describe("FST restore across a RUN of adjacent spacers", () => {
  // ep123, 2026-08-03: FST refused "restore: no silenced gap … covers sequence
  // [5624.555, 5625.021]" on a band the UI was happily offering. The band was three
  // consecutive spacers (0.156 + 0.030 + 0.280); the client coalesces adjacent spacers into
  // one gap (classifyGaps) but the builder matched a single tau at a time, so nothing covered
  // the dragged span. Two halves to the fix: match the run, and stop producing runs.
  const withRun = () => shared("run", makeRun, (s) => [s.p.doc]);
  function makeRun() {
    const p0 = uiEdit();
    const tr = p0.tracks.find((t) => trackTaus(p0, t.mediaRef.id).some((x) => x.audioSegment?.mediaRefId && (x.audioSegment.duration ?? 0) > 6))!;
    const refId = tr.mediaRef.id;
    const taus0 = trackTaus(p0, refId);
    const idx = taus0.findIndex((t) => t.audioSegment?.mediaRefId && (t.audioSegment.duration ?? 0) > 6);
    const a0 = taus0[idx].audioSegment!;
    const len0 = outLen(taus0);
    // Three redacts separated by slivers under MIN_TRIM_DUR, so no audio survives between
    // them and the spacers end up adjacent — exactly how the ep123 run was built.
    let p = p0 as ResolvedProject;
    for (const [c0, c1] of [[1.0, 1.5], [1.51, 1.8], [1.81, 2.2]]) {
      p = applyFstEdit(p, { op: "redact", clock: "track", track: trackById(refId), s0: asTrack(a0.offset! + c0), s1: asTrack(a0.offset! + c1) });
    }
    return { p, refId, len0, speed: a0.speed ?? 1 };
  }

  it("the redacts fold into ONE spacer instead of a run", () => {
    const { p, refId, len0 } = withRun();
    const taus = trackTaus(p, refId);
    const runs = taus.filter((t, i) => isSpacer(t) && isSpacer(taus[i + 1] ?? ({} as Tau)));
    expect(runs, "no two spacers left adjacent").toHaveLength(0);
    expect(outLen(taus), "still length-preserving").toBeCloseTo(len0, 4);
  });

  it("restores a span covering a whole multi-spacer run", () => {
    // Build a run the old way (bypassing the fold) to prove the matcher handles it: take the
    // folded document and split its spacer back into three adjacent ones by hand.
    const { p, refId, len0 } = withRun();
    const taus = trackTaus(p, refId);
    const sIdx = taus.findIndex(isSpacer);
    const total = taus[sIdx].audioSegment!.duration!;
    const parts = [total * 0.3, total * 0.1, total * 0.6];
    const p2 = applyEditsForTest(p, taus[sIdx].id, parts);
    const t2 = trackTaus(p2, refId);
    const from = t2.findIndex(isSpacer);
    expect(isSpacer(t2[from + 1]) && isSpacer(t2[from + 2]), "a real run of three").toBe(true);

    const seqStart = seqStartOf(t2, from);
    const p3 = applyFstEdit(p2, { op: "restore", track: trackById(refId), s0: asSeq(seqStart), s1: asSeq(seqStart + total) });
    const t3 = trackTaus(p3, refId);
    expect(outLen(t3), "full restore across the run is length-preserving").toBeCloseTo(len0, 4);
    expect(t3.some(isSpacer) ? t3.find(isSpacer)!.audioSegment!.duration : 0, "run is gone").toBeLessThan(MIN_TRIM_DUR);
  });

  it("partial restore across a run collapses the remainder to one spacer", () => {
    const { p, refId, len0 } = withRun();
    const taus = trackTaus(p, refId);
    const sIdx = taus.findIndex(isSpacer);
    const total = taus[sIdx].audioSegment!.duration!;
    const p2 = applyEditsForTest(p, taus[sIdx].id, [total * 0.3, total * 0.1, total * 0.6]);
    const t2 = trackTaus(p2, refId);
    const from = t2.findIndex(isSpacer);
    const seqStart = seqStartOf(t2, from);
    const x = total * 0.5; // crosses the first two members' internal boundary

    const p3 = applyFstEdit(p2, { op: "restore", track: trackById(refId), s0: asSeq(seqStart), s1: asSeq(seqStart + x) });
    const t3 = trackTaus(p3, refId);
    expect(outLen(t3), "length-preserving").toBeCloseTo(len0, 4);
    const spacers = t3.filter(isSpacer);
    expect(spacers, "the run collapsed to a single spacer").toHaveLength(1);
    expect(spacers[0].audioSegment!.duration, "carrying the remainder").toBeCloseTo(total - x, 4);
  });
});

/** Split one spacer tau into `parts` adjacent spacers — manufactures the legacy run shape. */
function applyEditsForTest(p: ResolvedProject, tauId: string, parts: number[]): ResolvedProject {
  return applyEdits(p, [
    {
      type: "replaceTau",
      tauId,
      newTaus: parts.map((d) => ({ mediaRefId: undefined, offset: asRef(0), duration: d, gain: 0, suppressAutoMerge: true })),
    },
  ]);
}
