import { describe, it, expect } from "vitest";
import { computeBuildCompositionEdits } from "../lib/build/build-composition-edits.js";
import { newMatchPathCounters } from "../lib/build/match-quote.js";
import { asAudioTime, asConfidence } from "../lib/types.js";
import type { MatchResult } from "../lib/types.js";
import { placedAt, type LineOutcome } from "../lib/build/line-outcome.js";

const mkMatch = (startTime: number, endTime: number, confidence: number): MatchResult => ({
  startTime: asAudioTime(startTime),
  endTime: asAudioTime(endTime),
  confidence: asConfidence(confidence),
});
import { resolveProject, makeTau } from "../lib/doc-helpers.js";
import type {
  DescriptDocument,
  AlignmentWord,
  SequenceScene,
  Transcript,
  MediaRef,
  ResolvedProject,
  LocateResult,
  SpeakerRoute,
  BuildCompositionStats,
} from "../lib/types.js";
import type { ScriptSegment } from "../lib/script.js";
import crypto from "node:crypto";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function word(w: string, start: number, end: number, speakerId?: string): AlignmentWord {
  return {
    word: w,
    startTime: start,
    endTime: end,
    ...(speakerId ? { speaker: { speakerId } } : {}),
  };
}

function makeMediaRef(
  id: string,
  alignment: AlignmentWord[],
  opts?: { trackSceneIds?: string[]; duration?: number },
): MediaRef {
  return {
    id,
    audio: {
      duration: opts?.duration ?? 100,
      ...(opts?.trackSceneIds ? { trackSceneIds: opts.trackSceneIds } : {}),
    },
    voiceover: {
      metadata: { alignment },
    },
  };
}

function makeScene(
  sceneId: string,
  mediaRefId: string,
  videoMetadata?: { width: number; height: number; framerateNumerator: number; framerateDenominator: number },
): SequenceScene {
  return {
    id: sceneId,
    name: "Track",
    type: "sequence",
    timeline: {
      id: crypto.randomUUID(),
      superTau: {
        id: crypto.randomUUID(),
        taus: [makeTau({ text: "all\n", mediaRefId, offset: 0, duration: 100 })],
      },
    },
    ...(videoMetadata ? { videoMetadata } : {}),
  };
}

function makeTranscript(mediaRefId: string): Transcript {
  return {
    id: crypto.randomUUID(),
    name: "Transcript",
    type: "transcript",
    transcriptVoiceoverRefId: mediaRefId,
    timeline: {
      id: crypto.randomUUID(),
      superTau: {
        id: crypto.randomUUID(),
        taus: [makeTau({ text: "transcript\n", mediaRefId, offset: 0, duration: 100 })],
      },
    },
  };
}

function buildProject(opts?: {
  videoMetadata?: { width: number; height: number; framerateNumerator: number; framerateDenominator: number };
}): { project: ResolvedProject; alignment: AlignmentWord[]; mediaRefId: string } {
  const alignment = [
    word("hello", 1.0, 1.5),
    word("world", 1.6, 2.0),
    word("foo", 3.0, 3.5),
    word("bar", 3.6, 4.0),
    word("baz", 5.0, 5.5),
  ];

  const trackMediaRefId = "track-1";
  const combinedMediaRefId = "combined-1";
  const trackSceneId = "scene-1";

  const trackRef = makeMediaRef(trackMediaRefId, alignment);
  const combinedRef = makeMediaRef(combinedMediaRefId, alignment, {
    trackSceneIds: [trackSceneId],
  });

  const scene = makeScene(trackSceneId, trackMediaRefId, opts?.videoMetadata);
  const trackTranscript = makeTranscript(trackMediaRefId);
  const combinedTranscript = makeTranscript(combinedMediaRefId);

  const doc: DescriptDocument = {
    documentVersion: 1,
    projectId: "test-project",
    mediaLibrary: { mediaRefs: [trackRef, combinedRef] },
    compositions: [],
    sequenceScenes: [scene],
    transcripts: [trackTranscript, combinedTranscript],
    voices: [],
  };

  return { project: resolveProject(doc), alignment, mediaRefId: combinedMediaRefId };
}

function emptyStats(): BuildCompositionStats {
  return {
    totalQuotes: 0,
    matched: 0,
    lowConfidence: 0,
    missed: 0,
    narrationCount: 0,
    narrationMatched: 0,
    narrationMissed: 0,
    headingCount: 0,
    speakerMapping: {},
    matchPaths: newMatchPathCounters(),
    overlapReconcile: {
      droppedNested: 0,
      trimmedPartial: 0,
      flaggedSameSpeaker: 0,
    },
    ellipsisShortPieces: 0,
    textOnlyTaus: 0,
  };
}

