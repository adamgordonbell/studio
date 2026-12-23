/**
 * render-taus-from-words.test.ts — regression guard for tau text drifting from track words after a re-render.
 *
 * `setTrackWords` re-renders each track tau's text from the new alignment via
 * `renderTrackClips`. The bug: it assigned words to taus by raw startTime
 * containment AND didn't skip silence-spacer taus (only `isScriptClip`). On a
 * split + spacered track that disagreed with the READ path
 * (`formattedWordsForTrack` → `sliceFormattedWords`, 50%-occupancy), so:
 *   1. a spacer at offset 0 scooped every word in [0, its duration], and
 *   2. a word straddling a tau boundary was written into the wrong tau, then
 *      dropped on read-back (its text didn't match the occupancy slice).
 * On the real 123 project this collapsed the combined rollup 23387 → 11905.
 *
 * The fix renders taus with the SAME 50%-occupancy slice the read path uses and
 * skips spacers (`!seg?.mediaRefId`). This test builds a minimal split+spacered
 * track with a boundary-straddling word and asserts no words are lost and the
 * spacer stays empty. It fails on the pre-fix code and passes on the fix.
 */
import { asTrack } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import { applyEdits } from "../lib/store/apply-edits.js";
import { resolveProject, makeTau } from "../lib/doc-helpers.js";
import type { Edit } from "../lib/store/types.js";
import { setTrackWordsEdit } from "../lib/recording-words.js";
import type { DescriptDocument, AlignmentWord, SequenceScene, MediaRef, Transcript, Tau } from "../lib/types.js";

const uid = () => crypto.randomUUID();
const w = (word: string, startTime: number, endTime: number): AlignmentWord => ({ word, startTime, endTime });

/** Source alignment: `edge` straddles the split at t=2.0 (0.15s in A, 0.35s in B → 70% B). */
const ALIGN: AlignmentWord[] = [
  w("one", 0.1, 0.4),
  w("two", 0.5, 0.9),
  w("edge", 1.85, 2.35),
  w("three", 2.6, 2.9),
  w("four", 3.0, 3.3),
];
const BARES = ALIGN.map((a) => a.word);
const REF = "trk";
const SPACER_ID = "sc-spacer";

/** A track whose timeline splits the [0,4] source into two audio taus with a
 * silence spacer between — the shape that surfaced the bug. Tau text starts as
 * a placeholder so setTrackWords must re-derive it. */
function splitScene(): SequenceScene {
  // Initial text matches the 50%-occupancy split (`edge` reads into B): the edit
  // must PRESERVE this, not corrupt it.
  const audioA = Object.assign(makeTau({ text: "one two ", mediaRefId: REF, offset: asTrack(0), duration: 2 }), { id: "sc-a" });
  const spacer = Object.assign(makeTau({ text: " ", offset: asTrack(0), duration: 0.5 }), { id: SPACER_ID }); // no mediaRefId
  const audioB = Object.assign(makeTau({ text: "edge three four", mediaRefId: REF, offset: asTrack(2), duration: 2 }), { id: "sc-b" });
  return {
    id: "sc", name: "sc", type: "sequence",
    timeline: { id: uid(), superTau: { id: uid(), taus: [audioA, spacer, audioB] } },
  };
}

function buildDoc(): DescriptDocument {
  return {
    documentVersion: 1, projectId: "cid", voices: [],
    mediaLibrary: { mediaRefs: [{ id: REF, audio: { duration: 4 }, voiceover: { metadata: { alignment: ALIGN } } } as MediaRef] },
    compositions: [],
    sequenceScenes: [splitScene()],
    transcripts: [trackTranscript()],
  };
}

/** A standalone transcript for REF (track resolution requires one). */
function trackTranscript(): Transcript {
  return {
    id: uid(), name: REF, type: "transcript", transcriptVoiceoverRefId: REF,
    timeline: { id: uid(), superTau: { id: uid(), taus: [makeTau({ text: "one two edge three four", mediaRefId: REF, offset: asTrack(0), duration: 4 })] } },
  };
}

const spacerOf = (p: { tracks: { scene: SequenceScene }[] }): Tau =>
  p.tracks[0].scene.timeline.superTau.taus.find((t: Tau) => t.id === SPACER_ID)!;

describe("renderTrackClips — split + spacered track", () => {
  it("keeps every word across a tau boundary and never scoops words into a spacer", () => {
    const project = resolveProject(buildDoc());
    // sanity: fixture resolves the split track and reads all 5 words to start
    expect(project.tracks).toHaveLength(1);
    expect(project.tracks[0].formattedWords.map((x) => x.bare)).toEqual(BARES);

    const edits: Edit[] = [setTrackWordsEdit(project.tracks[0], project.tracks[0].formattedWords)];
    const result = applyEdits(project, edits);

    // 1) no word dropped on the boundary — the read path recovers all five
    expect(result.tracks[0].formattedWords.map((x) => x.bare)).toEqual(BARES);
    // 2) the silence spacer did not scoop "one" (or any word) into its text
    expect(spacerOf(result).text.string.trim()).toBe("");
  });
});
