/**
 * lint-tau-suspect-gap.test.ts — a stretch of a clip with no words is one row: the pause's when it is silent,
 * a gap's when it is not. And a clip that plays long past its last word is still reported once the bad word that
 * caused it has been repaired by a save (alignment-word-overlong names it only until then).
 */
import { asRef } from "../lib/clock-types.js";
import { describe, expect, it } from "vitest";
import { makeTau, resolveProject } from "../lib/doc-helpers.js";
import { allRules, runLint, runRule } from "../lib/lint/index.js";
import { missingText } from "../lib/lint/inputs.js";
import { tauSilenceRule } from "../lib/lint/rules/tau-silence.js";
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

const HZ = 100;
/** The recording heard throughout but for `quiet`, in its own seconds. */
function heard(...quiet: [number, number][]) {
  const rms = new Float64Array(300 * HZ).fill(0.3);
  for (const [a, b] of quiet) rms.fill(0.0001, Math.round(a * HZ), Math.round(b * HZ));
  return { mix: new Map([[REF, { rms, hz: HZ }]]) };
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
    const [gap] = runRule(tauSuspectGapRule, doc, heard());
    expect(gap?.data.maxGap).toBeCloseTo(27.5, 6); // from 102.5 to the clip's end
    expect(gap.data.compTimeEnd - gap.data.compTime).toBeCloseTo(27.5, 6);
  });
  it("a gap in a short clip is reported though one long clip is most of the composition", () => {
    const doc = docWith([word("so", 100, 101)], 5); // 4 s of it after its one word
    doc.compositions[0].timeline.superTau.taus.push(makeTau({ text: "a long one", offset: asRef(200), duration: 90, mediaRefId: REF }));
    expect(runRule(tauSuspectGapRule, doc, heard()).map((g) => g.data.compTime)).toEqual([9]);
  });
  it("a silence that long between two words of a clip is still a natural one", () => {
    expect(runRule(tauSuspectGapRule, docWith([word("so", 100, 100.4), word("yeah", 129, 130)], 30), heard())).toHaveLength(0);
  });
});

describe("a stretch with no words", () => {
  /** "so yeah", then 6 s with no word, 101 to 107 on the recording; it starts 9 s into the composition */
  const doc = () => docWith([word("so", 100, 100.5), word("yeah", 100.5, 101)], 7);
  const found = (...quiet: [number, number][]) => {
    const [gaps, pauses] = [tauSuspectGapRule, tauSilenceRule].map((r) => runRule(r as never, doc(), heard(...quiet)) as { data: { compTime: number; compTimeEnd: number }; message: string }[]);
    const at = (rows: typeof gaps) => rows.map((r) => [r.data.compTime, r.data.compTimeEnd].map((t) => +t.toFixed(1)));
    return { gaps: at(gaps), pauses: at(pauses), said: pauses.map((r) => / no words for .*/.exec(r.message)?.[0]), gapSaid: gaps.map((r) => r.message.split(" —")[0]) };
  };
  it("with sound all through is a gap", () => expect(found()).toEqual({ gaps: [[9, 15]], pauses: [], said: [], gapSaid: ["6.00s gap"] }));
  it("silent for most of it is the pause's row alone, which says there are no words", () =>
    expect(found([102, 107])).toEqual({ gaps: [], pauses: [[10, 15]], said: [" no words for 6.00s here"], gapSaid: [] }));
  it("silent for less than half is a gap where the sound is, beside the pause and not over it", () =>
    expect(found([101, 103])).toEqual({ gaps: [[11, 15]], pauses: [[9, 11]], said: [undefined], gapSaid: ["6.00s gap, 2.00s of it silent"] }));
  it("a longer one that is silent does not hide a shorter one that is not", () => {
    const two = docWith([word("so", 100, 100.5), word("yeah", 105.5, 106)], 9); // 5 s, then 3 s
    expect(runRule(tauSuspectGapRule, two, heard([100.5, 105.5])).map((g) => g.data.maxGap)).toEqual([3]);
  });
  it("is not judged where the audio is not at hand, and the run says so", () => {
    const run = (mix?: ReturnType<typeof heard>["mix"]) => runLint(doc(), allRules.filter((r) => r.name === "tau-suspect-gap"), { mix });
    for (const mix of [undefined, new Map([["another", { rms: new Float64Array(9), hz: HZ }]])]) {
      const { total, notRun } = run(mix);
      expect([total, missingText(notRun.get("tau-suspect-gap") ?? [])]).toEqual([0, "no mix audio"]);
    }
    expect(run(heard().mix).notRun.size).toBe(0);
  });
  it("one composition whose audio is missing is named, and the rest are judged", () => {
    const d = doc(), other = structuredClone(d.compositions[0]);
    Object.assign(other, { id: "c2", name: "other" });
    for (const t of other.timeline.superTau.taus) t.audioSegment!.mediaRefId = "gone";
    d.compositions.push(other);
    const { total, notRun } = runLint(d, allRules.filter((r) => r.name === "tau-suspect-gap"), heard());
    expect([total, missingText(notRun.get("tau-suspect-gap") ?? [])]).toEqual([1, "no mix audio for other"]);
  });
});