/** A line's match and recording; no match is a line left unplaced. */
type LineFate = { match: MatchResult | null; mediaRefId: string; alignment: AlignmentWord[] };

function outcomeOf({ match, mediaRefId, alignment }: LineFate): LineOutcome {
  const route: SpeakerRoute = { sequenceName: "test", mediaRefId, alignment, chunks: [], confidence: 1 };
  return match ? placedAt(match, "next-line", route) : { kind: "unplaced", why: { kind: "not-found" }, route };
}

function makeLocateResult(lines: [ScriptSegment, LineFate][]): LocateResult {
  return {
    outcomes: new Map(lines.map(([seg, fate]) => [seg, outcomeOf(fate)])),
    speakerMapping: new Map(),
    stats: emptyStats(),
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("computeBuildCompositionEdits", () => {
  it("basic matched quote — produces audio TauSpec with correct fields", () => {
    const { project, alignment, mediaRefId } = buildProject();

    const seg: ScriptSegment = { type: "speech", text: "hello world", speaker: "Alice" };

    const located = makeLocateResult([
      [
        seg,
        {
          match: mkMatch(1.0, 2.0, 0.9),
          mediaRefId,
          alignment,
        },
      ],
    ]);

    const edits = computeBuildCompositionEdits([seg], located, project, "Test Comp");

    expect(edits).toHaveLength(1);
    const edit = edits[0];
    expect(edit.type).toBe("addComposition");
    if (edit.type !== "addComposition") return;

    expect(edit.name).toBe("Test Comp");
    expect(edit.specs).toHaveLength(1);

    const spec = edit.specs[0];
    expect(spec.mediaRefId).toBe(mediaRefId);
    expect(spec.text).toBeUndefined(); // text derived by applyEdits from formatted words
    expect(spec.duration).toBeGreaterThan(0);
    expect(spec.offset).toBeDefined();
    expect(spec.suppressAutoMerge).toBe(true);
  });

  it("audio TauSpec omits text — applyEdits derives from formatted words", () => {
    const { project, alignment, mediaRefId } = buildProject();

    const seg: ScriptSegment = {
      type: "speech",
      text: "Hello, world!\n\nFoo bar — baz.",
      speaker: "Alice",
    };

    const located = makeLocateResult([
      [
        seg,
        {
          match: mkMatch(1.0, 5.5, 0.9),
          mediaRefId,
          alignment,
        },
      ],
    ]);

    const edits = computeBuildCompositionEdits([seg], located, project, "Formatted");
    const edit = edits[0];
    if (edit.type !== "addComposition") return;

    // Audio TauSpec omits text — applyEdits derives it from formatted words
    expect(edit.specs[0].text).toBeUndefined();
    expect(edit.specs[0].mediaRefId).toBe(mediaRefId);
  });

  it("heading → marker + card boundary anchored to next tau index", () => {
    const { project, alignment, mediaRefId } = buildProject();

    const heading: ScriptSegment = { type: "heading", text: "Introduction", level: 2 };
    const speech: ScriptSegment = { type: "speech", text: "hello world", speaker: "Alice" };

    const located = makeLocateResult([
      [
        speech,
        {
          match: mkMatch(1.0, 2.0, 0.9),
          mediaRefId,
          alignment,
        },
      ],
    ]);

    const edits = computeBuildCompositionEdits([heading, speech], located, project, "Test");

    const edit = edits[0];
    if (edit.type !== "addComposition") return;

    // Heading doesn't produce a tau, so the next tau (speech) is at index 0
    expect(edit.markers).toHaveLength(1);
    expect(edit.markers![0].text).toBe("Introduction");
    expect(edit.markers![0].tauIndex).toBe(0);

    expect(edit.cardBoundaries).toHaveLength(1);
    expect(edit.cardBoundaries![0].tauIndex).toBe(0);

    // Only one tau (the speech), heading doesn't produce a spec
    expect(edit.specs).toHaveLength(1);
  });

  it("unmatched narration → text-only tau with no offset/duration", () => {
    const { project, alignment, mediaRefId } = buildProject();

    const seg: ScriptSegment = { type: "speech", text: "narrator voice over" };

    // Not placed → text-only tau
    const located = makeLocateResult([
      [
        seg,
        {
          match: null,
          mediaRefId,
          alignment,
        },
      ],
    ]);

    const edits = computeBuildCompositionEdits([seg], located, project, "Test");

    const edit = edits[0];
    if (edit.type !== "addComposition") return;

    expect(edit.specs).toHaveLength(1);
    const spec = edit.specs[0];
    expect(spec.mediaRefId).toBeUndefined();
    expect(spec.offset).toBeUndefined();
    expect(spec.duration).toBeUndefined();
    expect(spec.text).toBe("narrator voice over\n");
    expect(spec.isScriptClip).toBe(false);
  });

  it("pre-roll snaps to alignment word boundary", () => {
    const { project, mediaRefId } = buildProject();

    // Words with a small gap before the first word in the match range
    const alignment = [
      word("before", 0.5, 0.9), // previous word, ends at 0.9
      word("hello", 1.0, 1.5), // first matched word, starts at 1.0 → gap = 0.1s
      word("world", 1.6, 2.0),
    ];

    const seg: ScriptSegment = { type: "speech", text: "hello world", speaker: "Alice" };

    const located = makeLocateResult([
      [
        seg,
        {
          match: mkMatch(1.0, 2.0, 0.9),
          mediaRefId,
          alignment,
        },
      ],
    ]);

    const edits = computeBuildCompositionEdits([seg], located, project, "Test");
    const edit = edits[0];
    if (edit.type !== "addComposition") return;

    const spec = edit.specs[0];
    // Gap before "hello" is 0.1s (1.0 - 0.9), which is less than PRE_ROLL (0.12)
    // So offset = firstWord.startTime - min(0.12, 0.1) = 1.0 - 0.1 = 0.9
    expect(spec.offset).toBeCloseTo(0.9, 5);
    expect(spec.duration).toBeCloseTo(2.0 - 0.9, 5);
  });

  it("multiple segments — correct order of specs, markers, card boundaries", () => {
    const { project, alignment, mediaRefId } = buildProject();

    const heading: ScriptSegment = { type: "heading", text: "Part 1", level: 1 };
    const quote1: ScriptSegment = { type: "speech", text: "hello world", speaker: "Alice" };
    const narration: ScriptSegment = { type: "speech", text: "some narration" };
    const quote2: ScriptSegment = { type: "speech", text: "foo bar", speaker: "Bob" };

    const located = makeLocateResult([
      [
        quote1,
        {
          match: mkMatch(1.0, 2.0, 0.9),
          mediaRefId,
          alignment,
        },
      ],
      [
        quote2,
        {
          match: mkMatch(3.0, 4.0, 0.85),
          mediaRefId,
          alignment,
        },
      ],
      // narration is unmatched but is narration (no speaker) → text-only tau
    ]);

    const edits = computeBuildCompositionEdits([heading, quote1, narration, quote2], located, project, "Mixed");

    const edit = edits[0];
    if (edit.type !== "addComposition") return;

    // heading → marker + card at index 0
    // quote1 → spec[0] (audio)
    // narration → no outcome, isNarration → text-only spec[1]
    // quote2 → spec[2] (audio)
    expect(edit.specs).toHaveLength(3);
    expect(edit.specs[0].mediaRefId).toBe(mediaRefId); // quote1
    expect(edit.specs[1].mediaRefId).toBeUndefined(); // narration text-only
    expect(edit.specs[2].mediaRefId).toBe(mediaRefId); // quote2

    expect(edit.markers).toHaveLength(1);
    expect(edit.markers![0].text).toBe("Part 1");
    expect(edit.markers![0].tauIndex).toBe(0);

    expect(edit.cardBoundaries).toHaveLength(1);
    expect(edit.cardBoundaries![0].tauIndex).toBe(0);
  });

  it("video metadata detection — project with video tracks", () => {
    const videoMeta = { width: 1920, height: 1080, framerateNumerator: 30, framerateDenominator: 1 };
    const { project, alignment, mediaRefId } = buildProject({ videoMetadata: videoMeta });

    const seg: ScriptSegment = { type: "speech", text: "hello", speaker: "Alice" };
    const located = makeLocateResult([
      [
        seg,
        {
          match: mkMatch(1.0, 1.5, 0.9),
          mediaRefId,
          alignment,
        },
      ],
    ]);

    const edits = computeBuildCompositionEdits([seg], located, project, "Video");
    const edit = edits[0];
    if (edit.type !== "addComposition") return;

    expect(edit.videoMetadata).toEqual(videoMeta);
  });

  it("no video metadata — audio-only project", () => {
    const { project, alignment, mediaRefId } = buildProject();

    const seg: ScriptSegment = { type: "speech", text: "hello", speaker: "Alice" };
    const located = makeLocateResult([
      [
        seg,
        {
          match: mkMatch(1.0, 1.5, 0.9),
          mediaRefId,
          alignment,
        },
      ],
    ]);

    const edits = computeBuildCompositionEdits([seg], located, project, "Audio");
    const edit = edits[0];
    if (edit.type !== "addComposition") return;

    expect(edit.videoMetadata).toBeUndefined();
  });
});

// ─── Trailing-silence carry at content-cut ends (label-anchor path) ───────────
//
// A content-cut end must carry the kept word's trailing silence INSIDE the clip
// (up to the next word's onset) so `edit silence` later normalizes every cut gap
// to its standard pads — build carries the pause, trim-silence decides its
// length. Regression history: 234e326 carried it, b817d3e's tight label anchors
// dropped it. Bounded by the next voiced onset on any OTHER labeled track.
describe("snapTaus trailing-silence carry", () => {
  const ADAM = "spk-adam";
  const DON = "spk-don";

  /** Project whose combined alignment is two adam words then a distant third. */
  function carryProject() {
    const alignment = [word("hello", 1.0, 1.5, ADAM), word("world", 1.6, 2.0, ADAM), word("again", 4.0, 4.5, ADAM)];
    const trackRef = makeMediaRef("track-1", alignment);
    const combinedRef = makeMediaRef("combined-1", alignment, { trackSceneIds: ["scene-1"] });
    const doc: DescriptDocument = {
      documentVersion: 1,
      projectId: "test-project",
      mediaLibrary: { mediaRefs: [trackRef, combinedRef] },
      compositions: [],
      sequenceScenes: [makeScene("scene-1", "track-1")],
      transcripts: [makeTranscript("track-1"), makeTranscript("combined-1")],
      voices: [],
    };
    return { project: resolveProject(doc), alignment, mediaRefId: "combined-1" };
  }

  /** Adam's corrected anchors: word ends 2.02, own next word at 3.98 → tail. */
  const adamAnchors = [
    { s: 0.98, e: 1.5, tail: 1.6 },
    { s: 1.6, e: 2.02, tail: 3.98 },
    { s: 3.98, e: 4.52 },
  ];

  function buildWithAnchors(labelAnchors: Map<string, { s: number; e: number; tail?: number }[]>) {
    const { project, alignment, mediaRefId } = carryProject();
    const seg: ScriptSegment = { type: "speech", text: "hello world", speaker: "Alice" };
    const located = makeLocateResult([[seg, { match: mkMatch(1.0, 2.0, 0.9), mediaRefId, alignment }]]);
    const edits = computeBuildCompositionEdits([seg], located, project, "Carry", undefined, undefined, labelAnchors);
    const edit = edits[0];
    if (edit.type !== "addComposition") throw new Error("expected addComposition");
    return edit.specs[0];
  }

  it("end cut carries the trailing silence to the next own word's onset", () => {
    const spec = buildWithAnchors(new Map([[ADAM, adamAnchors]]));
    expect(spec.offset).toBeCloseTo(0.98, 5); // start stays at the word anchor
    // end = tail (3.98), NOT the bare word end (2.02); endNext (4.0) doesn't shrink it
    expect(spec.offset! + spec.duration!).toBeCloseTo(3.98, 5);
  });

  it("a NEW other-track onset inside the tail bounds the carry", () => {
    const donAnchors = [{ s: 2.8, e: 3.2, tail: 5.0 }];
    const spec = buildWithAnchors(
      new Map([
        [ADAM, adamAnchors],
        [DON, donAnchors],
      ]),
    );
    // carry rides to don's onset (2.8), not through his speech to 3.98
    expect(spec.offset! + spec.duration!).toBeCloseTo(2.8, 5);
  });

  it("an other-track word already open across the edge does not block the carry", () => {
    const donAnchors = [
      { s: 1.8, e: 2.4, tail: 5.0 }, // overlap/backchannel across the cut edge
      { s: 5.0, e: 5.4 },
    ];
    const spec = buildWithAnchors(
      new Map([
        [ADAM, adamAnchors],
        [DON, donAnchors],
      ]),
    );
    // don's word STARTS before the edge (1.8 < 2.02) → ignored; carry reaches the tail
    expect(spec.offset! + spec.duration!).toBeCloseTo(3.98, 5);
  });

  it("without a tail (words abut) the end stays at the word anchor", () => {
    const abutting = [
      { s: 0.98, e: 1.5, tail: 1.6 },
      { s: 1.6, e: 2.02 }, // no tail — next own word abuts
      { s: 2.02, e: 2.5 },
    ];
    const spec = buildWithAnchors(new Map([[ADAM, abutting]]));
    expect(spec.offset! + spec.duration!).toBeCloseTo(2.02, 5);
  });
});

describe("snapTaus notch-slide round-up (refine)", () => {
  const ADAM = "spk-adam";
  const DON = "spk-don";

  type A = { s: number; e: number; tail?: number };
  type UF = { reach: number; loudDb: number; gainDb: number; reachScale: number };
  const UF: UF = { reach: 0.35, loudDb: -40, gainDb: 10, reachScale: 0 };

  function fillProject() {
    const alignment = [word("one", 1.0, 1.2, ADAM), word("two", 1.3, 1.5, ADAM), word("three", 1.6, 1.8, ADAM)];
    const trackRef = makeMediaRef("track-1", alignment);
    const combinedRef = makeMediaRef("combined-1", alignment, { trackSceneIds: ["scene-1"] });
    const doc: DescriptDocument = {
      documentVersion: 1,
      projectId: "test-project",
      mediaLibrary: { mediaRefs: [trackRef, combinedRef] },
      compositions: [],
      sequenceScenes: [makeScene("scene-1", "track-1")],
      transcripts: [makeTranscript("track-1"), makeTranscript("combined-1")],
      voices: [],
    };
    return { project: resolveProject(doc), alignment, mediaRefId: "combined-1" };
  }

  const adamAnchors: A[] = [
    { s: 1.0, e: 1.2 },
    { s: 1.3, e: 1.5 },
    { s: 1.6, e: 1.8 },
  ];

  // Synthetic kept-track energy: loud (≈ −26dB) everywhere except the quiet
  // windows (≈ −66dB breath dips). hz=100 (10ms grid). The slide reads this.
  function energyTrack(durS: number, quiet: [number, number][], loud = 0.05, q = 0.0005) {
    const hz = 100;
    const n = Math.round(durS * hz);
    const rms = new Float64Array(n).fill(loud);
    for (const [a, b] of quiet)
      for (let i = Math.max(0, Math.round(a * hz)); i < Math.min(n, Math.round(b * hz)); i++) rms[i] = q;
    return { rms, hz, threshold: 0.01 };
  }

  function buildFill(opts: {
    quiet: [number, number][]; // adam-track breath windows
    refine?: UF;
    matchEnd?: number;
    matchStart?: number;
    don?: A[]; // optional other-speaker anchors (for the onset guard)
    adam?: A[]; // override the adam label anchors (e.g. to add a next word past the dip)
  }) {
    const { project, alignment, mediaRefId } = fillProject();
    const seg: ScriptSegment = { type: "speech", text: "one two three", speaker: "Alice" };
    const located = makeLocateResult([
      [seg, { match: mkMatch(opts.matchStart ?? 1.0, opts.matchEnd ?? 1.8, 0.9), mediaRefId, alignment }],
    ]);
    const te = energyTrack(3.0, opts.quiet);
    const trackSnap = {
      bySpeaker: new Map([[ADAM, te]]),
      othersBySpeaker: new Map(),
    };
    const labelAnchors = new Map<string, A[]>([[ADAM, opts.adam ?? adamAnchors]]);
    if (opts.don) labelAnchors.set(DON, opts.don);
    const edits = computeBuildCompositionEdits(
      [seg],
      located,
      project,
      "Fill",
      undefined,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      trackSnap as any,
      labelAnchors,
      opts.refine,
    );
    const edit = edits[0];
    if (edit.type !== "addComposition") throw new Error("expected addComposition");
    // `located` carries the assembly verify output (computeBuildCompositionEdits sets
    // located.stats.assembly), so callers can inspect what the build emitted.
    return { spec: edit.specs[0], located };
  }
  const fillSpec = (opts: Parameters<typeof buildFill>[0]) => buildFill(opts).spec;

  it("library: no slide when refine is unset (CLI defaults it on separately)", () => {
    const spec = fillSpec({ quiet: [[1.85, 2.0]] }); // dip present, but refine off
    expect(spec.offset! + spec.duration!).toBeCloseTo(1.8, 5);
  });

  // D2 RETREAT: the kept word's tile runs into the next word, so the guard holds the end at the
  // alignment's next-word onset (1.6), which is loud. The quiet spot in the gap behind it wins.
  const runOn: A[] = [{ s: 1.0, e: 1.2 }, { s: 1.3, e: 1.7 }];
  it("a guarded end that is loud retreats to the quiet in the gap before the next word", () => {
    const spec = fillSpec({ quiet: [[1.52, 1.57]], matchEnd: 1.5, adam: runOn });
    const end = spec.offset! + spec.duration!;
    expect(end).toBeGreaterThanOrEqual(1.5); // never into the kept word
    expect(end).toBeLessThan(1.6);
  });

  it("with no quiet in that gap the guarded end stays on the next word's onset", () => {
    const spec = fillSpec({ quiet: [], matchEnd: 1.5, adam: runOn });
    expect(spec.offset! + spec.duration!).toBeCloseTo(1.6, 5);
  });

  it("the slide does not pass the next word's onset to reach a dip", () => {
    const kept = fillSpec({ quiet: [[1.85, 2.0]], matchEnd: 1.5, adam: runOn, refine: UF });
    expect(kept.offset! + kept.duration!).toBeCloseTo(1.6, 5);
  });

  it("slides a loud end cut forward to the nearest breath dip", () => {
    const spec = fillSpec({ quiet: [[1.85, 2.0]], refine: UF });
    const end = spec.offset! + spec.duration!;
    expect(end).toBeGreaterThan(1.84); // moved off 1.8 into the dip
    expect(end).toBeLessThan(2.0);
  });

  it("does NOT slide a cut whose edge is already quiet", () => {
    // A breath sits right at the cut, so the edge reads quiet (not a loud cut).
    const spec = fillSpec({ quiet: [[1.75, 1.9]], refine: UF });
    expect(spec.offset! + spec.duration!).toBeCloseTo(1.8, 5);
  });

  it("does NOT slide when no usable dip sits within reach", () => {
    // Nearest dip is at 2.3, past reach 0.35 (window ends 2.15) → nothing quiet.
    const spec = fillSpec({ quiet: [[2.3, 2.5]], refine: UF });
    expect(spec.offset! + spec.duration!).toBeCloseTo(1.8, 5);
  });

  it("skips the slide when the other speaker onsets inside the swept span", () => {
    const spec = fillSpec({ quiet: [[1.85, 2.0]], refine: UF, don: [{ s: 1.84, e: 1.98 }] });
    expect(spec.offset! + spec.duration!).toBeCloseTo(1.8, 5);
  });

  it("reachScale lets a louder edge slide farther", () => {
    // Dip at 2.05 is past the base reach 0.15 (→2.0 window) but the edge is ~14dB
    // above loudDb, so reachScale 0.02 adds ~0.28s of reach → dip becomes reachable.
    const near = fillSpec({ quiet: [[2.02, 2.15]], refine: { reach: 0.15, loudDb: -40, gainDb: 10, reachScale: 0 } });
    expect(near.offset! + near.duration!).toBeCloseTo(1.8, 5); // base reach can't reach it
    const far = fillSpec({ quiet: [[2.02, 2.15]], refine: { reach: 0.15, loudDb: -40, gainDb: 10, reachScale: 0.02 } });
    expect(far.offset! + far.duration!).toBeGreaterThan(1.9); // loudness-coupled reach gets there
  });

  it("slides a loud START cut back to the previous breath dip", () => {
    // Kept run starts at 1.6 (loud); a breath sits at 1.4–1.55 just before it.
    const spec = fillSpec({ quiet: [[1.4, 1.55]], refine: UF, matchStart: 1.6, matchEnd: 1.8 });
    expect(spec.offset!).toBeLessThan(1.56);
    expect(spec.offset!).toBeGreaterThan(1.4);
  });

  it("after a slide, carries the trailing silence toward the next word", () => {
    // Dip runs from the slide landing (~1.88) all the way to the next word at 2.3;
    // the carry rides that silence out instead of stopping dead at the bare
    // landing, so `edit silence` sees a normal trailing pause to trim.
    const spec = fillSpec({ quiet: [[1.85, 2.3]], refine: UF, adam: [...adamAnchors, { s: 2.3, e: 2.5 }] });
    const end = spec.offset! + spec.duration!;
    expect(end).toBeGreaterThan(2.0); // rode the silence well past the ~1.88 landing
    expect(end).toBeLessThanOrEqual(2.3); // but never reaches the next word onset
  });

  it("post-slide carry stops at the next SOUND, not a far label (echo-guard)", () => {
    // Slide lands in the dip [1.85,2.0]; loud resumes at 2.0 — a word the sparse
    // label list missed. The next LABELED onset is far at 2.5. The energy walk must
    // stop at the 2.0 sound and never sweep it toward 2.5 (the "they/built" echo
    // regression). Without the guard the carry would run to ~2.5.
    const spec = fillSpec({ quiet: [[1.85, 2.0]], refine: UF, adam: [...adamAnchors, { s: 2.5, e: 2.7 }] });
    const end = spec.offset! + spec.duration!;
    expect(end).toBeGreaterThan(1.9); // carried past the slide landing into the trailing silence
    expect(end).toBeLessThan(2.0); // stopped at the 2.0 sound, not swept to 2.5
  });

  it("the slide never re-adds a word: a dip past the next word is out of reach", () => {
    // Match "one two" (ends 1.5); a breath dip sits past "three" (1.6-1.8). Riding out to the
    // dip would sweep "three" back in, and a composition is held to its draft's words.
    const { spec, located } = buildFill({ quiet: [[1.8, 2.0]], refine: UF, matchEnd: 1.5 });
    expect(spec.offset! + spec.duration!).toBeLessThanOrEqual(1.6 + 1e-6);
    const a = located.stats.assembly!;
    expect(a.refineWords).toBe(0);
    expect(a.echoWords).toBe(0);
    expect(a.unattributedWords).toBe(0);
  });

  it("start edge takes NO leading-silence carry — offset stays at the word anchor", () => {
    // A long quiet run BEFORE the onset. The start must not walk backward into it —
    // the previous clip's trailing carry already owns the leading silence, so
    // carrying here would double-count. A future leading carry would pull offset
    // into [0.4,0.9] and fail this. (refine off; start is the first spec = a cut.)
    const spec = fillSpec({ quiet: [[0.4, 0.9]] });
    expect(spec.offset).toBeCloseTo(1.0, 5);
  });
});

// Stage F — a word's label tile can hold more than the word: the alignment stretches a word over
// the pause after it or the noise before it, and the tile follows. Real case: episode 122 draft7
// 0:24 ("…I go to bed at 8:00." ran 0.85 s past the sound into Don's noise) and 4:55 (the clip
// started on 0.3 s of breath before "And").
describe("snapTaus stage F: clean edges", () => {
  const ADAM = "spk-adam";
  const DON = "spk-don";
  type A = { s: number; e: number; tail?: number };
  const HZ = 100;
  const QUIET = 0.0005; // ≈ −66 dB
  const SPEECH = 0.05; // ≈ −26 dB

  /** A 4 s envelope: QUIET except the given [t0, t1, amplitude] spans. */
  function env(spans: [number, number, number][]) {
    const rms = new Float64Array(4 * HZ).fill(QUIET);
    for (const [a, b, v] of spans) for (let i = Math.round(a * HZ); i < Math.round(b * HZ); i++) rms[i] = v;
    return { rms, hz: HZ, threshold: 0.01 };
  }

  function build(opts: {
    alignment: AlignmentWord[];
    match: [number, number];
    text: string;
    adam: ReturnType<typeof env>;
    don: ReturnType<typeof env>;
    labels?: { adam: A[]; don?: A[]; adamNoise?: A[]; donNoise?: A[] };
  }) {
    const trackRef = makeMediaRef("track-1", opts.alignment);
    const combinedRef = makeMediaRef("combined-1", opts.alignment, { trackSceneIds: ["scene-1"] });
    const doc: DescriptDocument = {
      documentVersion: 1,
      projectId: "test-project",
      mediaLibrary: { mediaRefs: [trackRef, combinedRef] },
      compositions: [],
      sequenceScenes: [makeScene("scene-1", "track-1")],
      transcripts: [makeTranscript("track-1"), makeTranscript("combined-1")],
      voices: [],
    };
    const project = resolveProject(doc);
    const seg: ScriptSegment = { type: "speech", text: opts.text, speaker: "Alice" };
    const located = makeLocateResult([[seg, { match: mkMatch(opts.match[0], opts.match[1], 0.9), mediaRefId: "combined-1", alignment: opts.alignment }]]);
    const trackSnap = { bySpeaker: new Map([[ADAM, opts.adam], [DON, opts.don]]), othersBySpeaker: new Map() };
    const L = opts.labels;
    const anchors = L ? new Map<string, A[]>([[ADAM, L.adam], ...(L.don ? [[DON, L.don] as [string, A[]]] : [])]) : undefined;
    const noise = L ? new Map<string, A[]>([...(L.adamNoise ? [[ADAM, L.adamNoise] as [string, A[]]] : []), ...(L.donNoise ? [[DON, L.donNoise] as [string, A[]]] : [])]) : undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const edits = computeBuildCompositionEdits([seg], located, project, "F", undefined, trackSnap as any, anchors, undefined, undefined, undefined, noise);
    const edit = edits[0];
    if (edit.type !== "addComposition") throw new Error("expected addComposition");
    const spec = edit.specs[0];
    return { start: spec.offset!, end: spec.offset! + spec.duration! };
  }

  describe("end: stop before the other speaker's sound", () => {
    // "go" is said 1.3–1.55; the alignment (and so the tile) stretches it to 2.4, where "Um" starts.
    const alignment = [word("I", 1.0, 1.2, ADAM), word("go", 1.3, 2.4, ADAM), word("Um", 2.4, 2.7, ADAM)];
    const adamLabels: A[] = [{ s: 1.0, e: 1.2, tail: 1.3 }, { s: 1.3, e: 2.4, tail: 2.4 }, { s: 2.4, e: 2.7 }];
    const adam = env([[1.0, 1.2, SPEECH], [1.3, 1.55, SPEECH], [2.38, 2.7, SPEECH]]);
    const donNoise = env([[2.1, 2.5, SPEECH]]); // Don's noise inside the stretched tile
    const base = { alignment, match: [1.0, 2.4] as [number, number], text: "I go", adam };

    it("the edge that rode the tile into Don's noise stops before it, keeping the pause", () => {
      const { end } = build({ ...base, don: donNoise, labels: { adam: adamLabels, donNoise: [{ s: 2.1, e: 2.5 }] } });
      expect(end).toBeGreaterThan(1.65); // the word and a pause after it
      expect(end).toBeLessThan(2.1); // not Don's noise
    });

    it("a clean stretch keeps the existing edge", () => {
      const { end } = build({ ...base, don: env([]), labels: { adam: adamLabels } });
      expect(end).toBeCloseTo(2.4, 5);
    });

    it("never cuts when the kept speaker sounds again before the other sound (the word may go on)", () => {
      const adamAgain = env([[1.0, 1.2, SPEECH], [1.3, 1.55, SPEECH], [1.8, 1.9, SPEECH], [2.38, 2.7, SPEECH]]);
      const { end } = build({ ...base, adam: adamAgain, don: donNoise, labels: { adam: adamLabels, donNoise: [{ s: 2.1, e: 2.5 }] } });
      expect(end).toBeCloseTo(2.4, 5);
    });

    it("an other-speaker word tile starting inside the stretch stops it too", () => {
      const { end } = build({ ...base, don: env([]), labels: { adam: adamLabels, don: [{ s: 2.0, e: 2.3 }] } });
      expect(end).toBeLessThan(2.0);
      expect(end).toBeGreaterThan(1.65);
    });

    it("labels add a soft noise the level alone misses (−43 dB: under the loud floor, over quiet)", () => {
      const soft = env([[2.1, 2.5, 0.007]]);
      const labeled = build({ ...base, don: soft, labels: { adam: adamLabels, donNoise: [{ s: 2.1, e: 2.5 }] } });
      expect(labeled.end).toBeLessThan(2.1);
      const unlabeled = build({ ...base, don: soft, labels: { adam: adamLabels } });
      expect(unlabeled.end).toBeCloseTo(2.4, 5);
    });

    it("without labels the level alone stops the edge before a loud noise", () => {
      const { end } = build({ ...base, don: donNoise });
      expect(end).toBeGreaterThan(1.55);
      expect(end).toBeLessThan(2.1);
    });
  });

  describe("start: at the word, not on the noise before it", () => {
    // "And" is said from 1.5 (−14 dB); its tile starts at 1.2, on breath noise (−35 dB) that
    // runs 1.0–1.5 with a short dip at 1.42–1.46.
    const alignment = [word("Yeah", 0.5, 0.8, ADAM), word("And", 1.5, 1.8, ADAM), word("like", 1.85, 2.0, ADAM)];
    const WORD = 0.2, BREATH = 0.018;
    const adamLabels: A[] = [{ s: 0.5, e: 0.8, tail: 1.2 }, { s: 1.2, e: 1.8, tail: 1.85 }, { s: 1.85, e: 2.0 }];
    const breathy = env([[0.5, 0.8, SPEECH], [1.0, 1.42, BREATH], [1.46, 1.5, BREATH], [1.5, 2.0, WORD]]);
    const base = { alignment, match: [1.5, 2.0] as [number, number], text: "And like", don: env([]) };

    it("moves the start off the breath to the dip right before the word", () => {
      const { start } = build({ ...base, adam: breathy, labels: { adam: adamLabels, adamNoise: [{ s: 1.0, e: 1.2 }] } });
      expect(start).toBeGreaterThanOrEqual(1.4);
      expect(start).toBeLessThan(1.5);
    });

    it("stays when the labeling has no noise there", () => {
      const { start } = build({ ...base, adam: breathy, labels: { adam: adamLabels } });
      expect(start).toBeCloseTo(1.2, 5);
    });

    it("stays when there is no quiet spot to cut in before the word", () => {
      const noDip = env([[0.5, 0.8, SPEECH], [1.0, 1.5, BREATH], [1.5, 2.0, WORD]]);
      const { start } = build({ ...base, adam: noDip, labels: { adam: adamLabels, adamNoise: [{ s: 1.0, e: 1.2 }] } });
      expect(start).toBeCloseTo(1.2, 5);
    });

    it("stays when what comes before is nearly as loud as the word (its own onset, not noise)", () => {
      const loudOnset = env([[0.5, 0.8, SPEECH], [1.0, 1.42, 0.1], [1.46, 1.5, 0.1], [1.5, 2.0, WORD]]);
      const { start } = build({ ...base, adam: loudOnset, labels: { adam: adamLabels, adamNoise: [{ s: 1.0, e: 1.2 }] } });
      expect(start).toBeCloseTo(1.2, 5);
    });
  });
});
