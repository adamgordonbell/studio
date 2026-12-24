import { asTrack, type TrackT } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { asRawWords } from "../lib/text-layer.js";
import { notBefore } from "../lib/no-new.js";
import { textProblems } from "../lib/checked-clips.js";
import { makeTau, resolveProject } from "../lib/doc-helpers";
import { formattedWordsForTrack, formattedWordsForSequence } from "../lib/resolve-formatted-words";
import { formattedWordsForComposition } from "../lib/comp-words.js";
import type { RefWords } from "../lib/text-layer.js";
import type {
  AlignmentWord,
  DescriptDocument,
  ResolvedComposition,
  ResolvedProject,
  ResolvedSequence,
  ResolvedTrack,
  Tau,
  TrackTau,
} from "../lib/types";

/**
 * Build a minimal document with one track (sequence scene + transcript + mediaRef)
 * and one composition that references the sequence's combined mediaRef.
 */
function makeDriftDoc(opts: {
  alignmentWords: { word: string; startTime: number; endTime: number }[];
  sequenceTaus: {
    text: string;
    offset: number;
    duration: number;
    isScriptClip?: boolean;
    isBlocked?: boolean;
  }[];
  compositionTaus?: {
    text: string;
    offset: number;
    duration: number;
    isScriptClip?: boolean;
    isBlocked?: boolean;
  }[];
}): DescriptDocument {
  const trackRefId = "track-ref-1";
  const combinedRefId = "combined-ref-1";
  const sceneId = "scene-1";
  const trackTranscriptId = "transcript-track-1";
  const seqTranscriptId = "transcript-seq-1";

  const seqTaus = opts.sequenceTaus.map((t, i) => ({
    id: `seq-tau-${i}`,
    text: { string: t.text, attributes: [] },
    audioSegment: {
      mediaRefId: trackRefId,
      offset: t.offset,
      duration: t.duration,
      gain: 1,
      speed: 1,
      effects: [],
    },
    ignoreAlignment: false,
    isBlocked: t.isBlocked ?? false,
    isScriptClip: t.isScriptClip ?? false,
  }));

  const compTaus = (opts.compositionTaus || opts.sequenceTaus).map((t, i) => ({
    id: `comp-tau-${i}`,
    text: { string: t.text, attributes: [] },
    audioSegment: {
      mediaRefId: combinedRefId,
      offset: t.offset,
      duration: t.duration,
      gain: 1,
      speed: 1,
      effects: [],
    },
    ignoreAlignment: false,
    isBlocked: t.isBlocked ?? false,
    isScriptClip: t.isScriptClip ?? false,
  }));

  return {
    documentVersion: "134.0.0",
    projectId: "test-project",
    mediaLibrary: {
      mediaRefs: [
        {
          id: trackRefId,
          audio: { duration: 100 },
          voiceover: {
            metadata: {
              alignment: opts.alignmentWords,
            },
          },
        },
        {
          id: combinedRefId,
          audio: {
            duration: 100,
            trackSceneIds: [sceneId],
          },
          voiceover: {
            metadata: {
              alignment: opts.alignmentWords,
            },
          },
        },
      ],
    },
    sequenceScenes: [
      {
        id: sceneId,
        name: "Track 1",
        timeline: {
          id: "tl-seq-1",
          superTau: { id: "st-seq-1", taus: seqTaus },
        },
      },
    ],
    transcripts: [
      {
        id: trackTranscriptId,
        name: "Transcript 1",
        transcriptVoiceoverRefId: trackRefId,
        timeline: {
          id: "tl-tr-1",
          superTau: {
            id: "st-tr-1",
            taus: seqTaus.map((t: Record<string, unknown>) => ({
              ...t,
              audioSegment: { ...(t.audioSegment as Record<string, unknown>), mediaRefId: trackRefId },
            })),
          },
        },
      },
      {
        id: seqTranscriptId,
        name: "Sequence",
        transcriptVoiceoverRefId: combinedRefId,
        timeline: {
          id: "tl-tr-2",
          superTau: {
            id: "st-tr-2",
            taus: seqTaus.map((t: Record<string, unknown>) => ({
              ...t,
              audioSegment: { ...(t.audioSegment as Record<string, unknown>), mediaRefId: combinedRefId },
            })),
          },
        },
      },
    ],
    compositions: [
      {
        id: "comp-1",
        name: "Composition 1",
        timeline: {
          id: "tl-comp-1",
          superTau: { id: "st-comp-1", taus: compTaus },
        },
      },
    ],
  } as unknown as DescriptDocument;
}

