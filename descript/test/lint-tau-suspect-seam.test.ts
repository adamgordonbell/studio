/**
 * lint-tau-suspect-seam.test.ts — the per-track "no-breath join".
 *
 * Flags a same-source join across removed material where the SAME speaker is
 * loud on both sides (a phrase butting the next with no breath). Per-track, so a
 * speaker turn or the other track bleeding (the old combined-RMS masking) is
 * correctly suppressed.
 */

import { describe, it, expect } from "vitest";
import { tauSuspectSeamRule } from "../lib/lint/rules/tau-suspect-seam";
import type { DescriptDocument } from "../lib/types";
import type { TrackEnergy } from "../lib/audio/resolve-energy";
import { asTrackName } from "../lib/id-types";
import { runRule } from "../lib/lint/inputs";

const REF = "R";

// 4 audio taus (clears isCutComp). Only the tau0→tau1 join has removed
// material (gap); the rest are contiguous and never flag.
function buildDoc(segs: { offset: number; duration: number }[]): DescriptDocument {
  const taus = segs.map((s, i) => ({
    id: `t${i}`,
    text: { string: "x", attributes: [] },
    audioSegment: { mediaRefId: REF, offset: s.offset, duration: s.duration, gain: 1, speed: 1 },
  }));
  return {
    documentVersion: 1,
    projectId: "t",
    mediaLibrary: { mediaRefs: [{ id: REF } as never] },
    compositions: [{ id: "c", name: "comp", timeline: { superTau: { taus } } }] as never,
    sequenceScenes: [],
    transcripts: [],
  } as DescriptDocument;
}

function makeTrack(name: string, regions: { from: number; to: number; val: number }[]): TrackEnergy {
  const hz = 100;
  const rms = new Float64Array(16 * hz); // 16s
  for (const r of regions) {
    for (let i = Math.round(r.from * hz); i < Math.round(r.to * hz) && i < rms.length; i++) rms[i] = r.val;
  }
  return { speakerId: name, name: asTrackName(name), rms, hz, threshold: 0.01, words: [] };
}

const L = 0.5; // ~ -6 dB (loud)
// Standard layout: seam between tau0 (ends @2) and tau1 (starts @5), gap 3s.
const STD = [{ offset: 0, duration: 2 }, { offset: 5, duration: 2 }, { offset: 7, duration: 1 }, { offset: 8, duration: 1 }];

describe("tau-suspect-seam per-track", () => {
  it("flags a same-speaker no-breath join and finds the breath dip", () => {
    const adam = makeTrack("adam", [{ from: 1.9, to: 2.0, val: L }, { from: 4.95, to: 5.15, val: L }]);
    const don = makeTrack("don", []); // quiet throughout
    const issues = runRule(tauSuspectSeamRule, buildDoc(STD), { tracks: [adam, don] });
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toContain("no-breath seam on adam");
    expect(issues[0].message).toContain("reachable"); // a quiet dip sits in the removed window
  });

  it("a struck clip on either side is not heard, so it is no join", () => {
    const adam = makeTrack("adam", [{ from: 1.9, to: 2.0, val: L }, { from: 4.95, to: 5.15, val: L }]);
    for (const struck of [0, 1]) {
      const doc = buildDoc(STD);
      doc.compositions[0].timeline.superTau.taus[struck].isBlocked = true;
      expect(runRule(tauSuspectSeamRule, doc, { tracks: [adam, makeTrack("don", [])] })).toEqual([]);
    }
  });

  it("suppresses a speaker turn (different speaker each side — not a choppy butt)", () => {
    const adam = makeTrack("adam", [{ from: 1.9, to: 2.0, val: L }]);  // loud only at A's end
    const don = makeTrack("don", [{ from: 4.95, to: 5.15, val: L }]);  // loud only at B's start
    const issues = runRule(tauSuspectSeamRule, buildDoc(STD), { tracks: [adam, don] });
    expect(issues).toHaveLength(0);
  });

  it("suppresses the long natural pause (removed gap beyond MAX_GAP)", () => {
    const longGap = [{ offset: 0, duration: 2 }, { offset: 11, duration: 2 }, { offset: 13, duration: 1 }, { offset: 14, duration: 1 }];
    const adam = makeTrack("adam", [{ from: 1.9, to: 2.0, val: L }, { from: 10.95, to: 11.15, val: L }]);
    const issues = runRule(tauSuspectSeamRule, buildDoc(longGap), { tracks: [adam, makeTrack("don", [])] });
    expect(issues).toHaveLength(0);
  });

  it("returns nothing without per-track energy", () => {
    expect(runRule(tauSuspectSeamRule, buildDoc(STD))).toHaveLength(0);
  });
});

describe("the edge move a seam offers", () => {
  // loud from before the cut to after it on both sides, but for a breath of `end` s past the end and one
  // of `start` s before the start, 0.1 s from each edge
  const doc = buildDoc(STD);
  const withBreaths = (end: number, start: number): TrackEnergy =>
    makeTrack("adam", [{ from: 1.5, to: 5.5, val: L }, { from: 2.1, to: 2.1 + end, val: 0.001 }, { from: 4.9 - start, to: 4.9, val: 0.001 }]);
  const offer = (track: TrackEnergy) => runRule(tauSuspectSeamRule, doc, { tracks: [track] }).map((i) => i.data.moveEdge);

  it.each([
    ["a breath on each side", 0.06, 0.06, "end"],
    ["a breath on the far side only", 0, 0.06, "start"],
    ["a dip too short to quiet the end: the far side's breath", 0.02, 0.06, "start"],
    ["dips too short on both sides", 0.02, 0.02, undefined],
  ] as const)("%s", (_, end, start, edge) => {
    const track = withBreaths(end, start), [move] = offer(track);
    expect(move?.edge).toBe(edge);
    if (!move) return;
    const after = structuredClone(doc);
    const { audioSegment: a } = after.compositions[0].timeline.superTau.taus.find((t) => t.id === move.tauId)!;
    const by = move.toSrcTime - (move.edge === "end" ? a!.offset + a!.duration : a!.offset);
    Object.assign(a!, move.edge === "end" ? { duration: a!.duration + by } : { offset: a!.offset + by, duration: a!.duration - by });
    expect(runRule(tauSuspectSeamRule, after, { tracks: [track] })).toEqual([]);
  });
});
