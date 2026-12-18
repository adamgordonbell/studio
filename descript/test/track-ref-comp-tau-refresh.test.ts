/**
 * track-ref-comp-tau-refresh.test.ts — comp taus that reference a RAW TRACK ref.
 *
 * A composition tau normally references the combined sequence ref, and both
 * rollup sites (writeSequenceAlignment step 4, cascadeTrackEdit step 3) refresh
 * its text. A clip hand-spliced from a raw track in the Descript UI references
 * the TRACK's media ref instead — before this fix, neither site refreshed it, so
 * a transcript correction (setTrackWords + rebuildSequenceAlignment) left its
 * cached text stale and validateDrift refused the save (hit live: ep122
 * draft2-edited spliced tau, "spiral" vs corrected "Skinner").
 */
import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import { applyEdits } from "../lib/store/apply-edits.js";
import { validateDrift } from "../lib/validate-drift.js";
import { resolveProject, makeTau } from "../lib/doc-helpers.js";
import type {
  DescriptDocument, AlignmentWord, SequenceScene, Transcript, MediaRef, ResolvedProject, FormattedWord, Composition,
} from "../lib/types.js";
import { setTrackWordsEdit, type Edit } from "../lib/store/types.js";
import { asTrackWords } from "../lib/text-layer.js";
import { asTrackRefId } from "../lib/id-types.js";

const word = (w: string, s: number, e: number): AlignmentWord => ({ word: w, startTime: s, endTime: e });
const fw = (bare: string, s: number, e: number, formatted = bare): FormattedWord =>
  ({ bare, formatted, trailing: " ", startTime: s, endTime: e });

function scene(sceneId: string, mediaRefId: string, text: string): SequenceScene {
  return {
    id: sceneId, name: sceneId, type: "sequence",
    timeline: { id: crypto.randomUUID(), superTau: { id: crypto.randomUUID(),
      taus: [makeTau({ text, mediaRefId, offset: 0, duration: 100 })] } },
  };
}
function transcript(mediaRefId: string, text: string): Transcript {
  return { id: crypto.randomUUID(), name: mediaRefId, type: "transcript", transcriptVoiceoverRefId: mediaRefId,
    timeline: { id: crypto.randomUUID(), superTau: { id: crypto.randomUUID(), taus: [makeTau({ text, mediaRefId, offset: 0, duration: 100 })] } } };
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
      Object.assign(makeTau({ text: "hello world ", mediaRefId: "seq", offset: 0, duration: 2 }), { id: "seq-tau" }),
      Object.assign(makeTau({ text: "spiral guy\n", mediaRefId: "src", offset: 2, duration: 2 }), { id: "spliced-tau" }),
    ] } },
  };
  const trackScene = opts.cutTrack
    ? {
        id: "sceneA", name: "sceneA", type: "sequence" as const,
        timeline: { id: crypto.randomUUID(), superTau: { id: crypto.randomUUID(),
          taus: [makeTau({ text: "hello world spiral\n", mediaRefId: "src", offset: 0, duration: 3 })] } },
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
      setTrackWordsEdit(asTrackRefId("src"), asTrackWords(newWords)),
      { type: "rebuildSequenceAlignment", sequenceMediaRefId: "seq" } as Edit,
    ]);

    // sequence-ref tau: already covered pre-fix, must keep working
    expect(compTauText(result, "seq-tau")).toContain("hello world");
    // track-ref (spliced) tau: the regression — text must carry the correction
    expect(compTauText(result, "spliced-tau")).toContain("Skinner");
    expect(compTauText(result, "spliced-tau")).not.toContain("spiral");

    // and the save gate's drift check must be clean
    expect(validateDrift(result)).toEqual([]);
  });

  it("follows the timeline-filtered contract where the span overlaps a track cut", () => {
    // The spliced tau [2,4) overlaps a track-timeline cut at 3. The system-wide
    // contract for track-ref taus (sequenceWordsById / validateDrift / dump) is
    // the track's TIMELINE-FILTERED words, so "guy" — cut from the timeline,
    // though still in the raw media — drops out of the refreshed text, and the
    // drift gate stays clean by construction.
    const project = buildProject({ cutTrack: true });
    const newWords: FormattedWord[] = [
      fw("hello", 0, 1), fw("world", 1, 2), fw("skinner", 2, 3, "Skinner"), fw("guy", 3, 4),
    ];
    const result = applyEdits(project, [
      setTrackWordsEdit(asTrackRefId("src"), asTrackWords(newWords)),
      { type: "rebuildSequenceAlignment", sequenceMediaRefId: "seq" } as Edit,
    ]);
    const text = compTauText(result, "spliced-tau");
    expect(text).toContain("Skinner");
    expect(text).not.toContain("guy");
    expect(validateDrift(result)).toEqual([]);
  });

  it("preserveCompText still skips the refresh", () => {
    const project = buildProject();
    const newWords: FormattedWord[] = [
      fw("hello", 0, 1), fw("world", 1, 2), fw("skinner", 2, 3, "Skinner"), fw("guy", 3, 4),
    ];
    const result = applyEdits(project, [
      setTrackWordsEdit(asTrackRefId("src"), asTrackWords(newWords)),
      { type: "rebuildSequenceAlignment", sequenceMediaRefId: "seq", preserveCompText: true } as Edit,
    ]);
    expect(compTauText(result, "spliced-tau")).toContain("spiral");
  });
});

describe("track-tau edit cascade reaches track-ref comp taus", () => {
  it("cutting track material refreshes a spliced tau overlapping the cut, drift-clean", () => {
    // Same contract as above: the timeline cut removes "guy" from the track's
    // filtered words, so the spliced tau's text must follow to keep the drift
    // gate clean.
    const project = buildProject();
    const trackTau = project.tracks.find((t) => t.mediaRef.id === "src")!.scene.timeline.superTau.taus[0];
    // Cut the track down to [0,3): "spiral" stays active, "guy" is removed.
    const result = applyEdits(project, [
      { type: "replaceTau", tauId: trackTau.id, newTaus: [
        { text: "hello world spiral ", mediaRefId: "src", offset: 0, duration: 3 },
      ] } as Edit,
    ]);
    expect(compTauText(result, "spliced-tau")).toContain("spiral");
    expect(compTauText(result, "spliced-tau")).not.toContain("guy");
    expect(validateDrift(result)).toEqual([]);
  });
});
