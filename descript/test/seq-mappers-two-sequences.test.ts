/**
 * seq-mappers-two-sequences.test.ts — the FST jump/anchor helpers that used to assume one
 * sequence (`sequences[0]`), on a comp that plays from two.
 *
 * ep125 draft6: interview "Adam and Gwyn" (combined ref INT) + solo "Narration" (NAR), each
 * on its own clock. A narration time mapped through INT's clips lands on an interview clip
 * at the same seconds; a cut lane on NAR got no source anchor (attachSourceAnchors only
 * knew sequences[0]); the absorb-offer silence map existed only for INT and was intersected
 * from every track. Each block also pins the single-sequence case to the old result.
 */
import { describe, it, expect } from "vitest";
import type { ResolvedProject, Tau } from "../lib/types.js";
import type { TileLabel } from "../lib/labels.js";
import { seqMappers } from "../lib/fst/seq-mappers.js";
import { seqToCompMapper } from "../lib/coordinate-clock.js";
import { attachSourceAnchors, type AppliedLane } from "../lib/fst/action-log.js";
import { clocksOf } from "../lib/fst/finding-stamp.js";
import { silenceTilesByRef } from "../lib/label-lift.js";
import { asSeq } from "../lib/clock-types";

const LEN = 100;
const mkTrack = (ref: string, speakerId: string): ResolvedProject["tracks"][number] =>
  ({
    scene: { id: `scene-${ref}`, name: ref, timeline: { superTau: { taus: [{ id: `st-${ref}`, audioSegment: { mediaRefId: ref, offset: 0, duration: LEN } }] } } },
    mediaRef: { id: ref, name: ref },
    formattedWords: [{ bare: "x", startTime: 0, endTime: 1, speaker: { speakerId } }],
  }) as unknown as ResolvedProject["tracks"][number];
const aT = mkTrack("srcA", "sA");
const gT = mkTrack("srcG", "sG");
const nT = mkTrack("srcN", "sN");
const voiceMap = { byId: new Map([["sA", "adam"], ["sG", "gwyn"], ["sN", "adam narration"]]) };
const TWO = {
  tracks: [aT, gT, nT],
  sequences: [
    { mediaRef: { id: "INT" }, tracks: [aT, gT] },
    { mediaRef: { id: "NAR" }, tracks: [nT] },
  ],
  voiceMap,
} as unknown as ResolvedProject;
const ONE = { tracks: [aT, gT], sequences: [{ mediaRef: { id: "INT" }, tracks: [aT, gT] }], voiceMap } as unknown as ResolvedProject;

const clip = (ref: string, offset: number, duration: number): Tau =>
  ({ id: `${ref}@${offset}`, audioSegment: { mediaRefId: ref, offset, duration } }) as unknown as Tau;
// comp: NAR [10,20) at comp 0–10, INT [10,20) at comp 10–20 — the same seconds on two clocks.
const TAUS = [clip("NAR", 10, 10), clip("INT", 10, 10)];

describe("seqMappers", () => {
  it("maps a time through the clips of the sequence the row names", () => {
    const sm = seqMappers(TWO, TAUS);
    expect(sm.forTrack("gwyn").toComp(asSeq(15))).toBe(15); // interview time → the INT clip
    expect(sm.forTrack("adam narration").toComp(asSeq(15))).toBe(5); // narration time → the NAR clip
    expect(sm.forHint({ ref: "NAR" }).toComp(asSeq(15))).toBe(5);
    expect(sm.forHint({ track: "both" }).toComp(asSeq(15))).toBe(15); // names no track → sequences[0] (old default)
  });

  it("single sequence: every lookup is the old sequences[0] mapper", () => {
    const taus = [clip("INT", 10, 10), clip("INT", 40, 5)];
    const sm = seqMappers(ONE, taus);
    const old = seqToCompMapper(taus, "INT");
    for (const t of [9, 12, 19.9, 42, 50]) {
      for (const m of [sm.forTrack("adam"), sm.forTrack("gwyn"), sm.forTrack(undefined), sm.forHint({ ref: "INT" }), sm.forHint({})]) {
        expect(m.toComp(asSeq(t))).toBe(old.toComp(asSeq(t)));
        expect(m.toCompClamped(asSeq(t))).toEqual(old.toCompClamped(asSeq(t)));
      }
    }
  });
});

describe("a finding's place", () => {
  it("is on the tracks of the sequence its clip plays, not on another's at the same seconds", () => {
    const p = { ...TWO, compositions: [{ composition: { name: "c" }, taus: TAUS }] } as unknown as ResolvedProject;
    const on = clocksOf(p), tracks = (d: object) => [...on(d).keys()];
    expect(tracks({ compName: "c", compTime: 5 })).toEqual(["adam narration"]);
    expect(tracks({ compName: "c", compTime: 10 }), "a cut is what starts there").toEqual(["adam", "gwyn"]);
    expect(tracks({ tauId: "INT@10" })).toEqual(["adam", "gwyn"]);
    expect(tracks({}), "it names nothing").toEqual(["adam", "gwyn", "adam narration"]);
  });
});

describe("attachSourceAnchors", () => {
  const lane = (refId: string): AppliedLane => ({ refId, comp: "c", kind: "cut", bands: [[12, 13]] }) as AppliedLane;

  it("anchors a cut on the SECOND sequence, onto that sequence's own track", () => {
    const lanes = [lane("INT"), lane("NAR")];
    attachSourceAnchors(TWO, lanes);
    expect(lanes[0].src?.track).toBe("adam");
    expect(lanes[1].src?.track).toBe("adam narration"); // was: no anchor at all
  });

  it("single sequence: the same anchor as before (first track whose clock plays it)", () => {
    const lanes = [lane("INT")];
    attachSourceAnchors(ONE, lanes);
    expect(lanes[0].src).toEqual({ track: "adam", bands: [[12, 13]] });
  });
});

describe("silenceTilesByRef", () => {
  const L = (kind: string, start: number, end: number): TileLabel => ({ kind, start, end, w: kind === "word" ? "w" : "" }) as TileLabel;
  // adam silent 0–50, gwyn talks 20–30; narrator talks 0–50 (on HIS clock).
  const labels = {
    adam: [L("silence", 0, 50)],
    gwyn: [L("silence", 0, 20), L("word", 20, 30), L("silence", 30, 50)],
    "adam narration": [L("word", 0, 50)],
  };
  const lt = (name: keyof typeof labels, speakerId: string) => ({ track: { name, speakerId }, labels: labels[name] });

  it("one map per sequence, each from its own tracks", () => {
    const out = silenceTilesByRef(TWO, [lt("adam", "sA"), lt("gwyn", "sG"), lt("adam narration", "sN")]);
    // INT: silent where both interview tracks are — the narrator's speech must not leak in.
    expect(out.INT.filter((l) => l.kind === "silence").map((l) => [l.start, l.end])).toEqual([[0, 20], [30, 50]]);
    expect(out.NAR.map((l) => l.kind)).toEqual(["word"]);
  });

  it("single sequence: the one combined map, as before", () => {
    const out = silenceTilesByRef(ONE, [lt("adam", "sA"), lt("gwyn", "sG")]);
    expect(Object.keys(out).sort()).toEqual(["INT", "srcA", "srcG"]);
    expect(out.INT.filter((l) => l.kind === "silence").map((l) => [l.start, l.end])).toEqual([[0, 20], [30, 50]]);
  });
});
