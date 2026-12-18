/**
 * fst-removed-spans.test.ts — correctness gate for the redact EXTRACTOR (the reverse of the
 * redact builder). `extractRemovedSpans` reads a track's tau timeline back into RemovedSpan[]:
 * for every gain:0 spacer, the silenced output span AND the raw-file span it hides.
 *
 * The property under test is the round-trip: apply a redact of source span [s0,s1], extract,
 * and the recovered `raw` must equal [s0,s1]. The two cases that motivated centralizing this —
 * a redact to the VERY END (no right remnant) and from the VERY BEGINNING (no left remnant) —
 * are base cases: they reconstitute [s0,s1] from the single surviving neighbour. Pure
 * (applyFstEdit, no server), so live-fixture drift can't defeat it.
 */

import { asTrack } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import { freshProject } from "./fst-commit-fuzz-util.js";
import { applyFstEdit } from "../lib/fst/edits.js";
import { extractRemovedSpans, removedSpanAt } from "../lib/fst/removed-spans.js";
import type { ResolvedProject, Tau } from "../lib/types.js";
import { asTrackRefId } from "../lib/id-types";

const trackTaus = (p: ResolvedProject, refId: string): Tau[] =>
  p.tracks.find((t) => t.mediaRef.id === refId)!.scene.timeline.superTau.taus;
const isAudio = (t: Tau): boolean => !!t.audioSegment?.mediaRefId;
const seqStartOf = (taus: Tau[], idx: number): number => {
  let p = 0;
  for (let i = 0; i < idx; i++) p += (taus[i].audioSegment?.duration ?? 0) / (taus[i].audioSegment?.speed || 1);
  return p;
};

describe("extractRemovedSpans (the reverse of redact)", () => {
  it("round-trips a MID-CLIP redact: raw == [s0,s1], both neighbours present, unambiguous", () => {
    const p0 = freshProject();
    const tr = p0.tracks.find((t) => trackTaus(p0, t.mediaRef.id).some((x) => x.audioSegment?.mediaRefId && (x.audioSegment.duration ?? 0) > 4))!;
    const refId = tr.mediaRef.id;
    const taus0 = trackTaus(p0, refId);
    const a0 = taus0.find((t) => t.audioSegment?.mediaRefId && (t.audioSegment.duration ?? 0) > 4)!.audioSegment!;
    const s0 = a0.offset! + 1.0, s1 = a0.offset! + 2.0;

    const p1 = applyFstEdit(p0, { op: "redact", trackMediaRefId: refId, s0: asTrack(s0), s1: asTrack(s1) });
    const spans = extractRemovedSpans(trackTaus(p1, refId), refId);

    expect(spans.length, "one removed span").toBe(1);
    const rs = spans[0];
    expect(rs.raw, "raw recovers the silenced source span").not.toBeNull();
    expect(rs.raw![0]).toBeCloseTo(s0, 4);
    expect(rs.raw![1]).toBeCloseTo(s1, 4);
    expect(rs.seq[1] - rs.seq[0], "seq span is the spacer's output length").toBeCloseTo(s1 - s0, 4);
    expect(rs.openStart).toBe(false);
    expect(rs.openEnd).toBe(false);
    expect(rs.ambiguous).toBe(false);
    expect(rs.trackMediaRefId).toBe(refId);
  });

  it("BASE CASE — redact to the very END reconstitutes [s0,s1] from the LEFT neighbour (openEnd)", () => {
    const p0 = freshProject();
    // the LAST audio tau in some track, large enough to trim its tail
    let refId = asTrackRefId(""), lastIdx = -1;
    for (const t of p0.tracks) {
      const taus = trackTaus(p0, t.mediaRef.id);
      let li = -1;
      for (let i = taus.length - 1; i >= 0; i--) if (isAudio(taus[i])) { li = i; break; }
      if (li >= 0 && (taus[li].audioSegment!.duration ?? 0) > 1.5) { refId = t.mediaRef.id; lastIdx = li; break; }
    }
    expect(refId, "found a track ending in audio").not.toBe("");
    const a = trackTaus(p0, refId)[lastIdx].audioSegment!;
    const s0 = a.offset! + a.duration! - 1.0, s1 = a.offset! + a.duration!; // redact the final 1.0s → no right remnant

    const p1 = applyFstEdit(p0, { op: "redact", trackMediaRefId: refId, s0: asTrack(s0), s1: asTrack(s1) });
    const spans = extractRemovedSpans(trackTaus(p1, refId), refId);
    const rs = spans[spans.length - 1]; // the trailing spacer

    expect(rs.openEnd, "no audio neighbour after — the base case").toBe(true);
    expect(rs.raw, "still reconstitutes despite no right clip").not.toBeNull();
    // the start may have grown outward to the track grid (track-grid.ts), never inward
    expect(rs.raw![0]).toBeLessThanOrEqual(s0 + 1e-4);
    expect(rs.raw![0]).toBeGreaterThan(s0 - 0.1 - 1e-4);
    expect(rs.raw![1]).toBeCloseTo(s1, 4);
  });

  it("BASE CASE — redact from the very BEGINNING reconstitutes [s0,s1] from the RIGHT neighbour (openStart)", () => {
    const p0 = freshProject();
    // the FIRST audio tau in some track, large enough to trim its head
    let refId = asTrackRefId(""), firstIdx = -1;
    for (const t of p0.tracks) {
      const taus = trackTaus(p0, t.mediaRef.id);
      const fi = taus.findIndex(isAudio);
      if (fi >= 0 && (taus[fi].audioSegment!.duration ?? 0) > 1.5) { refId = t.mediaRef.id; firstIdx = fi; break; }
    }
    expect(refId, "found a track starting with audio").not.toBe("");
    const a = trackTaus(p0, refId)[firstIdx].audioSegment!;
    const s0 = a.offset!, s1 = a.offset! + 1.0; // redact the first 1.0s → no left remnant

    const p1 = applyFstEdit(p0, { op: "redact", trackMediaRefId: refId, s0: asTrack(s0), s1: asTrack(s1) });
    const spans = extractRemovedSpans(trackTaus(p1, refId), refId);
    const rs = spans[0]; // the leading spacer

    expect(rs.openStart, "no audio neighbour before — the base case").toBe(true);
    expect(rs.raw, "still reconstitutes despite no left clip").not.toBeNull();
    expect(rs.raw![0]).toBeCloseTo(s0, 4);
    expect(rs.raw![1]).toBeCloseTo(s1, 4);
  });

  it("removedSpanAt locates the span by seq time", () => {
    const p0 = freshProject();
    const tr = p0.tracks.find((t) => trackTaus(p0, t.mediaRef.id).some((x) => x.audioSegment?.mediaRefId && (x.audioSegment.duration ?? 0) > 4))!;
    const refId = tr.mediaRef.id;
    const a0 = trackTaus(p0, refId).find((t) => t.audioSegment?.mediaRefId && (t.audioSegment.duration ?? 0) > 4)!.audioSegment!;
    const p1 = applyFstEdit(p0, { op: "redact", trackMediaRefId: refId, s0: asTrack(a0.offset! + 1.0), s1: asTrack(a0.offset! + 2.0) });
    const taus1 = trackTaus(p1, refId);
    const spans = extractRemovedSpans(taus1, refId);
    const sIdx = spans[0].tauIndex;
    const mid = seqStartOf(taus1, sIdx) + 0.5;
    expect(removedSpanAt(spans, mid), "found by a seq time inside it").toBe(spans[0]);
    expect(removedSpanAt(spans, seqStartOf(taus1, sIdx) - 5), "none far outside").toBeNull();
  });
});
