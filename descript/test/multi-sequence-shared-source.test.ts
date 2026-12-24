/**
 * multi-sequence-shared-source.test.ts — a source ref shared by two sequences.
 *
 * Layer 1 (the raw file + its alignment) is SHARED; layer 2 (the SequenceScene) is copied per
 * sequence (docs/document-format.md → "The four layers" → Sharing, verified on ep118). So a
 * `setTrackWords` edit to one source ref must (A) re-render EVERY SequenceScene that reads it and
 * (B) be rolled up into EVERY sequence built on it — not just the first / the picked one.
 */
import { asTrack } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import { applyEdits } from "../lib/store/apply-edits.js";
import { textProblems } from "../lib/checked-clips.js";
import { resolveProject, makeTau } from "../lib/doc-helpers.js";
import type {
  DescriptDocument, AlignmentWord, SequenceScene, Transcript, MediaRef, ResolvedProject, FormattedWord,
} from "../lib/types.js";
import type { Edit } from "../lib/store/types.js";
import { setTrackWordsEdit } from "../lib/recording-words.js";
import { asTrackWords } from "../lib/text-layer.js";

const word = (w: string, s: number, e: number): AlignmentWord => ({ word: w, startTime: s, endTime: e });
const fw = (bare: string, s: number, e: number, formatted = bare): FormattedWord =>
  ({ bare, formatted, trailing: " ", startTime: s, endTime: e });

function scene(sceneId: string, mediaRefId: string, text: string): SequenceScene {
  return {
    id: sceneId, name: sceneId, type: "sequence",
    timeline: { id: crypto.randomUUID(), superTau: { id: crypto.randomUUID(),
      taus: [makeTau({ text, mediaRefId, offset: asTrack(0), duration: 100 })] } },
  };
}
function transcript(mediaRefId: string, text: string): Transcript {
  return { id: crypto.randomUUID(), name: mediaRefId, type: "transcript", transcriptVoiceoverRefId: mediaRefId,
    timeline: { id: crypto.randomUUID(), superTau: { id: crypto.randomUUID(), taus: [makeTau({ text, mediaRefId, offset: asTrack(0), duration: 100 })] } } };
}
function mediaRef(id: string, alignment: AlignmentWord[], trackSceneIds?: string[]): MediaRef {
  return { id, audio: { duration: 100, ...(trackSceneIds ? { trackSceneIds } : {}) }, voiceover: { metadata: { alignment } } };
}

/** One source ref (`src`) → two SequenceScenes → two single-track sequences. */
function buildSharedSource(): ResolvedProject {
  const align = [word("hello", 0, 1), word("world", 1, 2), word("cloud", 2, 3)];
  const text = "hello world cloud\n";
  const doc: DescriptDocument = {
    documentVersion: 1, projectId: "test", voices: [], compositions: [],
    mediaLibrary: { mediaRefs: [
      mediaRef("src", align),
      mediaRef("seqA", [...align], ["sceneA"]),
      mediaRef("seqB", [...align], ["sceneB"]),
    ] },
    sequenceScenes: [scene("sceneA", "src", text), scene("sceneB", "src", text)],
    transcripts: [transcript("src", text), transcript("seqA", text), transcript("seqB", text)],
  };
  return resolveProject(doc);
}

describe("setTrackWords on a source shared by two sequences", () => {
  it("re-renders every consuming scene AND rolls up every affected sequence", () => {
    const project = buildSharedSource();

    // sanity: one source ref, two consuming tracks, two sequences
    expect(project.tracks.filter((t) => t.mediaRef.id === "src")).toHaveLength(2);
    expect(project.sequences).toHaveLength(2);

    const newWords = asTrackWords([fw("hello", 0, 1), fw("world", 1, 2), fw("claude", 2, 3, "Claude")]);
    const affected = project.sequences.filter((s) => s.tracks.some((t) => t.mediaRef.id === "src"));
    expect(affected).toHaveLength(2); // both sequences are backed by the shared source

    const edits: Edit[] = [
      setTrackWordsEdit(project.tracks.find((t) => t.mediaRef.id === "src")!, newWords),
      ...affected.map((s) => ({ type: "rebuildSequenceAlignment", sequenceMediaRefId: s.mediaRef.id }) as Edit),
    ];
    const result = applyEdits(project, edits);

    // (A) BOTH SequenceScenes re-rendered (not just the first) — fix in setTrackWords
    for (const sceneId of ["sceneA", "sceneB"]) {
      const t = result.tracks.find((x) => x.scene.id === sceneId)!;
      expect(t.scene.timeline.superTau.taus[0].text?.string).toContain("Claude");
    }

    // (B) BOTH sequences' combined alignments carry the corrected word — propagation
    for (const refId of ["seqA", "seqB"]) {
      const align = result.mediaRefById.get(refId)!.voiceover!.metadata!.alignment!;
      expect(align.some((a) => a.word === "claude")).toBe(true);
      expect(align.some((a) => a.word === "cloud")).toBe(false);
    }

    // no drift introduced anywhere
    expect(textProblems(result.doc)).toEqual([]);
  });

  it("leaves a sequence on a DIFFERENT source untouched", () => {
    // add a third sequence over an unrelated source; editing `src` must not touch it
    const project = buildSharedSource();
    const other = mediaRef("other", [word("foo", 0, 1), word("bar", 1, 2)]);
    const otherSeq = mediaRef("seqC", [word("foo", 0, 1), word("bar", 1, 2)], ["sceneC"]);
    (project.doc.mediaLibrary.mediaRefs as MediaRef[]).push(other, otherSeq);
    project.doc.sequenceScenes!.push(scene("sceneC", "other", "foo bar\n"));
    project.doc.transcripts!.push(transcript("other", "foo bar\n"), transcript("seqC", "foo bar\n"));
    const p2 = resolveProject(project.doc);

    const newWords = asTrackWords([fw("hello", 0, 1), fw("world", 1, 2), fw("claude", 2, 3, "Claude")]);
    const affected = p2.sequences.filter((s) => s.tracks.some((t) => t.mediaRef.id === "src"));
    expect(affected.map((s) => s.mediaRef.id).sort()).toEqual(["seqA", "seqB"]); // NOT seqC

    const result = applyEdits(p2, [
      setTrackWordsEdit(p2.tracks.find((t) => t.mediaRef.id === "src")!, newWords),
      ...affected.map((s) => ({ type: "rebuildSequenceAlignment", sequenceMediaRefId: s.mediaRef.id }) as Edit),
    ]);
    const seqC = result.mediaRefById.get("seqC")!.voiceover!.metadata!.alignment!;
    expect(seqC.map((a) => a.word)).toEqual(["foo", "bar"]); // untouched
  });
});