describe("textProblems", () => {
  it("passes when tau text matches alignment", () => {
    const doc = makeDriftDoc({
      alignmentWords: [
        { word: "hello", startTime: 0, endTime: 0.5 },
        { word: "world", startTime: 0.5, endTime: 1.0 },
      ],
      sequenceTaus: [
        { text: "hello world", offset: 0, duration: 1.0 },
      ],
    });
    const project = resolveProject(doc);
    const errors = textProblems(project.doc);
    expect(errors).toEqual([]);
  });

  it("detects drift when tau text differs from alignment", () => {
    const doc = makeDriftDoc({
      alignmentWords: [
        { word: "hello", startTime: 0, endTime: 0.5 },
        { word: "world", startTime: 0.5, endTime: 1.0 },
      ],
      sequenceTaus: [
        { text: "goodbye world", offset: 0, duration: 1.0 },
      ],
    });
    const project = resolveProject(doc);
    const errors = textProblems(project.doc);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0].message).toContain("text/alignment drift");
  });

  it("detects drift when tau has extra words", () => {
    const doc = makeDriftDoc({
      alignmentWords: [
        { word: "hello", startTime: 0, endTime: 0.5 },
      ],
      sequenceTaus: [
        { text: "hello world", offset: 0, duration: 0.5 },
      ],
    });
    const project = resolveProject(doc);
    const errors = textProblems(project.doc);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0].message).toContain("text/alignment drift");
  });

  it("detects drift when tau has fewer words", () => {
    const doc = makeDriftDoc({
      alignmentWords: [
        { word: "hello", startTime: 0, endTime: 0.5 },
        { word: "world", startTime: 0.5, endTime: 1.0 },
      ],
      sequenceTaus: [
        { text: "hello", offset: 0, duration: 1.0 },
      ],
    });
    const project = resolveProject(doc);
    const errors = textProblems(project.doc);
    expect(errors.length).toBeGreaterThan(0);
  });

  it("checks a clip marked as a script clip, as the app does", () => {
    const doc = makeDriftDoc({
      alignmentWords: [
        { word: "hello", startTime: 0, endTime: 0.5 },
      ],
      sequenceTaus: [
        { text: "completely different text", offset: 0, duration: 0.5, isScriptClip: true },
      ],
    });
    const project = resolveProject(doc);
    const errors = textProblems(project.doc);
    expect(errors.some((e) => e.message.includes("Composition 1"))).toBe(true);
    expect(errors.some((e) => e.message.includes("Track 1"))).toBe(true);
  });

  it("checks a struck clip, as the app does", () => {
    const doc = makeDriftDoc({
      alignmentWords: [
        { word: "hello", startTime: 0, endTime: 0.5 },
      ],
      sequenceTaus: [
        { text: "completely different text", offset: 0, duration: 0.5, isBlocked: true },
      ],
    });
    const project = resolveProject(doc);
    const errors = textProblems(project.doc);
    expect(errors.some((e) => e.message.includes("Composition 1"))).toBe(true);
    expect(errors.some((e) => e.message.includes("Track 1"))).toBe(true);
  });

  it("handles punctuation differences (normalization)", () => {
    const doc = makeDriftDoc({
      alignmentWords: [
        { word: "hello", startTime: 0, endTime: 0.5 },
        { word: "world", startTime: 0.5, endTime: 1.0 },
      ],
      sequenceTaus: [
        { text: "Hello, World!", offset: 0, duration: 1.0 },
      ],
    });
    const project = resolveProject(doc);
    const errors = textProblems(project.doc);
    expect(errors).toEqual([]);
  });

  it("detects composition drift independently from sequence", () => {
    const doc = makeDriftDoc({
      alignmentWords: [
        { word: "hello", startTime: 0, endTime: 0.5 },
        { word: "world", startTime: 0.5, endTime: 1.0 },
      ],
      sequenceTaus: [
        { text: "hello world", offset: 0, duration: 1.0 },
      ],
      compositionTaus: [
        { text: "goodbye world", offset: 0, duration: 1.0 },
      ],
    });
    const project = resolveProject(doc);
    const errors = textProblems(project.doc);
    // Sequence passes, composition drifts
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some(e => e.message.includes("Composition 1"))).toBe(true);
  });

  it("handles multiple taus per track", () => {
    const doc = makeDriftDoc({
      alignmentWords: [
        { word: "hello", startTime: 0, endTime: 0.5 },
        { word: "world", startTime: 0.5, endTime: 1.0 },
        { word: "goodbye", startTime: 1.0, endTime: 1.5 },
        { word: "moon", startTime: 1.5, endTime: 2.0 },
      ],
      sequenceTaus: [
        { text: "hello world", offset: 0, duration: 1.0 },
        { text: "goodbye moon", offset: 1.0, duration: 1.0 },
      ],
    });
    const project = resolveProject(doc);
    const errors = textProblems(project.doc);
    expect(errors).toEqual([]);
  });

  it("gives a word cut exactly in half to the later clip, as the clip text does", () => {
    // "world" is 0.5–1.5 and the clips meet at 1.0
    const alignmentWords = [
      { word: "hello", startTime: 0, endTime: 0.5 },
      { word: "world", startTime: 0.5, endTime: 1.5 },
      { word: "goodbye", startTime: 1.5, endTime: 2.0 },
    ];
    const at = (first: string, second: string) =>
      textProblems((makeDriftDoc({
        alignmentWords,
        sequenceTaus: [
          { text: first, offset: 0, duration: 1.0 },
          { text: second, offset: 1.0, duration: 1.0 },
        ],
      }))).filter((e) => e.message.includes("Track 1"));
    expect(at("hello", "world goodbye")).toEqual([]);
    expect(at("hello world", "goodbye")).toHaveLength(2);
    expect(at("hello", "goodbye")).toHaveLength(1); // in neither clip: a dropped word
  });
});

