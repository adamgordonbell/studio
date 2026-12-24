/** lint-alignment-word-overlong.test.ts — one finding per overlong word, which names every clip that plays on past it. */
import { describe, expect, it } from "vitest";
import { asRef } from "../lib/clock-types.js";
import { makeTau } from "../lib/doc-helpers.js";
import { findingTier } from "../lib/fst/tier.js";
import { runRule } from "../lib/lint/index.js";
import { alignmentWordOverlongRule } from "../lib/lint/rules/alignment-word-overlong.js";
import { aboutOf } from "../lib/lint/subject.js";
import type { DescriptDocument } from "../lib/types.js";

const word = (w: string, startTime: number, endTime: number) => ({ word: w, startTime, endTime });

/** One recording, and compositions of clips of it, each `[offset, duration]`. */
function docOf(alignment: ReturnType<typeof word>[], comps: [number, number][][]): DescriptDocument {
  return {
    documentVersion: "134.0.0", projectId: "p", sequenceScenes: [], transcripts: [],
    mediaLibrary: { mediaRefs: [{ id: "r", audio: { duration: 300 }, voiceover: { metadata: { alignment } } }] },
    compositions: comps.map((clips, n) => ({ id: `c${n}`, name: `comp ${n}`, timeline: { id: `t${n}`, superTau: { id: `s${n}`, taus: clips.map(([at, d]) => makeTau({ text: "x", offset: asRef(at), duration: d, mediaRefId: "r" })) } } })),
  } as unknown as DescriptDocument;
}
const found = (doc: DescriptDocument) => runRule(alignmentWordOverlongRule, doc);
const past = (doc: DescriptDocument) => found(doc).map((i) => [i.data.word, ...i.data.plays.map((p) => `${p.comp} ${p.past.toFixed(1)}`)]);

const WORDS = [word("so", 0, 0.4), word("yeah", 1, 9), word("right", 10, 10.4), word("okay", 20, 23)];

describe("alignment-word-overlong", () => {
  it("one finding for each word, known apart by the word and not by what it says", () => {
    const issues = found(docOf(WORDS, []));
    expect(issues.map((i) => [i.data.word, i.data.start, i.data.end])).toEqual([["yeah", 1, 9], ["okay", 20, 23]]);
    expect(new Set(issues.map(aboutOf)).size).toBe(2);
  });

  it("names each clip that ends on the word and plays on past where it can end, once per clip", () => {
    expect(past(docOf(WORDS, [[[0, 9], [20, 2.5]], [[0.5, 7]]]))).toEqual([["yeah", "comp 0 6.0", "comp 1 4.5"], ["okay"]]);
  });

  it("not a clip with a later word in it, nor one that ends with the word", () => {
    expect(past(docOf(WORDS, [[[0, 11], [0, 3.5]]]))).toEqual([["yeah"], ["okay"]]);
  });

  it("is worth a listen only where a clip plays on past it", () => {
    const tiers = found(docOf(WORDS, [[[0, 9]]])).map(({ rule, severity, data }) => findingTier({ rule, severity, ...data }));
    expect(tiers).toEqual(["check", "info"]);
  });
});
