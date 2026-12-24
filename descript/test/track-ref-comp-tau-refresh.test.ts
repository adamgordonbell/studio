/**
 * track-ref-comp-tau-refresh.test.ts — comp taus that reference a RAW TRACK ref.
 *
 * A composition tau normally references the combined sequence ref. A clip hand-spliced from a raw
 * track in the Descript UI references the TRACK's media ref instead: a transcript correction must
 * reach its text too (hit live: ep122 draft2-edited spliced tau, "spiral" vs corrected
 * "Skinner"), and a cut on the track must not, since the clip plays the recording.
 */
import { asTrack } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import { applyEdits } from "../lib/store/apply-edits.js";
import { textProblems } from "../lib/checked-clips.js";
import { resolveProject, makeTau } from "../lib/doc-helpers.js";
import type {
  DescriptDocument, AlignmentWord, SequenceScene, Transcript, MediaRef, ResolvedProject, FormattedWord, Composition,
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

/** One track ("src") rolled up into a combined sequence ("seq"), plus a
 *  composition with one sequence-ref tau AND one track-ref (spliced) tau.
 *  With `cutTrack`, the track timeline covers only [0,3) — "guy" is cut from
 *  the timeline but still present in the raw media/alignment the spliced tau
 *  plays. */
function buildProject(opts: { cutTrack?: boolean } = {}): ResolvedProject {
  const align = [word("hello", 0, 1), word("world", 1, 2), word("spiral", 2, 3), word("guy", 3, 4)];
  const text = "hello world spiral guy\n";
  const comp: Composition = {
    id: crypto.randomUUID(), name: "edited", type: "composition",
    timeline: { id: crypto.randomUUID(), superTau: { id: crypto.randomUUID(), taus: [
      Object.assign(makeTau({ text: "hello world ", mediaRefId: "seq", offset: asTrack(0), duration: 2 }), { id: "seq-tau" }),
      Object.assign(makeTau({ text: "spiral guy\n", mediaRefId: "src", offset: asTrack(2), duration: 2 }), { id: "spliced-tau" }),
    ] } },
  };
  const trackScene = opts.cutTrack
    ? {
        id: "sceneA", name: "sceneA", type: "sequence" as const,
        timeline: { id: crypto.randomUUID(), superTau: { id: crypto.randomUUID(),
          taus: [makeTau({ text: "hello world spiral\n", mediaRefId: "src", offset: asTrack(0), duration: 3 })] } },
      }
    : scene("sceneA", "src", text);
  const seqText = opts.cutTrack ? "hello world spiral\n" : text;
  const seqAlign = opts.cutTrack ? align.slice(0, 3) : [...align];
  const doc: DescriptDocument = {
    documentVersion: 1, projectId: "test", voices: [], compositions: [comp],
    mediaLibrary: { mediaRefs: [mediaRef("src", align), mediaRef("seq", seqAlign, ["sceneA"])] },
    sequenceScenes: [trackScene],
    transcripts: [transcript("src", text), transcript("seq", seqText)],
  };
  return resolveProject(doc);
}

const compTauText = (p: ResolvedProject, tauId: string): string => {
  for (const rc of p.compositions) {
    const t = rc.composition.timeline.superTau.taus.find((x) => x.id === tauId);
    if (t) return t.text.string;
  }
  throw new Error(`tau ${tauId} not found`);
};

describe("transcript correction reaches track-ref comp taus (lift path)", () => {
  it("setTrackWords + rebuildSequenceAlignment refreshes BOTH seq-ref and track-ref tau text", () => {
    const project = buildProject();
    const newWords: FormattedWord[] = [
      fw("hello", 0, 1), fw("world", 1, 2), fw("skinner", 2, 3, "Skinner"), fw("guy", 3, 4),
    ];
    const result = applyEdits(project, [
      setTrackWordsEdit(project.tracks[0], asTrackWords(newWords)),
      { type: "rebuildSequenceAlignment", sequenceMediaRefId: "seq" } as Edit,
    ]);

    // sequence-ref tau: already covered pre-fix, must keep working
    expect(compTauText(result, "seq-tau")).toContain("hello world");
    // track-ref (spliced) tau: the regression — text must carry the correction
    expect(compTauText(result, "spliced-tau")).toContain("Skinner");
    expect(compTauText(result, "spliced-tau")).not.toContain("spiral");

    // and the save gate's drift check must be clean
    expect(textProblems(result.doc)).toEqual([]);
  });

  it("keeps the words the clip plays where the track no longer plays them", () => {
    // The spliced tau [2,4) overlaps a track-timeline cut at 3. The clip plays the recording, not
    // the track, so "guy", cut from the track, is still heard in it, and the app holds its text
    // to the recording's alignment (lib/app-validate.ts).
    const project = buildProject({ cutTrack: true });
    const newWords: FormattedWord[] = [
      fw("hello", 0, 1), fw("world", 1, 2), fw("skinner", 2, 3, "Skinner"), fw("guy", 3, 4),
    ];
    const result = applyEdits(project, [
      setTrackWordsEdit(project.tracks[0], asTrackWords(newWords)),
      { type: "rebuildSequenceAlignment", sequenceMediaRefId: "seq" } as Edit,
    ]);
    expect(compTauText(result, "spliced-tau")).toBe("Skinner guy\n");
    expect(textProblems(result.doc)).toEqual([]);
  });

  it("preserveCompText still skips the clips of the sequence", () => {
    const project = buildProject();
    const newWords: FormattedWord[] = [
      fw("hello", 0, 1), fw("word", 1, 2), fw("skinner", 2, 3, "Skinner"), fw("guy", 3, 4),
    ];
    const result = applyEdits(project, [
      setTrackWordsEdit(project.tracks[0], asTrackWords(newWords)),
      { type: "rebuildSequenceAlignment", sequenceMediaRefId: "seq", preserveCompText: true } as Edit,
    ]);
    expect(compTauText(result, "seq-tau")).toContain("world");
    // the clip of the recording follows the recording, whose words the edit changed
    expect(compTauText(result, "spliced-tau")).toContain("Skinner");
  });
});

describe("a track clip cut short under a track-ref comp tau", () => {
  it("leaves the spliced tau's words, which it still plays", () => {
    const project = buildProject();
    const trackTau = project.tracks.find((t) => t.mediaRef.id === "src")!.scene.timeline.superTau.taus[0];
    // Cut the track down to [0,3): "spiral" stays active, "guy" is removed.
    const result = applyEdits(project, [
      { type: "replaceTau", tauId: trackTau.id, newTaus: [
        { text: "hello world spiral ", mediaRefId: "src", offset: 0, duration: 3 },
      ] } as Edit,
      { type: "rebuildSequenceAlignment", sequenceMediaRefId: "seq" } as Edit,
    ]);
    expect(compTauText(result, "spliced-tau")).toBe("spiral guy\n");
    expect(textProblems(result.doc)).toEqual([]);
  });
});
