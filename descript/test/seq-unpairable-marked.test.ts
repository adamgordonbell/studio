/**
 * A stored combined transcript that does not pair with its alignment is SAID to be so: the
 * sequence reads as derived from the tracks, the seq-text-unpairable lint fires, and the words
 * come from the roll-up with their punctuation. (The stored path used to fall back to raw
 * alignment words, as a track does, so the mark could never be set.)
 */
import { asRef } from "../lib/clock-types.js";
import { describe, expect, it } from "vitest";
import { resolveProject, makeTau } from "../lib/doc-helpers.js";
import { seqTextUnpairableRule } from "../lib/lint/rules/seq-text-unpairable.js";
import type { DescriptDocument, AlignmentWord } from "../lib/types.js";

function doc(combinedText: string): DescriptDocument {
  const w = (word: string, start: number, spk: string): AlignmentWord => ({ word, startTime: start, endTime: start + 0.3, speaker: { speakerId: spk } });
  const tl = (text: string, ref: string, id: string) => ({ id: `${id}-tl`, superTau: { id: `${id}-st`, taus: [Object.assign(makeTau({ text, mediaRefId: ref, offset: asRef(0), duration: 12 }), { id: `${id}-tau` })] } });
  const a = [w("alpha", 0, "spkA"), w("bravo", 0.4, "spkA"), w("charlie", 1.0, "spkA")];
  const b = [w("echo", 2.0, "spkB"), w("foxtrot", 2.4, "spkB")];
  const ref = (id: string, alignment: AlignmentWord[], trackSceneIds?: string[]) => ({ id, audio: { duration: 12, ...(trackSceneIds ? { trackSceneIds } : {}) }, voiceover: { metadata: { alignment } } });
  return {
    documentVersion: 1, projectId: "p",
    voices: [{ id: "spkA", name: "adam" }, { id: "spkB", name: "don" }],
    mediaLibrary: { mediaRefs: [ref("trkA", a), ref("trkB", b), ref("combined", [...a, ...b], ["sceneA", "sceneB"])] },
    compositions: [],
    sequenceScenes: [
      { id: "sceneA", name: "sceneA", type: "sequence", timeline: tl("Alpha, bravo charlie.\n", "trkA", "sceneA") },
      { id: "sceneB", name: "sceneB", type: "sequence", timeline: tl("Echo foxtrot!\n", "trkB", "sceneB") },
    ],
    transcripts: [
      { id: "tA", name: "trkA", type: "transcript", transcriptVoiceoverRefId: "trkA", timeline: tl("Alpha, bravo charlie.\n", "trkA", "tA") },
      { id: "tB", name: "trkB", type: "transcript", transcriptVoiceoverRefId: "trkB", timeline: tl("Echo foxtrot!\n", "trkB", "tB") },
      { id: "tC", name: "main", type: "transcript", transcriptVoiceoverRefId: "combined", timeline: tl(combinedText, "combined", "tC") },
    ],
  } as unknown as DescriptDocument;
}

describe("a sequence whose stored text does not pair", () => {
  it("pairable text: the stored words, formatted, not derived", () => {
    const seq = resolveProject(doc("Alpha, bravo charlie.\nEcho foxtrot!\n")).sequences[0];
    expect(seq.wordsAreDerived).toBe(false);
    expect(seq.formattedWords.map((w) => w.formatted).join(" ")).toBe("Alpha, bravo charlie. Echo foxtrot!");
  });
  it("unpairable text (an extra word): marked derived, the lint fires, words come from the tracks with punctuation", () => {
    const p = resolveProject(doc("Alpha, bravo zulu charlie.\nEcho foxtrot!\n"));
    const seq = p.sequences[0];
    expect(seq.wordsAreDerived).toBe(true);
    expect(seqTextUnpairableRule.check({ project: p } as never).length).toBe(1);
    expect(seq.formattedWords.map((w) => w.formatted).join(" ")).toBe("Alpha, bravo charlie. Echo foxtrot!");
  });
});
