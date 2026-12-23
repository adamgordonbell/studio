/**
 * redact-batch-edits.test.ts — buildTrackRedactBatchEdits: the one-applyEdits
 * form of track redaction (redact-bleeds batch op).
 *
 * The full pipeline equivalence (batch === sequential buildTrackRedactEdit on
 * real ep122 data, 16 spans) was gated offline with a scratch script
 * (2026-07-02: track taus + sequence words + comp shapes identical). These tests
 * pin the Edit[] construction: span→tau grouping, spacer layout, merge/sliver
 * policy, single rebuild per sequence, skipped reporting.
 */

import { asTrack } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { resolveTrack } from "../lib/address.js";
import { buildTrackRedactBatchEdits, MIN_TRIM_DUR } from "../lib/fst/edits.js";
import type { ResolvedProject, Tau } from "../lib/types.js";
import { asTrackName, asTrackRefId, trackById, trackByName } from "../lib/id-types.js";

function trackTau(id: string, mediaRefId: string | undefined, offset: number, duration: number, gain = 1): Tau {
  return { id, text: { string: "x\n", attributes: [] }, audioSegment: { mediaRefId, offset, duration, gain } } as unknown as Tau;
}

/** Minimal fake project: one speaker track ("adam") with the given taus. */
function fakeProject(taus: Tau[]): ResolvedProject {
  const track = {
    mediaRef: { id: "trk-1" },
    scene: { timeline: { superTau: { taus } } },
    formattedWords: [{ speaker: { speakerId: "sp1" } }],
  };
  return {
    leftOut: [],
    tracks: [track],
    sequences: [{ mediaRef: { id: "seq-1" }, tracks: [track] }],
    voiceMap: { byId: new Map([["sp1", "adam"]]) },
  } as unknown as ResolvedProject;
}

describe("resolveTrack", () => {
  const named = (voices: [string, string][]) => ({ ...fakeProject([]), voiceMap: { byId: new Map(voices) } }) as unknown as ResolvedProject;

  it("a voice with no name goes by the name its rows carry (track0)", () => {
    expect(resolveTrack(named([]), trackByName(asTrackName("track0")))).toHaveProperty("mediaRef.id", "trk-1");
    expect(resolveTrack(named([["sp1", "Adam"]]), trackByName(asTrackName("track0")))).toHaveProperty("reason");
  });
  it("an id the project does not have is no track, not another one found by name", () => {
    expect(resolveTrack(named([["sp1", "adam"]]), trackById(asTrackRefId("adam")))).toHaveProperty("reason");
  });
});

describe("buildTrackRedactBatchEdits", () => {
  it("two spans in one tau → one replaceTau with two spacers + ONE rebuild", () => {
    const p = fakeProject([trackTau("t1", "A", 0, 100)]);
    const { edits, applied, skipped } = buildTrackRedactBatchEdits(p, [
      { track: trackByName(asTrackName("adam")), s0: asTrack(10), s1: asTrack(10.5) },
      { track: trackByName(asTrackName("adam")), s0: asTrack(40), s1: asTrack(40.3) },
    ]);
    expect(applied).toBe(2);
    expect(skipped).toEqual([]);
    expect(edits).toHaveLength(2); // 1 replaceTau + 1 rebuild
    const rt = edits[0] as { type: string; tauId: string; newTaus: { mediaRefId?: string; offset?: number; duration?: number; gain?: number }[] };
    expect(rt.type).toBe("replaceTau");
    expect(rt.newTaus.map((n) => [n.mediaRefId ?? "spacer", n.offset, n.duration])).toEqual([
      ["A", 0, 10],
      ["spacer", 0, 0.5],
      ["A", 10.5, 29.5],
      ["spacer", 0, 40.3 - 40], // exactly as asked: the plain difference, no grid
      ["A", 40.3, 100 - 40.3],
    ]);
    // length preserved: audio + spacer durations sum to the original
    const total = rt.newTaus.reduce((s, n) => s + (n.duration ?? 0), 0);
    expect(total).toBeCloseTo(100, 9);
    expect(edits[1]).toEqual({ type: "rebuildSequenceAlignment", sequenceMediaRefId: "seq-1" });
  });

  it("spans in different taus → one replaceTau each, still one rebuild", () => {
    const p = fakeProject([trackTau("t1", "A", 0, 50), trackTau("t2", "A", 60, 40)]);
    const { edits } = buildTrackRedactBatchEdits(p, [
      { track: trackByName(asTrackName("adam")), s0: asTrack(10), s1: asTrack(10.4) },
      { track: trackByName(asTrackName("adam")), s0: asTrack(70), s1: asTrack(70.2) },
    ]);
    expect(edits.filter((e) => e.type === "replaceTau")).toHaveLength(2);
    expect(edits.filter((e) => e.type === "rebuildSequenceAlignment")).toHaveLength(1);
  });

  it("overlapping spans merge into one spacer", () => {
    const p = fakeProject([trackTau("t1", "A", 0, 100)]);
    const { edits } = buildTrackRedactBatchEdits(p, [
      { track: trackByName(asTrackName("adam")), s0: asTrack(10), s1: asTrack(10.5) },
      { track: trackByName(asTrackName("adam")), s0: asTrack(10.4), s1: asTrack(11.0) },
    ]);
    const rt = edits[0] as { newTaus: { mediaRefId?: string; duration?: number }[] };
    expect(rt.newTaus.filter((n) => !n.mediaRefId)).toHaveLength(1);
    expect(rt.newTaus.find((n) => !n.mediaRefId)!.duration).toBeCloseTo(1.0, 9);
  });

  it("uncoverable / unknown-track / tiny spans are skipped with reasons, not thrown", () => {
    const p = fakeProject([trackTau("t1", "A", 0, 50)]);
    const { edits, applied, skipped } = buildTrackRedactBatchEdits(p, [
      { track: trackByName(asTrackName("adam")), s0: asTrack(200), s1: asTrack(200.5) }, // outside any tau
      { track: trackByName(asTrackName("nobody")), s0: asTrack(10), s1: asTrack(10.5) }, // unknown speaker
      { track: trackByName(asTrackName("adam")), s0: asTrack(20), s1: asTrack(20 + MIN_TRIM_DUR / 2) }, // too small
      { track: trackByName(asTrackName("adam")), s0: asTrack(30), s1: asTrack(30.4) }, // good
    ]);
    expect(applied).toBe(1);
    expect(skipped).toHaveLength(3);
    expect(edits.filter((e) => e.type === "replaceTau")).toHaveLength(1);
  });

  it("leading sliver folds into the spacer (length preserved, no micro-clip)", () => {
    const p = fakeProject([trackTau("t1", "A", 0, 50)]);
    const { edits } = buildTrackRedactBatchEdits(p, [{ track: trackByName(asTrackName("adam")), s0: asTrack(MIN_TRIM_DUR / 2), s1: asTrack(1.0) }]);
    const rt = edits[0] as { newTaus: { mediaRefId?: string; offset?: number; duration?: number }[] };
    expect(rt.newTaus.map((n) => [n.mediaRefId ?? "spacer", n.duration])).toEqual([
      ["spacer", 1.0],
      ["A", 49],
    ]);
  });
});
