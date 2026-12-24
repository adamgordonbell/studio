/**
 * lint-tau-suspect-gap.test.ts — a clip that plays long past its last word is still reported once
 * the bad word that caused it has been repaired by a save (alignment-word-overlong names it only until then).
 */
import { asRef } from "../lib/clock-types.js";
import { describe, expect, it } from "vitest";
import { makeTau, resolveProject } from "../lib/doc-helpers.js";
import { runRule } from "../lib/lint/index.js";
import { alignmentWordOverlongRule } from "../lib/lint/rules/alignment-word-overlong.js";
import { tauSuspectGapRule } from "../lib/lint/rules/tau-suspect-gap.js";
import type { DescriptDocument } from "../lib/types.js";

const REF = "ref-1";
const word = (w: string, startTime: number, endTime: number) => ({ word: w, startTime, endTime });

/** Four ordinary clips, then one whose words are `words` and which plays 100 to 100 + `length`. */
function docWith(words: ReturnType<typeof word>[], length: number): DescriptDocument {
  const plain = [0, 20, 40, 60].map((t) => ({ clip: makeTau({ text: "hello there", offset: asRef(t), duration: 2, mediaRefId: REF }), words: [word("hello", t, t + 1), word("there", t + 1, t + 2)] }));
  return {
    documentVersion: "134.0.0",
    projectId: "p",
    mediaLibrary: { mediaRefs: [{ id: REF, audio: { duration: 300 }, voiceover: { metadata: { alignment: [...plain.flatMap((p) => p.words), ...words] } } }] },
    sequenceScenes: [],
    transcripts: [],
    compositions: [{ id: "c", name: "draft", timeline: { id: "tl", superTau: { id: "st", taus: [...plain.map((p) => p.clip), makeTau({ text: "so yeah", offset: asRef(100), duration: length, mediaRefId: REF })] } } }],
  } as unknown as DescriptDocument;
}

/** The document as a save leaves it: its overlong words cut back to 2 s. */
const saved = (doc: DescriptDocument): DescriptDocument => resolveProject(doc).doc;

describe("a clip that plays on long after its last word", () => {
  const overlong = () => docWith([word("so", 100, 100.4), word("yeah", 100.5, 130)], 30);

  it("is named by the bad word's finding while the bad word is still in the document", () => {
    expect(runRule(alignmentWordOverlongRule, overlong()).map((i) => i.data.plays.map((p) => p.past))).toEqual([[expect.closeTo(27.5, 6)]]);
  });
  it("is a gap once a save has repaired the word", () => {
    const doc = saved(overlong());
    expect(runRule(alignmentWordOverlongRule, doc)).toHaveLength(0);
    const [gap] = runRule(tauSuspectGapRule, doc);
    expect(gap?.data.maxGap).toBeCloseTo(27.5, 6); // from 102.5 to the clip's end
    expect(gap.data.compTimeEnd - gap.data.compTime).toBeCloseTo(27.5, 6);
  });
  it("a gap in a short clip is reported though one long clip is most of the composition", () => {
    const doc = docWith([word("so", 100, 101)], 5); // 4 s of it after its one word
    doc.compositions[0].timeline.superTau.taus.push(makeTau({ text: "a long one", offset: asRef(200), duration: 90, mediaRefId: REF }));
    expect(runRule(tauSuspectGapRule, doc).map((g) => g.data.compTime)).toEqual([9]);
  });
  it("a silence that long between two words of a clip is still a natural one", () => {
    expect(runRule(tauSuspectGapRule, docWith([word("so", 100, 100.4), word("yeah", 129, 130)], 30))).toHaveLength(0);
  });
});
