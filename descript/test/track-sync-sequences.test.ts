/**
 * track-sync-sequences.test.ts — track-sync pairs only tracks that share a sequence.
 *
 * Each sequence has its own clock; "co-timed" is a relation between the tracks of ONE
 * sequence. ep125 draft6 has interview (adam+gwyn) and a solo narration sequence, and
 * pairing "adam" with "adam narration" reported a 54-minute, 23s "desync" ERROR (twice,
 * once per interview track) that no edit could ever fix.
 */
import { describe, it, expect, vi } from "vitest";
import type { ResolvedProject, DescriptDocument } from "../lib/types.js";
import { runRule } from "../lib/lint/inputs.js";

/** A track whose scene plays its source from `srcOffset` (sequence 0 = source srcOffset). */
const mkTrack = (ref: string, speakerId: string, srcOffset: number): ResolvedProject["tracks"][number] =>
  ({
    scene: { id: `scene-${ref}`, name: ref, timeline: { superTau: { taus: [{ id: `st-${ref}`, audioSegment: { mediaRefId: ref, offset: srcOffset, duration: 300 } }] } } },
    mediaRef: { id: ref, name: ref },
    formattedWords: [{ bare: "x", startTime: 0, endTime: 1, speaker: { speakerId } }],
  }) as unknown as ResolvedProject["tracks"][number];

const a = mkTrack("srcA", "sA", 0);
const b = mkTrack("srcB", "sB", 0);
const n = mkTrack("srcN", "sN", 25); // on its own clock: 25s "off" the interview tracks
const voiceMap = { byId: new Map([["sA", "adam"], ["sB", "gwyn"], ["sN", "adam narration"]]) };
let PROJECT: ResolvedProject;

vi.mock("../lib/doc-helpers.js", async (orig) => ({
  ...(await orig<typeof import("../lib/doc-helpers.js")>()),
  resolveProject: () => PROJECT,
}));
const { trackSyncRule } = await import("../lib/lint/rules/track-sync.js");
const DOC = {} as DescriptDocument;
const pairs = () => runRule(trackSyncRule, DOC).map((i) => `${(i.data as { trackA: string }).trackA}+${(i.data as { trackB: string }).trackB}`);

describe("track-sync — pairs within a sequence only", () => {
  it("two sequences: the narration track is never paired with the interview tracks", () => {
    PROJECT = {
      tracks: [a, b, n],
      sequences: [
        { mediaRef: { id: "INT" }, tracks: [a, b] },
        { mediaRef: { id: "NAR" }, tracks: [n] },
      ],
      voiceMap,
    } as unknown as ResolvedProject;
    expect(pairs()).toEqual([]);
  });

  it("one sequence over all three: the offset track is flagged against both, as before", () => {
    PROJECT = { tracks: [a, b, n], sequences: [{ mediaRef: { id: "SEQ" }, tracks: [a, b, n] }], voiceMap } as unknown as ResolvedProject;
    expect(pairs()).toEqual(["adam+adam narration", "gwyn+adam narration"]);
  });

  it("a track in no sequence keeps the old pair-with-everything behaviour", () => {
    PROJECT = { tracks: [a, b, n], sequences: [{ mediaRef: { id: "INT" }, tracks: [a, b] }], voiceMap } as unknown as ResolvedProject;
    expect(pairs()).toEqual(["adam+adam narration", "gwyn+adam narration"]);
  });
});