// ─── Per-track ref through resolveProject ───────────────────────────────────

describe("textProblems — per-track ref via resolveProject", () => {
  it("passes when composition uses per-track ref through real resolveProject", () => {
    // Build a real document where composition tau references the track mediaRef
    // (not the combined ref). This exercises doc-helpers.ts:325 mapping.
    const trackRefId = "track-ref-1";
    const combinedRefId = "combined-ref-1";
    const sceneId = "scene-1";

    const doc = {
      documentVersion: "134.0.0",
      projectId: "test-project",
      mediaLibrary: {
        mediaRefs: [
          {
            id: trackRefId,
            audio: { duration: 100 },
            voiceover: {
              metadata: {
                alignment: [
                  { word: "hello", startTime: 0, endTime: 0.5 },
                  { word: "world", startTime: 0.5, endTime: 1.0 },
                ],
              },
            },
          },
          {
            id: combinedRefId,
            audio: { duration: 100, trackSceneIds: [sceneId] },
            voiceover: {
              metadata: {
                alignment: [
                  { word: "hello", startTime: 0, endTime: 0.5 },
                  { word: "world", startTime: 0.5, endTime: 1.0 },
                ],
              },
            },
          },
        ],
      },
      sequenceScenes: [
        {
          id: sceneId,
          name: "Track 1",
          timeline: {
            id: "tl-1",
            superTau: {
              id: "st-1",
              taus: [{
                id: "tau-1",
                text: { string: "hello world", attributes: [] },
                audioSegment: { mediaRefId: trackRefId, offset: 0, duration: 1.0, gain: 1, speed: 1, effects: [] },
                ignoreAlignment: false, isBlocked: false, isScriptClip: false,
              }],
            },
          },
        },
      ],
      transcripts: [
        {
          id: "tr-1", name: "Track 1", transcriptVoiceoverRefId: trackRefId,
          timeline: { id: "tl-tr-1", superTau: { id: "st-tr-1", taus: [{
            id: "tau-tr-1",
            text: { string: "hello world", attributes: [] },
            audioSegment: { mediaRefId: trackRefId, offset: 0, duration: 1.0, gain: 1, speed: 1, effects: [] },
            ignoreAlignment: false, isBlocked: false, isScriptClip: false,
          }] } },
        },
        {
          id: "tr-2", name: "Sequence", transcriptVoiceoverRefId: combinedRefId,
          timeline: { id: "tl-tr-2", superTau: { id: "st-tr-2", taus: [{
            id: "tau-tr-2",
            text: { string: "hello world", attributes: [] },
            audioSegment: { mediaRefId: combinedRefId, offset: 0, duration: 1.0, gain: 1, speed: 1, effects: [] },
            ignoreAlignment: false, isBlocked: false, isScriptClip: false,
          }] } },
        },
      ],
      // Composition uses per-track ref (trackRefId), not combined ref
      compositions: [{
        id: "comp-1", name: "Per-Track Comp",
        timeline: {
          id: "tl-comp-1",
          superTau: { id: "st-comp-1", taus: [{
            id: "comp-tau-1",
            text: { string: "hello world", attributes: [] },
            audioSegment: { mediaRefId: trackRefId, offset: 0, duration: 1.0, gain: 1, speed: 1, effects: [] },
            ignoreAlignment: false, isBlocked: false, isScriptClip: false,
          }] },
        },
      }],
    } as unknown as DescriptDocument;

    const project = resolveProject(doc);

    // Verify the map routes per-track ref to track.formattedWords (source time)
    const trackWords = project.sequenceWordsById.get(trackRefId);
    const seqWords = project.sequenceWordsById.get(combinedRefId);
    expect(trackWords).toBeDefined();
    expect(seqWords).toBeDefined();
    // For this simple case (identity remap) they should have the same content
    // but they should be different array references
    expect(trackWords).not.toBe(seqWords);

    const errors = textProblems(project.doc);
    expect(errors).toEqual([]);
  });
});

