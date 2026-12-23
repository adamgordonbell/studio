/** seq-solo-word-dropped: a word on a track, missing from the combined text, with nobody over it. */
import { asRef } from "../lib/clock-types.js";
import { describe, expect, it } from "vitest";
import { seqSoloWordDroppedRule } from "../lib/lint/rules/seq-solo-word-dropped.js";
import { lintInputs } from "../lib/lint/inputs.js";
import { appRollup, type RollWord } from "../lib/text/app-rollup.js";
import { makeTau } from "../lib/doc-helpers.js";
import type { DescriptDocument, AlignmentWord } from "../lib/types.js";

const w = (word: string, start: number, spk: string, len = 0.3): AlignmentWord => ({ word, startTime: start, endTime: start + len, speaker: { speakerId: spk } });

/** adam: alpha bravo charlie delta; don: echo (over bravo) … foxtrot. `combined` is what the sequence stores. */
function doc(combined: AlignmentWord[], charlieAt = 1.0): DescriptDocument {
  const tl = (text: string, ref: string, id: string) => ({ id: `${id}-tl`, superTau: { id: `${id}-st`, taus: [Object.assign(makeTau({ text, mediaRefId: ref, offset: asRef(0), duration: 12 }), { id: `${id}-tau` })] } });
  const a = [w("alpha", 0, "spkA"), w("bravo", 0.4, "spkA"), w("charlie", charlieAt, "spkA"), w("delta", 1.4, "spkA")];
  const b = [w("echo", 0.45, "spkB"), w("foxtrot", 4.0, "spkB")];
  const ref = (id: string, alignment: AlignmentWord[], trackSceneIds?: string[]) => ({ id, audio: { duration: 12, ...(trackSceneIds ? { trackSceneIds } : {}) }, voiceover: { metadata: { alignment } } });
  const text = (ws: AlignmentWord[]) => ws.map((x) => x.word).join(" ") + "\n";
  return {
    documentVersion: 1,
    projectId: "p",
    voices: [
      { id: "spkA", name: "adam" },
      { id: "spkB", name: "don" },
    ],
    mediaLibrary: { mediaRefs: [ref("trkA", a), ref("trkB", b), ref("combined", combined, ["sceneA", "sceneB"])] },
    compositions: [],
    sequenceScenes: [
      { id: "sceneA", name: "adam", type: "sequence", timeline: tl(text(a), "trkA", "sceneA") },
      { id: "sceneB", name: "don", type: "sequence", timeline: tl(text(b), "trkB", "sceneB") },
    ],
    transcripts: [
      { id: "tA", name: "trkA", type: "transcript", transcriptVoiceoverRefId: "trkA", timeline: tl(text(a), "trkA", "tA") },
      { id: "tB", name: "trkB", type: "transcript", transcriptVoiceoverRefId: "trkB", timeline: tl(text(b), "trkB", "tB") },
      { id: "tC", name: "main", type: "transcript", transcriptVoiceoverRefId: "combined", timeline: tl(text(combined), "combined", "tC") },
    ],
  } as unknown as DescriptDocument;
}
const check = (combined: AlignmentWord[], charlieAt?: number) => seqSoloWordDroppedRule.check(lintInputs({ doc: doc(combined, charlieAt) }));

describe("seq-solo-word-dropped", () => {
  it("is silent when only an overlapped word is missing from the combined text", () => {
    // don's "echo" lost to adam's "bravo": a crosstalk choice
    expect(check([w("alpha", 0, "spkA"), w("bravo", 0.4, "spkA"), w("charlie", 1.0, "spkA"), w("delta", 1.4, "spkA"), w("foxtrot", 4.0, "spkB")])).toEqual([]);
  });

  it("a word kept at a time that differs only by float noise is kept", () => {
    // 1.325 and 1.3250000000000002 are one time reached by two sums; as toFixed(2) keys they were
    // "1.32" and "1.33", and the word was reported dropped (every such word after a clip split)
    const all = (t: number) => [w("alpha", 0, "spkA"), w("bravo", 0.4, "spkA"), w("charlie", t, "spkA"), w("delta", 1.4, "spkA"), w("foxtrot", 4.0, "spkB")];
    expect(check(all(1.3250000000000002), 1.325)).toEqual([]);
    expect(check(all(1.325), 1.3250000000000002)).toEqual([]);
  });

  it("reports words nobody talked over, one row per run", () => {
    const issues = check([w("alpha", 0, "spkA"), w("bravo", 0.4, "spkA"), w("echo", 0.45, "spkB")]);
    expect(issues.map((i) => [i.data.track, i.data.words, i.data.seqStart])).toEqual([
      ["adam", "charlie delta", 1.0],
      ["don", "foxtrot", 4.0],
    ]);
  });
});

describe("appRollup: silence never swallows a word (rule 3)", () => {
  const ph = (s: number, e: number): RollWord => ({ word: "<PLACEHOLDER>", startTime: s, endTime: e, placeholder: true });
  const real = (word: string, s: number, e: number): RollWord => ({ word, startTime: s, endTime: e });
  // ep122 rebuild, 120:58: Don alone, Adam's track silent. the two tracks' gap placeholders
  // compete, Adam's 0.91–1.16 wins, and Don's "They" starts at 1.12, before it ends.
  const tracks = () => [
    { alignment: [ph(0.16, 0.41), ph(0.41, 0.66), ph(0.66, 0.91), ph(0.91, 1.16), ph(1.16, 1.41), ph(1.41, 1.66)], energies: new Array<number>(20).fill(10) },
    { alignment: [real("losers", 0, 0.44), ph(0.44, 0.69), ph(0.69, 0.94), real("They", 1.12, 1.26), real("said", 1.3, 1.48)], energies: new Array<number>(20).fill(5) },
  ];
  it("the app's merge lets the placeholder swallow the word", () => {
    expect(appRollup(tracks(), { hz: 10, silenceSwallows: true }).map((p) => p.word.word)).toEqual(["losers", "said"]);
  });
  it("ours keeps it", () => {
    expect(appRollup(tracks(), { hz: 10 }).map((p) => p.word.word)).toEqual(["losers", "They", "said"]);
  });

});
