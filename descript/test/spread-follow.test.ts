/**
 * spread-follow.test.ts — the clip edges a spread leaves on the wrong audio (lib/fst/spread-follow.ts).
 *
 * Adam talks to 10, don from 9.6; adam goes first, so the gap goes in at 10 on adam's track and at 9.6
 * on don's: don's words from 9.6 on play 0.5 s later, and a clip that crossed 10 is 0.5 s longer.
 */
import { asComp, asRef } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { edgesAfterSpread, ownEdgeAfterSpread, type FollowClip, type TrackWords } from "../lib/fst/spread-follow.js";

const src = (sourceStart: number, sourceEnd: number) => ({ sourceStart: asRef(sourceStart), sourceEnd: asRef(sourceEnd) });

describe("ownEdgeAfterSpread", () => {
  it("a start moves on by what the clip grew, onto its speaker's moved word", () => {
    expect(ownEdgeAfterSpread({ tauId: "c", edge: "start" }, src(9.8, 15), src(9.8, 15.5), 0.5)).toEqual({ trim: { tauId: "c", edge: "start", toSrcTime: expect.closeTo(10.3) as number } });
  });
  it("an end that stretched goes back where it was; one that did not is already right", () => {
    expect(ownEdgeAfterSpread({ tauId: "c", edge: "end" }, src(5, 10.1), src(5, 10.6), 0.5)).toEqual({ trim: { tauId: "c", edge: "end", toSrcTime: expect.closeTo(10.1) as number } });
    expect(ownEdgeAfterSpread({ tauId: "c", edge: "end" }, src(5, 9.7), src(5, 9.7), 0.5)).toEqual({ fine: true });
  });
  it("a clip that is gone, or grew by something else, is left and said so", () => {
    expect(ownEdgeAfterSpread({ tauId: "c", edge: "end" }, src(5, 10), null, 0.5)).toEqual({ left: expect.stringContaining("gone") as string });
    expect(ownEdgeAfterSpread({ tauId: "c", edge: "end" }, src(5, 10), src(5, 10.2), 0.5)).toEqual({ left: expect.stringContaining("not stretch") as string });
    expect(ownEdgeAfterSpread({ tauId: "c", edge: "start" }, src(5, 10), src(5.2, 10.7), 0.5)).toHaveProperty("left");
  });
});

describe("edgesAfterSpread", () => {
  const plan = { second: "don", pFirst: 10, pSecond: 9.6, d: 0.5 };
  const tracks: TrackWords = [
    { name: "adam", words: [{ w: "done", start: 9.5, end: 10 }, { w: "both", start: 9.65, end: 9.9 }] },
    { name: "don", words: [{ w: "right", start: 9.7, end: 9.9 }, { w: "both", start: 9.65, end: 9.9 }] },
  ];
  const clip = (s0: number, s1: number, text: string): FollowClip => ({ tauId: "c", ...src(s0, s1), outStart: asComp(60), outEnd: asComp(60 + s1 - s0), text });
  const follow = (before: FollowClip, grew: number) =>
    edgesAfterSpread([before], [{ ...before, sourceEnd: asRef(before.sourceEnd + grew) }], tracks, plan).map((e) => (e.trim ? [e.trim.edge, +e.trim.toSrcTime.toFixed(2)] : e.said));

  it("an edge on the second speaker's word follows it", () => {
    expect(follow(clip(9.7, 15, "Right, so"), 0.5)).toEqual([["start", 10.2]]);
    expect(follow(clip(5, 9.9, "is that right?"), 0)).toEqual([["end", 10.4]]);
  });
  it("a clip that ended just past the gap gets its end back", () => {
    expect(follow(clip(5, 10.1, "we are done"), 0.5)).toEqual([["end", 10.1]]);
  });
  it("what no one word settles is left, and said", () => {
    expect(follow(clip(5, 9.9, "of both"), 0)).toEqual(["clip at 1:00: ends in the turn, and its last word is on both tracks or neither: left alone, listen"]);
    expect(follow(clip(5, 15, "a long one"), 0.5)).toEqual(["clip at 1:00: holds both phrases, so it plays 0.50 s longer"]);
    expect(follow(clip(9.5, 15, "done and"), 0.5)).toEqual(["clip at 1:00: starts on adam's word and runs over the gap, so it plays 0.50 s longer"]);
  });
  it("a clip away from the turn, or a new one, is not mentioned", () => {
    expect(follow(clip(20, 25, "later"), 0)).toEqual([]);
    expect(edgesAfterSpread([], [clip(9.7, 15, "Right")], tracks, plan)).toEqual([]);
  });
});
