/**
 * derive-src-words-by-ref.test.ts — the source lane's word overlay is per SEQUENCE.
 *
 * srcWords held every track's words with k = the PROJECT track index, and the lane drew
 * them only on sequences[0]'s lanes. On ep125 draft6 (interview adam+gwyn, solo narration)
 * that put the narrator's words in gwyn's band (k=2 clamped to the last lane) and none on
 * the narration ref. srcWordsByRef keys them by sequence ref with k = the lane index there.
 */
import { describe, it, expect } from "vitest";
import type { ResolvedProject } from "../lib/types.js";
import { buildSrcWords, buildSrcWordsByRef } from "../client/derive.js";

const mkTrack = (ref: string, words: [string, number, number][]): ResolvedProject["tracks"][number] =>
  ({
    scene: { id: `scene-${ref}`, name: ref, timeline: { superTau: { taus: [{ id: `st-${ref}`, audioSegment: { mediaRefId: ref, offset: 0, duration: 100 } }] } } },
    mediaRef: { id: ref, name: ref },
    alignment: words.map(([word, startTime, endTime]) => ({ word, startTime, endTime })),
    formattedWords: words.map(([bare, startTime, endTime]) => ({ bare, startTime, endTime })),
  }) as unknown as ResolvedProject["tracks"][number];
const a = mkTrack("srcA", [["hi", 1, 2]]);
const g = mkTrack("srcG", [["yo", 3, 4]]);
const n = mkTrack("srcN", [["once", 1.5, 2.5]]);

describe("buildSrcWordsByRef", () => {
  it("two sequences: each ref gets only its own tracks' words, k = lane in that sequence", () => {
    const p = { tracks: [a, g, n], sequences: [{ mediaRef: { id: "INT" }, tracks: [a, g], formattedWords: [] }, { mediaRef: { id: "NAR" }, tracks: [n], formattedWords: [] }] } as unknown as ResolvedProject;
    const by = buildSrcWordsByRef(p, buildSrcWords(p));
    expect(by.INT.map((w) => [w.w, w.k])).toEqual([["hi", 0], ["yo", 1]]);
    expect(by.NAR.map((w) => [w.w, w.k])).toEqual([["once", 0]]);
  });

  it("single sequence: the old srcWords list, unchanged, under its ref", () => {
    const p = { tracks: [a, g], sequences: [{ mediaRef: { id: "INT" }, tracks: [a, g], formattedWords: [] }] } as unknown as ResolvedProject;
    const all = buildSrcWords(p);
    expect(buildSrcWordsByRef(p, all)).toEqual({ INT: all });
  });
});