// ─── Helpers for multi-track tests ──────────────────────────────────────────

function aw(word: string, start: number, end: number): AlignmentWord {
  return { word, startTime: start, endTime: end };
}

function audio(text: string, mediaRefId: string, offset: number, duration: number, speed?: number): TrackTau {
  return makeTau({ text, mediaRefId, offset: asTrack(offset), duration, speed });
}

function spacer(duration: number): TrackTau {
  return makeTau<TrackT>({ text: "\n", duration, gain: 0, suppressAutoMerge: true });
}

interface TrackDef {
  refId: string;
  sceneName: string;
  taus: TrackTau[];
  alignment: AlignmentWord[];
}

/** Build a ResolvedProject from multiple tracks + composition taus. */
function buildMultiTrackProject(opts: {
  tracks: TrackDef[];
  compTaus: Tau[];
}): ResolvedProject {
  const resolvedTracks: ResolvedTrack[] = opts.tracks.map((t) => {
    const fw = formattedWordsForTrack(t.taus, asRawWords(t.alignment));
    return {
      scene: { id: t.refId + "-scene", name: t.sceneName, timeline: { superTau: { taus: t.taus } } },
      transcript: { timeline: { superTau: { taus: [] } } },
      mediaRef: { id: t.refId },
      alignment: t.alignment,
      formattedWords: fw,
    } as unknown as ResolvedTrack;
  });

  const seqFW = formattedWordsForSequence(
    resolvedTracks.map((t) => ({ formattedWords: t.formattedWords, taus: t.scene.timeline.superTau.taus, alignment: asRawWords(t.alignment) })),
  );

  // Build sequenceWordsById: combined → seqFW, per-track → track.formattedWords
  const seqWordsById = new Map<string, RefWords>();
  seqWordsById.set("combined", seqFW);
  for (const t of resolvedTracks) {
    seqWordsById.set(t.mediaRef.id, t.formattedWords);
  }
  const compFW = formattedWordsForComposition(opts.compTaus, seqWordsById);

  return {
    tracks: resolvedTracks,
    sequences: [{
      mediaRef: { id: "combined" },
      transcript: { timeline: { superTau: { taus: [] } } },
      alignment: [],
      tracks: resolvedTracks,
      formattedWords: seqFW,
    }] as unknown as ResolvedSequence[],
    compositions: [{
      composition: { id: "comp1", name: "Main", timeline: { superTau: { taus: opts.compTaus } } },
      taus: opts.compTaus,
      duration: 0,
      sourceRefs: new Map(),
      formattedWords: compFW,
    }] as unknown as ResolvedComposition[],
    voiceMap: { voices: [], byId: new Map() },
    mediaRefById: new Map([["combined", []] as const, ...opts.tracks.map((t) => [t.refId, t.alignment] as const)].map(([id, alignment]) => [id, { id, voiceover: { metadata: { alignment } } }])),
    sequenceWordsById: seqWordsById,
    standaloneMedia: [],
    doc: {
      sequenceScenes: resolvedTracks.map((t) => t.scene),
      compositions: [{ id: "comp1", name: "Main", timeline: { superTau: { taus: opts.compTaus } } }],
      mediaLibrary: { mediaRefs: [{ id: "combined", words: seqFW.map((w) => ({ word: w.bare, startTime: w.startTime, endTime: w.endTime })) }, ...opts.tracks.map((t) => ({ id: t.refId, words: t.alignment }))].map(({ id, words }) => ({ id, audio: {}, voiceover: { metadata: { alignment: words } } })) },
    },
  } as unknown as ResolvedProject;
}

