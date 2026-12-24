/**
 * lane-words.test.ts — every word of a track has a state on its lane (lib/fst/lane-words.ts).
 */
import { describe, it, expect } from "vitest";
import type { SeqT } from "../lib/clock-types.js";
import { laneWords } from "../lib/fst/lane-words.js";
import type { FormattedWord, ResolvedTrack } from "../lib/types.js";

type W = [string, number, number];
type Clip = [offset: number, duration: number] | number;   // a number: a silence that long
const SPEAKER = { speakerId: "adam" };
const word = ([bare, startTime, endTime]: W, speaker = SPEAKER) => ({ bare, startTime, endTime, speaker });
const said = (ws: W[], speaker = SPEAKER) => ws.map((w) => word(w, speaker)) as unknown as FormattedWord<SeqT>[];
/** A track whose clips are `clips`, playing the words of `all` any of them overlaps. */
const track = (clips: Clip[], all: W[]): ResolvedTrack => ({
  scene: { timeline: { superTau: { taus: clips.map((c, i) => ({ id: `t${i}`, audioSegment: typeof c === "number" ? { offset: 0, duration: c, gain: 0 } : { mediaRefId: "r", offset: c[0], duration: c[1], gain: 1 } })) } } },
  alignment: all.map(([w, startTime, endTime]) => ({ word: w, startTime, endTime, speaker: SPEAKER })),
  formattedWords: all.filter(([, s, e]) => clips.some((c) => typeof c !== "number" && s < c[0] + c[1] && e > c[0])).map((w) => word(w)),
}) as unknown as ResolvedTrack;
const states = (tr: ResolvedTrack, seq: FormattedWord<SeqT>[] | undefined) => laneWords(tr, 0, seq).map((w) => `${w.w}@${w.t} ${w.state}`);

describe("laneWords", () => {
  const all: W[] = [["so", 1, 2], ["it's", 10.5, 11], ["like", 11.5, 12.5], ["that", 14, 15]];
  it("a word under a silence is there, at its place, and one the silence cuts into says so", () => {
    expect(states(track([[0, 10], 2, [12, 8]], all), said(all))).toEqual(["so@1 played", "it's@10.5 silenced", "like@11.5 cut", "that@14 played"]);
  });
  it("a word the sequence does not have is dominated", () => {
    expect(states(track([[0, 20]], all), said([all[0], all[3]]))).toEqual(["so@1 played", "it's@10.5 dominated", "like@11.5 dominated", "that@14 played"]);
  });
  it("the same word from another speaker at that time is not this one", () => {
    expect(states(track([[0, 20]], [all[0]]), said([all[0]], { speakerId: "don" }))).toEqual(["so@1 dominated"]);
  });
  it("two clips that play on without a break cut nothing", () => {
    expect(states(track([[0, 12], [12, 8]], all), said(all))[2]).toBe("like@11.5 played");
  });
  it("a silenced word on a shifted track is placed by the clips around it", () => {
    expect(states(track([3, [0, 10], 2, [12, 8]], [all[1]]), [])).toEqual(["it's@13.5 silenced"]);
  });
  it("a track in no sequence has nothing dominated", () => {
    expect(states(track([[0, 20]], all), undefined).every((s) => s.endsWith("played"))).toBe(true);
  });
});
