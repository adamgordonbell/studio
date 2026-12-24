/**
 * set-track-words-keeps.test.ts — what `setTrackWords` must leave as it was.
 *
 *   - a word the edit does not move keeps what the app stored on it besides text and times
 *     (`attrs`, `tag`, `extra`); a word it changes does not inherit another word's;
 *   - a clip struck through (`isBlocked`) gets its new words too;
 *   - the Transcript has every word of the recording, each apart from the next;
 *   - a clip no word falls in keeps its blank text (" ", as the app writes it) rather than "".
 */
import { wordsEq } from "../lib/store/sequence-alignment.js";
import { asTrack } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import { applyEdits } from "../lib/store/apply-edits.js";
import { resolveProject, makeTau } from "../lib/doc-helpers.js";
import { carryRecordingWordsEdit, setTrackWordsEdit } from "../lib/recording-words.js";
import type { DescriptDocument, AlignmentWord, MediaRef, ResolvedTrack } from "../lib/types.js";
import { validateDrift } from "../lib/validate-drift.js";
import { asTrackWords } from "../lib/text-layer.js";

const uid = () => crypto.randomUUID();
const REF = "trk";
const ALIGN: AlignmentWord[] = [
  { word: "one", startTime: 0.1, endTime: 0.4, attrs: 4, tag: { category: "sound" as const, label: "t1" }, extra: { k: 1 } },
  { word: "two", startTime: 0.5, endTime: 0.9, attrs: 2 },
  { word: "three", startTime: 2.6, endTime: 2.9 },
];

function doc(): DescriptDocument {
  const clipA = Object.assign(makeTau({ text: "one two\n", mediaRefId: REF, offset: asTrack(0), duration: 1 }), { id: "a" });
  const blank = Object.assign(makeTau({ text: " ", mediaRefId: REF, offset: asTrack(1.2), duration: 0.8 }), { id: "blank" }); // audio, no words
  const clipB = Object.assign(makeTau({ text: "three\n", mediaRefId: REF, offset: asTrack(2.5), duration: 1 }), { id: "b" });
  return {
    documentVersion: 1, projectId: "p", voices: [], compositions: [],
    mediaLibrary: { mediaRefs: [{ id: REF, audio: { duration: 4 }, voiceover: { metadata: { alignment: structuredClone(ALIGN) } } } as MediaRef] },
    sequenceScenes: [{ id: "sc", name: "sc", type: "sequence", timeline: { id: uid(), superTau: { id: uid(), taus: [clipA, blank, clipB] } } }],
    transcripts: [{ id: uid(), name: REF, type: "transcript", transcriptVoiceoverRefId: REF,
      timeline: { id: uid(), superTau: { id: uid(), taus: [makeTau({ text: "one two three\n", mediaRefId: REF, offset: asTrack(0), duration: 4 })] } } }],
  };
}

describe("setTrackWords keeps what it does not change", () => {
  it("unmoved words keep attrs/tag/extra; a changed word gets none; a blank wordless clip stays blank", () => {
    const p = resolveProject(doc());
    const words = asTrackWords(p.tracks[0].formattedWords.map((w) =>
      w.bare === "two" ? { ...w, startTime: 0.55 } : w.bare === "three" ? { ...w, formatted: "Three", trailing: "\n" } : w,
    ));
    const r = applyEdits(p, [setTrackWordsEdit(p.tracks[0], words)]);
    const al = r.mediaRefById.get(REF)!.voiceover!.metadata!.alignment!;
    expect(al[0]).toMatchObject({ word: "one", attrs: 4, tag: { category: "sound" as const, label: "t1" }, extra: { k: 1 } });
    expect(al[1].startTime).toBe(0.55);
    expect(al[1].attrs).toBeUndefined(); // re-timed: not the stored word any more
    expect(al[2].attrs).toBeUndefined();
    const taus = r.tracks[0].scene.timeline.superTau.taus;
    expect(taus.find((t) => t.id === "blank")!.text.string).toBe(" ");
    expect(taus.find((t) => t.id === "b")!.text.string).toBe("Three\n");
  });

  it("a word in other capitals, in the same place, keeps them too", () => {
    const p = resolveProject(doc());
    const r = applyEdits(p, [setTrackWordsEdit(p.tracks[0], asTrackWords(p.tracks[0].formattedWords.map((w) => (w.bare === "one" ? { ...w, bare: "One", formatted: "One" } : w))))]);
    expect(r.mediaRefById.get(REF)!.voiceover!.metadata!.alignment![0]).toMatchObject({ word: "One", attrs: 4, tag: { category: "sound" as const, label: "t1" }, extra: { k: 1 } });
  });

  it.each([
    ["setTrackWordsEdit", (t: ResolvedTrack) => setTrackWordsEdit(t, t.formattedWords)],
    ["carryRecordingWordsEdit", (t: ResolvedTrack) => carryRecordingWordsEdit(t, t, (w) => w)],
  ] as const)("%s: the Transcript keeps the track's last played word apart from an unplayed one after it", (_name, edit) => {
    const d = doc();
    d.sequenceScenes![0].timeline.superTau.taus.find((t) => t.id === "b")!.isBlocked = true;
    const p = resolveProject(d);
    expect(applyEdits(p, [edit(p.tracks[0])]).doc.transcripts![0].timeline.superTau.taus[0].text.string.split(/\s+/)).toEqual(["one", "two", "three"]);
  });

  it("a struck clip gets the new words like any other, so un-striking it is no drift", () => {
    const d = doc();
    d.sequenceScenes![0].timeline.superTau.taus.find((t) => t.id === "b")!.isBlocked = true;
    const p = resolveProject(d);
    const r = applyEdits(p, [carryRecordingWordsEdit(p.tracks[0], p.tracks[0], (w) => (w.bare === "three" ? { ...w, bare: "tree", formatted: "Tree" } : w))]);
    const b = r.tracks[0].scene.timeline.superTau.taus.find((t) => t.id === "b")!;
    expect(b.text.string.trim()).toBe("Tree");
    b.isBlocked = false;
    expect(validateDrift(resolveProject(r.doc))).toEqual([]);
  });
});

it("a word is the same one whatever order its own data's keys are in, and another when that data differs", () => {
  const word = (extra?: unknown) => ({ word: "one", startTime: 0.1, endTime: 0.4, extra });
  expect(wordsEq(word({ k: 1, l: [{ m: 2, n: 3 }] }), word({ l: [{ n: 3, m: 2 }], k: 1 }))).toBe(true);
  for (const other of [undefined, null, {}, { k: 1 }, { k: 1, l: [{ m: 2, n: 4 }] }, { k: 1, l: { 0: { m: 2, n: 3 } } }]) {
    expect(wordsEq(word({ k: 1, l: [{ m: 2, n: 3 }] }), word(other)), JSON.stringify(other)).toBe(false);
  }
});