// ─── Track→Sequence consistency tests ───────────────────────────────────────

describe("textProblems — track→sequence consistency", () => {
  it("passes for a single unedited track (identity remap)", () => {
    const project = buildMultiTrackProject({
      tracks: [{
        refId: "refA",
        sceneName: "Track A",
        taus: [audio("hello world", "refA", 0, 1.0)],
        alignment: [aw("hello", 0, 0.5), aw("world", 0.5, 1.0)],
      }],
      compTaus: [audio("hello world", "combined", 0, 1.0)],
    });
    const errors = textProblems(project.doc);
    expect(errors).toEqual([]);
  });

  it("passes for non-simultaneous track with spacer", () => {
    // Track B: 2s spacer then audio starting at source 0
    // Sequence: words should appear at time 2+ (shifted by spacer)
    const project = buildMultiTrackProject({
      tracks: [{
        refId: "refA",
        sceneName: "Track A",
        taus: [
          spacer(2.0),
          audio("hello world", "refA", 0, 1.0),
        ],
        alignment: [aw("hello", 0, 0.5), aw("world", 0.5, 1.0)],
      }],
      compTaus: [audio("hello world", "combined", 2.0, 1.0)],
    });
    const errors = textProblems(project.doc);
    expect(errors).toEqual([]);
  });

  it("passes for edited track with gap (spacer replacing content)", () => {
    // Track: [audio 0-1] [spacer 2s] [audio 3-4]
    // Source words: 0-1 has "hello world", 3-4 has "goodbye moon"
    // Sequence: "hello world" at 0-1, gap 1-3, "goodbye moon" at 3-4
    const project = buildMultiTrackProject({
      tracks: [{
        refId: "refA",
        sceneName: "Track A",
        taus: [
          audio("hello world", "refA", 0, 1.0),
          spacer(2.0),
          audio("goodbye moon", "refA", 3.0, 1.0),
        ],
        alignment: [
          aw("hello", 0, 0.5), aw("world", 0.5, 1.0),
          aw("goodbye", 3.0, 3.5), aw("moon", 3.5, 4.0),
        ],
      }],
      compTaus: [audio("hello world goodbye moon", "combined", 0, 4.0)],
    });
    const errors = textProblems(project.doc);
    expect(errors).toEqual([]);
  });

  it("passes for track with speed change", () => {
    // Track at 2x speed: audio at offset=0, duration=2, speed=2
    // Rendered duration = 2/2 = 1s
    // Source word at 0.5 → sequence time = 0 + (0.5 - 0) / 2 = 0.25
    const project = buildMultiTrackProject({
      tracks: [{
        refId: "refA",
        sceneName: "Track A",
        taus: [audio("hello world", "refA", 0, 2.0, 2)],
        alignment: [aw("hello", 0, 0.5), aw("world", 0.5, 1.0)],
      }],
      compTaus: [audio("hello world", "combined", 0, 1.0)],
    });
    const errors = textProblems(project.doc);
    expect(errors).toEqual([]);
  });
});

// ─── Per-track-ref composition tau tests ────────────────────────────────────

describe("textProblems — per-track-ref composition", () => {
  it("passes when composition uses per-track ref with source-time offsets", () => {
    // Composition tau references per-track ref (refA) with source-time offset.
    // findSequenceWords should return track.formattedWords (source time).
    const project = buildMultiTrackProject({
      tracks: [{
        refId: "refA",
        sceneName: "Track A",
        taus: [audio("hello world", "refA", 0, 1.0)],
        alignment: [aw("hello", 0, 0.5), aw("world", 0.5, 1.0)],
      }],
      // Composition references per-track refA instead of combined
      compTaus: [audio("hello world", "refA", 0, 1.0)],
    });
    const errors = textProblems(project.doc);
    expect(errors).toEqual([]);
  });

  it("per-track ref with non-simultaneous track uses correct coordinates", () => {
    // Track: [spacer 5s] [audio at source offset=0, duration=2]
    // Source time words at 0-2, but sequence time is 5-7.
    // Per-track ref composition tau should use source-time offsets (0-2), NOT sequence-time.
    const project = buildMultiTrackProject({
      tracks: [{
        refId: "refA",
        sceneName: "Track A",
        taus: [
          spacer(5.0),
          audio("hello world", "refA", 0, 2.0),
        ],
        alignment: [aw("hello", 0, 0.5), aw("world", 0.5, 1.0)],
      }],
      // Per-track ref with source-time offset (0, not 5)
      compTaus: [audio("hello world", "refA", 0, 2.0)],
    });
    const errors = textProblems(project.doc);
    expect(errors).toEqual([]);
  });

  it("detects drift in per-track ref composition tau", () => {
    const project = buildMultiTrackProject({
      tracks: [{
        refId: "refA",
        sceneName: "Track A",
        taus: [audio("hello world", "refA", 0, 1.0)],
        alignment: [aw("hello", 0, 0.5), aw("world", 0.5, 1.0)],
      }],
      compTaus: [audio("wrong text", "refA", 0, 1.0)],
    });
    const errors = textProblems(project.doc);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some((e) => e.message.includes("text/alignment drift"))).toBe(true);
  });
});

// ─── Out-of-order clips ────────────────────────────────────────────────────

describe("textProblems — out-of-order clips", () => {
  it("passes when track taus reference source audio in non-sequential order (with spacer)", () => {
    // Track: [audio at source 3-4] [spacer 0.5s] [audio at source 0-1]
    // The spacer forces remap. Sequence times:
    //   goodbye@3→0, moon@3.5→0.5, (spacer 1-1.5), hello@0→1.5, world@0.5→2.0
    const project = buildMultiTrackProject({
      tracks: [{
        refId: "refA",
        sceneName: "Track A",
        taus: [
          audio("goodbye moon", "refA", 3.0, 1.0),
          spacer(0.5),
          audio("hello world", "refA", 0, 1.0),
        ],
        alignment: [
          aw("hello", 0, 0.5), aw("world", 0.5, 1.0),
          aw("goodbye", 3.0, 3.5), aw("moon", 3.5, 4.0),
        ],
      }],
      compTaus: [audio("goodbye moon hello world", "combined", 0, 2.5)],
    });
    const errors = textProblems(project.doc);
    expect(errors).toEqual([]);
  });
});

describe("which drift an edit made", () => {
  const drifted = (text: string, words: { word: string; startTime: number; endTime: number }[]) =>
    textProblems((makeDriftDoc({ alignmentWords: words, sequenceTaus: [{ text, offset: 0, duration: 3 }], compositionTaus: [] })));
  const words = [{ word: "one", startTime: 0, endTime: 1 }, { word: "two", startTime: 1, endTime: 2 }];
  it("a clip that had drifted already is the project's old problem, though its words changed", () => {
    const before = drifted("other", words), after = drifted("other", [...words, { word: "three", startTime: 2, endTime: 3 }]);
    expect(before.length).toBeGreaterThan(0);
    expect(after).not.toEqual(before); // the message quotes the words
    expect(notBefore(after, before, (p) => p)).toEqual([]);
    expect(notBefore(before, [], (p) => p)).toEqual(before);
  });
});
