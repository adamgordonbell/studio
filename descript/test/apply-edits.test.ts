import { asTrack, type TrackT } from "../lib/clock-types.js";
import { describe, it, expect, vi } from "vitest";
import { applyEdits } from "../lib/store/apply-edits.js";
import { textProblems } from "../lib/checked-clips.js";
import { resolveProject, makeTau, makeTrack } from "../lib/doc-helpers.js";
import { compComponentsUnorderedRule } from "../lib/lint/rules/comp-components-unordered.js";
import type {
  CardBoundaryComponent,
  DescriptDocument,
  AlignmentWord,
  Composition,
  SequenceScene,
  Transcript,
  MediaRef,
  ResolvedProject,
  MarkerComponent,
} from "../lib/types.js";
import crypto from "node:crypto";
import { asSeqRefId } from "../lib/id-types";
import type { Edit } from "../lib/store/types";
import { runRule } from "../lib/lint/inputs.js";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function word(w: string, start: number, end: number, speakerId?: string): AlignmentWord {
  return {
    word: w,
    startTime: start,
    endTime: end,
    ...(speakerId ? { speaker: { speakerId } } : {}),
  };
}

/** Build a minimal composition with taus referencing a mediaRef. */
function makeComp(
  name: string,
  taus: { id?: string; text: string; mediaRefId: string; offset: number; duration: number }[],
  markers?: MarkerComponent[],
): Composition {
  const builtTaus = taus.map((t) =>
    Object.assign(
      makeTau({
        text: t.text,
        mediaRefId: t.mediaRefId,
        offset: asTrack(t.offset),
        duration: t.duration,
      }),
      t.id ? { id: t.id } : {},
    ),
  );

  const cards = makeTrack("cardTrack");
  const noAudio = makeTrack("noAudioTrack", markers ?? []);

  return {
    id: crypto.randomUUID(),
    name,
    gain: 1,
    pan: 0,
    isMuted: false,
    isSoloed: false,
    effects: [],
    type: "composition",
    timeline: {
      id: crypto.randomUUID(),
      superTau: {
        id: crypto.randomUUID(),
        type: "superTau",
        taus: builtTaus,
        effects: [],
        gain: 1,
        pan: 0,
      },
      noAudioTrack: noAudio,
      cards,
      pins: makeTrack("pinsTrack"),
      cues: makeTrack("cueTrack"),
    },
  };
}

/** Build a minimal sequence scene (track). */
function makeScene(
  sceneId: string,
  mediaRefId: string,
  taus: { id?: string; text: string; offset: number; duration: number; gap?: boolean }[],
): SequenceScene {
  const builtTaus = taus.map((t) =>
    Object.assign(
      t.gap
        ? makeTau<TrackT>({ text: "\n", duration: t.duration, gain: 0, suppressAutoMerge: true })
        : makeTau({
            text: t.text,
            mediaRefId,
            offset: asTrack(t.offset),
            duration: t.duration,
          }),
      t.id ? { id: t.id } : {},
    ),
  );

  return {
    id: sceneId,
    name: "Track",
    type: "sequence",
    timeline: {
      id: crypto.randomUUID(),
      superTau: {
        id: crypto.randomUUID(),
        taus: builtTaus,
      },
    },
  };
}

/** Build a transcript for a mediaRef. */
function makeTranscript(mediaRefId: string, text: string): Transcript {
  return {
    id: crypto.randomUUID(),
    name: "Transcript",
    type: "transcript",
    transcriptVoiceoverRefId: mediaRefId,
    timeline: {
      id: crypto.randomUUID(),
      superTau: {
        id: crypto.randomUUID(),
        taus: [
          makeTau({ text, mediaRefId, offset: asTrack(0), duration: 100 }),
        ],
      },
    },
  };
}

/** Build a mediaRef with alignment. */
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

/**
 * Build a minimal ResolvedProject with a sequence (combined ref + tracks)
 * and optionally compositions.
 */
function buildProject(opts: {
  trackMediaRefId: string;
  trackSceneId: string;
  trackAlignment: AlignmentWord[];
  trackTaus: { id?: string; text: string; offset: number; duration: number }[];
  combinedMediaRefId: string;
  combinedAlignment: AlignmentWord[];
  // Text of the combined-sequence transcript. Defaults to a placeholder; pass
  // the real word sequence when a test needs source-time-resolvable words
  // (marker re-anchoring pairs comp-tau text against these).
  combinedTranscriptText?: string;
  compositions?: Composition[];
}): ResolvedProject {
  const trackRef = makeMediaRef(opts.trackMediaRefId, opts.trackAlignment);
  const combinedRef = makeMediaRef(opts.combinedMediaRefId, opts.combinedAlignment, {
    trackSceneIds: [opts.trackSceneId],
  });

  const scene = makeScene(opts.trackSceneId, opts.trackMediaRefId, opts.trackTaus);
  const trackTranscript = makeTranscript(opts.trackMediaRefId, "transcript\n");
  const combinedTranscript = makeTranscript(opts.combinedMediaRefId, opts.combinedTranscriptText ?? "combined\n");

  const doc: DescriptDocument = {
    documentVersion: 1,
    projectId: "test-project",
    mediaLibrary: { mediaRefs: [trackRef, combinedRef] },
    compositions: opts.compositions ?? [],
    sequenceScenes: [scene],
    transcripts: [trackTranscript, combinedTranscript],
    voices: [],
  };

  return resolveProject(doc);
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("applyEdits", () => {
  describe("replaceTau — update (1 tau)", () => {
    it("replaces a composition tau with updated text", () => {
      const alignment = [
        word("hello", 0, 1),
        word("world", 1, 2),
        word("foo", 2, 3),
        word("bar", 3, 4),
      ];

      const comp = makeComp("Test", [
        { id: "tau-1", text: "hello world\n", mediaRefId: "combined-1", offset: 0, duration: 2 },
        { id: "tau-2", text: "foo bar\n", mediaRefId: "combined-1", offset: 2, duration: 2 },
      ]);

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 4 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
        compositions: [comp],
      });

      const result = applyEdits(project, [
        {
          type: "replaceTau",
          tauId: "tau-1",
          newTaus: [{ mediaRefId: "combined-1", offset: asTrack(0), duration: 3, text: "hello world foo\n" }],
        },
      ]);

      const taus = result.compositions[0].taus;
      expect(taus).toHaveLength(2);
      expect(taus[0].text.string).toBe("hello world foo\n");
      expect(taus[0].audioSegment?.duration).toBe(3);
      expect(taus[0].id).toBe("tau-1"); // reuses original ID
    });
  });

  describe("replaceTau — delete (0 taus)", () => {
    it("removes a tau and cleans dangling markers", () => {
      const alignment = [word("hello", 0, 1), word("world", 1, 2)];

      // Marker on tau-del at char 3 of "world\n" (6 chars) — fraction 0.5,
      // absolute time = 1 + 0.5*1 = 1.5s.
      const marker: MarkerComponent = {
        type: "markerComponent",
        id: "marker-1",
        text: "Note",
        tauAnchor: { tauId: "tau-del", location: 3 },
      };

      const comp = makeComp(
        "Test",
        [
          { id: "tau-keep", text: "hello\n", mediaRefId: "combined-1", offset: 0, duration: 1 },
          { id: "tau-del", text: "world\n", mediaRefId: "combined-1", offset: 1, duration: 1 },
        ],
        [marker],
      );

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 2 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
        compositions: [comp],
      });

      const result = applyEdits(project, [
        { type: "replaceTau", tauId: "tau-del", newTaus: [] },
      ]);

      const taus = result.compositions[0].taus;
      expect(taus).toHaveLength(1);
      expect(taus[0].id).toBe("tau-keep");

      // Marker was at time 1.5 (char 3 of tau-del which starts at t=1).
      // After delete, only tau-keep remains (0-1s). The marker at t=1.5
      // exceeds the remaining duration, so reanchor clamps to end of last tau.
      const noAudio = result.compositions[0].composition.timeline.noAudioTrack;
      expect(noAudio?.components).toHaveLength(1);
      const m = noAudio!.components[0] as MarkerComponent;
      expect(m.tauAnchor.tauId).toBe("tau-keep");
      // Clamp goes to end-of-text of last tau. tau-keep text "hello\n" = 6 chars.
      expect(m.tauAnchor.location).toBe(6);
      expect(Number.isInteger(m.tauAnchor.location)).toBe(true);
    });
  });

  describe("replaceTau — split (2 taus)", () => {
    it("splits a tau into two with correct geometry", () => {
      const alignment = [
        word("hello", 0, 1),
        word("world", 1, 2),
        word("foo", 2, 3),
        word("bar", 3, 4),
      ];

      const comp = makeComp("Test", [
        { id: "tau-split", text: "hello world foo bar\n", mediaRefId: "combined-1", offset: 0, duration: 4 },
      ]);

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 4 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
        compositions: [comp],
      });

      const result = applyEdits(project, [
        {
          type: "replaceTau",
          tauId: "tau-split",
          newTaus: [
            { mediaRefId: "combined-1", offset: asTrack(0), duration: 2, text: "hello world\n" },
            { mediaRefId: "combined-1", offset: asTrack(2), duration: 2, text: "foo bar\n" },
          ],
        },
      ]);

      const taus = result.compositions[0].taus;
      expect(taus).toHaveLength(2);
      expect(taus[0].id).toBe("tau-split"); // first reuses original ID
      expect(taus[0].text.string).toBe("hello world\n");
      expect(taus[0].audioSegment?.offset).toBe(0);
      expect(taus[0].audioSegment?.duration).toBe(2);
      expect(taus[1].text.string).toBe("foo bar\n");
      expect(taus[1].audioSegment?.offset).toBe(2);
      expect(taus[1].audioSegment?.duration).toBe(2);
    });
  });

  describe("replaceTau — split with spacer", () => {
    it("handles spacer taus (mediaRefId undefined)", () => {
      const alignment = [
        word("hello", 0, 1),
        word("world", 1, 2),
        word("foo", 3, 4),
      ];

      const comp = makeComp("Test", [
        { id: "tau-1", text: "hello world foo\n", mediaRefId: "combined-1", offset: 0, duration: 4 },
      ]);

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 4 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
        compositions: [comp],
      });

      // Split into: audio + spacer + audio (like remove-continuers does)
      const result = applyEdits(project, [
        {
          type: "replaceTau",
          tauId: "tau-1",
          newTaus: [
            { mediaRefId: "combined-1", offset: asTrack(0), duration: 2, text: "hello world\n" },
            { offset: asTrack(2), duration: 1, gain: 0 },  // spacer — no mediaRefId
            { mediaRefId: "combined-1", offset: asTrack(3), duration: 1, text: "foo\n" },
          ],
        },
      ]);

      const taus = result.compositions[0].taus;
      expect(taus).toHaveLength(3);
      expect(taus[0].text.string).toBe("hello world\n");
      expect(taus[0].audioSegment?.mediaRefId).toBe("combined-1");
      // Spacer: no mediaRefId, gain 0, text is " "
      expect(taus[1].audioSegment?.mediaRefId).toBeUndefined();
      expect(taus[1].audioSegment?.gain).toBe(0);
      expect(taus[1].text.string).toBe(" ");
      // Third tau
      expect(taus[2].text.string).toBe("foo\n");
      expect(taus[2].audioSegment?.mediaRefId).toBe("combined-1");
    });
  });

  describe("replaceTau — a spacer carries no words", () => {
    it("a spacer at offset 0 does not take the recording's first words (text omitted)", () => {
      const alignment = [word("hello", 0, 1), word("world", 1, 2), word("foo", 3, 4)];
      const comp = makeComp("Test", [{ id: "tau-1", text: "foo\n", mediaRefId: "combined-1", offset: 3, duration: 1 }]);
      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "hello world foo\n", offset: 0, duration: 4 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
        compositions: [comp],
      });
      const result = applyEdits(project, [
        {
          type: "replaceTau",
          tauId: "tau-1",
          newTaus: [
            { mediaRefId: undefined, offset: asTrack(0), duration: 2, gain: 0, suppressAutoMerge: true },
            { mediaRefId: "combined-1", offset: asTrack(3), duration: 1, suppressAutoMerge: true },
          ],
        },
      ]);
      const taus = result.compositions[0].taus;
      expect(taus[0].audioSegment?.mediaRefId).toBeUndefined();
      expect(taus[0].text.string).toBe(" "); // was "hello world " — the words at source [0, 2)
      expect(taus[1].text.string).toBe("foo\n");
    });
  });

  describe("text omission — derives from alignment", () => {
    it("derives text from alignment when text is omitted", () => {
      const alignment = [
        word("hello", 0, 1, "speaker-a"),
        word("world", 1, 2, "speaker-a"),
        word("foo", 2.5, 3, "speaker-b"),
        word("bar", 3, 4, "speaker-b"),
      ];

      const comp = makeComp("Test", [
        { id: "tau-1", text: "hello world foo bar\n", mediaRefId: "combined-1", offset: 0, duration: 4 },
      ]);

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "hello world foo bar\n", offset: 0, duration: 4 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
        compositions: [comp],
      });

      // Replace with text omitted — should derive from formattedWords
      const result = applyEdits(project, [
        {
          type: "replaceTau",
          tauId: "tau-1",
          newTaus: [{ mediaRefId: "combined-1", offset: asTrack(0), duration: 4 }],
        },
      ]);

      const taus = result.compositions[0].taus;
      expect(taus).toHaveLength(1);
      // All four words should be included (all speakers), preserving original formatting
      expect(taus[0].text.string).toBe("hello world foo bar\n");
    });
  });

  describe("text omission — span reaching past the original tau", () => {
    const alignment = [
      word("one", 0, 1), word("two", 1, 2), word("three", 2, 3), word("four", 3, 4), word("five", 4, 5),
    ];
    const setup = () =>
      buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "one two three four five\n", offset: 0, duration: 5 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
        compositions: [makeComp("Test", [{ id: "tau-1", text: "Two, three.\n", mediaRefId: "combined-1", offset: 1, duration: 2 }])],
      });

    it("an extended edge takes the newly covered words, keeping the original's formatting", () => {
      const result = applyEdits(setup(), [
        { type: "replaceTau", tauId: "tau-1", newTaus: [{ mediaRefId: "combined-1", offset: asTrack(0), duration: 4 }] },
      ]);
      expect(result.compositions[0].taus[0].text.string.trim()).toBe("one Two, three. four");
    });

    it("a swap to source outside the original span is not left wordless", () => {
      const result = applyEdits(setup(), [
        { type: "replaceTau", tauId: "tau-1", newTaus: [{ mediaRefId: "combined-1", offset: asTrack(3), duration: 2 }] },
      ]);
      expect(result.compositions[0].taus[0].text.string.trim()).toBe("four five");
    });
  });

  describe("text validation", () => {
    it("passes when provided text matches alignment", () => {
      const alignment = [word("hello", 0, 1), word("world", 1, 2)];

      const comp = makeComp("Test", [
        { id: "tau-1", text: "hello world\n", mediaRefId: "combined-1", offset: 0, duration: 2 },
      ]);

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 2 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
        compositions: [comp],
      });

      // Should not throw
      expect(() =>
        applyEdits(project, [
          {
            type: "replaceTau",
            tauId: "tau-1",
            newTaus: [{ mediaRefId: "combined-1", offset: asTrack(0), duration: 2, text: "Hello, World!\n" }],
          },
        ]),
      ).not.toThrow();
    });

    it("warns when provided text does not match alignment", () => {
      const alignment = [word("hello", 0, 1), word("world", 1, 2)];

      const comp = makeComp("Test", [
        { id: "tau-1", text: "hello world\n", mediaRefId: "combined-1", offset: 0, duration: 2 },
      ]);

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 2 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
        compositions: [comp],
      });

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      applyEdits(project, [
        {
          type: "replaceTau",
          tauId: "tau-1",
          newTaus: [{ mediaRefId: "combined-1", offset: asTrack(0), duration: 2, text: "goodbye world\n" }],
        },
      ]);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("Text validation warning"));
      warnSpy.mockRestore();
    });
  });

  describe("text omission — track tau whose text does not pair", () => {
    // formattedWordsForTrack used to SKIP a tau whose text fails to pair against the alignment,
    // so the container words had nothing for its span and a split carved "\n" pieces over
    // spoken words — new drift, inherited by every later split (ep124 lost 13k words, 31 min
    // of blank comp clips, that way). Now the resolver keeps the raw words for such a tau,
    // and the split carves from them.
    it("carves the pieces from the raw alignment words instead of writing blank text", () => {
      const trackAlignment = [word("hello", 0, 1), word("world", 1, 2), word("foo", 2, 3), word("bar", 3, 4)];
      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment,
        // Drifted text: five tokens over four words — pairing throws, the tau is skipped.
        trackTaus: [{ id: "track-tau-1", text: "hello there world foo bar\n", offset: 0, duration: 4 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: [...trackAlignment],
      });
      // The resolver falls back to the raw words for the drifted tau rather than dropping them.
      expect(project.tracks[0].formattedWords.map((w) => w.formatted)).toEqual(["hello", "world", "foo", "bar"]);

      const result = applyEdits(project, [
        {
          type: "replaceTau",
          tauId: "track-tau-1",
          newTaus: [
            { mediaRefId: "track-1", offset: asTrack(0), duration: 2 },
            { offset: asTrack(0), duration: 1, gain: 0 }, // spacer
            { mediaRefId: "track-1", offset: asTrack(2), duration: 2 },
          ],
        },
        { type: "rebuildSequenceAlignment", sequenceMediaRefId: asSeqRefId("combined-1") },
      ]);
      const texts = result.tracks[0].scene.timeline.superTau.taus.map((t) => t.text.string);
      // The piece that ends mid-clip ends with a space, not a paragraph break: only the piece
      // that ends where the clip ended ends its paragraph (test/split-drifted-clip-rejoin.test.ts).
      expect(texts).toEqual(["hello world ", " ", "foo bar\n"]);
      // And the pieces now pair, so the track's words are back.
      expect(result.tracks[0].formattedWords.map((w) => w.bare)).toEqual(["hello", "world", "foo", "bar"]);
    });
  });

  describe("a track clip replaced with no rebuild after it", () => {
    it("is refused, by the name of the sequence", () => {
      const trackAlignment = [
        word("hello", 0, 1),
        word("world", 1, 2),
        word("foo", 2, 3),
        word("bar", 3, 4),
      ];
      const combinedAlignment = [...trackAlignment];

      // Composition references the combined mediaRefId with text covering all words
      const comp = makeComp("Test", [
        { id: "comp-tau-1", text: "hello world foo bar\n", mediaRefId: "combined-1", offset: 0, duration: 4 },
      ]);

      // Track has a single tau covering 0-4
      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment,
        trackTaus: [{ id: "track-tau-1", text: "hello world foo bar\n", offset: 0, duration: 4 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment,
        compositions: [comp],
      });

      const cut: Edit = { type: "replaceTau", tauId: "track-tau-1", newTaus: [{ mediaRefId: "track-1", offset: asTrack(0), duration: 2 }] };
      const rebuild: Edit = { type: "rebuildSequenceAlignment", sequenceMediaRefId: asSeqRefId("combined-1") };
      expect(() => applyEdits(project, [cut])).toThrow(/no rebuildSequenceAlignment after it for "Transcript"/);
      expect(() => applyEdits(project, [rebuild, cut])).toThrow(/no rebuildSequenceAlignment after it/);
      expect(() => applyEdits(project, [cut, { ...rebuild, preserveCompText: true }])).toThrow(/no rebuildSequenceAlignment after it/);
      expect(applyEdits(project, [cut, rebuild]).compositions[0].taus[0].text.string).toBe("hello world\n");
    });
  });

  describe("marker re-anchoring", () => {
    it("re-anchors markers to correct new taus after split", () => {
      const alignment = [
        word("hello", 0, 1),
        word("world", 1, 2),
        word("foo", 2, 3),
        word("bar", 3, 4),
      ];

      // Marker at char 15 of the original tau text "hello world foo bar\n".
      // Re-anchoring is by SOURCE time: char 15 falls in "foo"'s rendered span
      // ("foo " = chars 12-15), so the anchor resolves to foo's source-time 2.0s, three characters in.
      const marker: MarkerComponent = {
        type: "markerComponent",
        id: "marker-1",
        text: "Late marker",
        tauAnchor: { tauId: "tau-orig", location: 15 },
      };

      const comp = makeComp(
        "Test",
        [{ id: "tau-orig", text: "hello world foo bar\n", mediaRefId: "combined-1", offset: 0, duration: 4 }],
        [marker],
      );

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 4 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
        // Real word sequence so the anchor resolves to a source time.
        combinedTranscriptText: "hello world foo bar\n",
        compositions: [comp],
      });

      // Split into two 2s taus
      const result = applyEdits(project, [
        {
          type: "replaceTau",
          tauId: "tau-orig",
          newTaus: [
            { mediaRefId: "combined-1", offset: asTrack(0), duration: 2, text: "hello world\n" },
            { mediaRefId: "combined-1", offset: asTrack(2), duration: 2, text: "foo bar\n" },
          ],
        },
      ]);

      // Source-time 2.0 lands on the second tau (covers source [2, 4)).
      const noAudio = result.compositions[0].composition.timeline.noAudioTrack;
      expect(noAudio?.components).toHaveLength(1);
      const reanchored = noAudio!.components[0] as MarkerComponent;
      // Second tau's ID is not tau-orig (that's the first tau)
      const secondTauId = result.compositions[0].taus[1].id;
      expect(reanchored.tauAnchor.tauId).toBe(secondTauId);
      // In the second tau ("foo bar\n") the word covering source-time 2.0 is
      // "foo", and the marker stays after its third character. Must be an integer.
      expect(reanchored.tauAnchor.location).toBe(3);
      expect(Number.isInteger(reanchored.tauAnchor.location)).toBe(true);
    });

    // Regression: a silence-style batch that shrinks an
    // earlier tau AND splits the late tau (dropping interior silence) must keep
    // three markers on the late tau's words — NOT ratchet them onto the last
    // tau. Words carry source-time gaps ([3,5) after "cc", [7,8) inside the late
    // tau) that the shrink/split remove.
    it("keeps 3 markers on their words across a shrink+split silence batch (no end-ratchet)", () => {
      const alignment = [
        word("aa", 0, 1), word("bb", 1, 2), word("cc", 2, 3),   // tau-early, then silence [3,5)
        word("dd", 5, 6), word("ee", 6, 7),                       // late tau, then silence [7,8)
        word("ff", 8, 9), word("gg", 9, 10), word("hh", 10, 11),
      ];

      // Late tau text "dd ee ff gg hh\n": dd[0,3) ee[3,6) ff[6,9) gg[9,12) hh[12,15)
      const mEarly: MarkerComponent = { type: "markerComponent", id: "m-early", text: "ee", tauAnchor: { tauId: "tau-late", location: 3 } };  // ee → src 6
      const mMid: MarkerComponent = { type: "markerComponent", id: "m-mid", text: "gg", tauAnchor: { tauId: "tau-late", location: 9 } };      // gg → src 9
      const mLate: MarkerComponent = { type: "markerComponent", id: "m-late", text: "hh", tauAnchor: { tauId: "tau-late", location: 12 } };   // hh → src 10

      const comp = makeComp(
        "Test",
        [
          { id: "tau-early", text: "aa bb cc\n", mediaRefId: "combined-1", offset: 0, duration: 5 },
          { id: "tau-late", text: "dd ee ff gg hh\n", mediaRefId: "combined-1", offset: 5, duration: 6 },
        ],
        [mEarly, mMid, mLate],
      );

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 11 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
        combinedTranscriptText: "aa bb cc dd ee ff gg hh\n",
        compositions: [comp],
      });

      const result = applyEdits(project, [
        // shrink tau-early: drop trailing silence [3,5)
        { type: "replaceTau", tauId: "tau-early", newTaus: [{ mediaRefId: "combined-1", offset: asTrack(0), duration: 3, text: "aa bb cc\n" }] },
        // split tau-late: drop interior silence [7,8) → "dd ee\n" + "ff gg hh\n"
        { type: "replaceTau", tauId: "tau-late", newTaus: [
          { mediaRefId: "combined-1", offset: asTrack(5), duration: 2, text: "dd ee\n" },
          { mediaRefId: "combined-1", offset: asTrack(8), duration: 3, text: "ff gg hh\n" },
        ] },
      ]);

      const comps = result.compositions[0];
      const taus = comps.taus;
      // 3 taus now: aa-bb-cc, dd-ee (reuses tau-late id), ff-gg-hh (new)
      const firstKeep = taus.find((t) => t.text.string === "dd ee\n")!;
      const secondKeep = taus.find((t) => t.text.string === "ff gg hh\n")!;
      const byId = Object.fromEntries(
        (comps.composition.timeline.noAudioTrack!.components as MarkerComponent[]).map((c) => [c.id, c]),
      );

      // ee (src 6) → first keep "dd ee\n": ee at char 3
      expect(byId["m-early"].tauAnchor.tauId).toBe(firstKeep.id);
      expect(byId["m-early"].tauAnchor.location).toBe(3);
      // gg (src 9) → second keep "ff gg hh\n": gg at char 3
      expect(byId["m-mid"].tauAnchor.tauId).toBe(secondKeep.id);
      expect(byId["m-mid"].tauAnchor.location).toBe(3);
      // hh (src 10) → second keep "ff gg hh\n": hh at char 6 — NOT ratcheted to end
      expect(byId["m-late"].tauAnchor.tauId).toBe(secondKeep.id);
      expect(byId["m-late"].tauAnchor.location).toBe(6);

      // Every location is an integer (Descript asserts this).
      for (const c of Object.values(byId)) {
        expect(Number.isInteger(c.tauAnchor.location)).toBe(true);
      }
    });

    // The word an anchor sits on can genuinely disappear (a strike edit). Source
    // resolution then finds no covering tau and falls back to the nearest
    // surviving word — never dropping the marker or leaving a stale location.
    it("falls back to nearest surviving word when the anchored word is struck", () => {
      const alignment = [word("aa", 0, 1), word("bb", 1, 2), word("cc", 2, 3)];

      // Marker on "bb" (char 3 of "aa bb cc\n" → source 1).
      const m: MarkerComponent = { type: "markerComponent", id: "m-bb", text: "bb", tauAnchor: { tauId: "tau-1", location: 3 } };

      const comp = makeComp(
        "Test",
        [{ id: "tau-1", text: "aa bb cc\n", mediaRefId: "combined-1", offset: 0, duration: 3 }],
        [m],
      );

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 3 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
        combinedTranscriptText: "aa bb cc\n",
        compositions: [comp],
      });

      // Strike "bb": keep only aa [0,1) and cc [2,3) — bb's source [1,2) is gone.
      const result = applyEdits(project, [
        { type: "replaceTau", tauId: "tau-1", newTaus: [
          { mediaRefId: "combined-1", offset: asTrack(0), duration: 1, text: "aa\n" },
          { mediaRefId: "combined-1", offset: asTrack(2), duration: 1, text: "cc\n" },
        ] },
      ]);

      const comps = result.compositions[0];
      const marker = comps.composition.timeline.noAudioTrack!.components[0] as MarkerComponent;
      // Must land on a surviving tau (nearest word), not vanish or dangle.
      const survivingIds = new Set(comps.taus.map((t) => t.id));
      expect(survivingIds.has(marker.tauAnchor.tauId)).toBe(true);
      expect(Number.isInteger(marker.tauAnchor.location)).toBe(true);
      // Nearest to bb's source (1.0) is the "aa\n" keep, at its trailing edge.
      const aaKeep = comps.taus.find((t) => t.text.string === "aa\n")!;
      expect(marker.tauAnchor.tauId).toBe(aaKeep.id);
    });

    // Regression for a real video project (2026-09-25). A composition built from
    // retakes plays the source OUT OF ORDER, so when the paragraph a heading sits on is
    // deleted, "the nearest surviving tau by source time" is not the tau next to where
    // it was: the heading "5. Definition" (a take at src 265 s) jumped onto a paragraph
    // of the NEXT section (src 464 s) instead of its own next paragraph (src 2009 s),
    // landing AFTER that section's heading — and Descript rejected the document
    // ("Components are in incorrect order"). The anchor must stay in its
    // composition-order neighbourhood: the successor's start.
    it("hands a deleted paragraph's heading to the next paragraph in COMPOSITION order, not the source-nearest tau", () => {
      const alignment = [word("aa", 0, 1), word("bb", 1, 2), word("cc", 40, 41), word("ee", 50, 51), word("dd", 80, 81)];
      const cardAt = (id: string, tauId: string, tb: number): CardBoundaryComponent =>
        ({ type: "cardBoundaryComponent", id, tauAnchor: { tauId, location: 0 }, sortTiebreaker: tb, layers: [] });
      const markerAt = (id: string, text: string, tauId: string, tb: number): MarkerComponent =>
        ({ type: "markerComponent", id, text, tauAnchor: { tauId, location: 0 }, sortTiebreaker: tb });

      // Section A: tau-a (src 0). Section B: tau-b (src 40) — its heading — then tau-c (src 80).
      // Section C: tau-d (src 50): the source-nearest survivor to 40, but the WRONG neighbour.
      const comp = makeComp(
        "Retakes",
        [
          { id: "tau-a", text: "aa bb\n", mediaRefId: "combined-1", offset: 0, duration: 2 },
          { id: "tau-b", text: "cc\n", mediaRefId: "combined-1", offset: 40, duration: 1 },
          { id: "tau-c", text: "dd\n", mediaRefId: "combined-1", offset: 80, duration: 1 },
          { id: "tau-d", text: "ee\n", mediaRefId: "combined-1", offset: 50, duration: 1 },
        ],
        [markerAt("m-A", "A", "tau-a", 0.003), markerAt("m-B", "B", "tau-b", 0.004), markerAt("m-C", "C", "tau-d", 0.005)],
      );
      comp.timeline.cards!.components = [cardAt("c-A", "tau-a", 0.002), cardAt("c-B", "tau-b", 0.003), cardAt("c-C", "tau-d", 0.004)];

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 81 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
        combinedTranscriptText: "aa bb cc ee dd\n",
        compositions: [comp],
      });

      // Delete section B's first paragraph outright.
      const result = applyEdits(project, [{ type: "replaceTau", tauId: "tau-b", newTaus: [] }]);

      const tl = result.compositions[0].composition.timeline;
      const cards = tl.cards!.components as CardBoundaryComponent[];
      const markers = tl.noAudioTrack!.components as MarkerComponent[];
      const cB = cards.find((c) => c.id === "c-B")!;
      const mB = markers.find((m) => m.id === "m-B")!;
      // Onto its own section's next paragraph (tau-c), at its start — not tau-d.
      expect(cB.tauAnchor).toEqual({ tauId: "tau-c", location: 0 });
      expect(mB.tauAnchor).toEqual({ tauId: "tau-c", location: 0 });
      // Stored order follows the composition: A (tau-a), B (tau-c), C (tau-d).
      expect(cards.map((c) => c.tauAnchor.tauId)).toEqual(["tau-a", "tau-c", "tau-d"]);
      expect(markers.map((m) => m.text)).toEqual(["A", "B", "C"]);
      expect(runRule(compComponentsUnorderedRule, result.doc)).toEqual([]);
    });

    it("hands a deleted LAST paragraph's heading to the surviving predecessor's end", () => {
      const alignment = [word("aa", 0, 1), word("bb", 1, 2), word("cc", 40, 41), word("dd", 80, 81)];
      const markerAt = (id: string, text: string, tauId: string, tb: number): MarkerComponent =>
        ({ type: "markerComponent", id, text, tauAnchor: { tauId, location: 0 }, sortTiebreaker: tb });
      const comp = makeComp(
        "Tail",
        [
          { id: "tau-a", text: "aa bb\n", mediaRefId: "combined-1", offset: 0, duration: 2 },
          { id: "tau-b", text: "dd\n", mediaRefId: "combined-1", offset: 80, duration: 1 },
          { id: "tau-c", text: "cc\n", mediaRefId: "combined-1", offset: 40, duration: 1 },
        ],
        [markerAt("m-A", "A", "tau-a", 0.003), markerAt("m-last", "last", "tau-c", 0.004)],
      );
      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 81 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
        combinedTranscriptText: "aa bb cc dd\n",
        compositions: [comp],
      });
      const result = applyEdits(project, [{ type: "replaceTau", tauId: "tau-c", newTaus: [] }]);
      const mLast = (result.compositions[0].composition.timeline.noAudioTrack!.components as MarkerComponent[]).find((m) => m.id === "m-last")!;
      // Source-nearest to 40 would be tau-a (ends at 2); composition order says tau-b, at its end.
      expect(mLast.tauAnchor).toEqual({ tauId: "tau-b", location: 3 });
      expect(runRule(compComponentsUnorderedRule, result.doc)).toEqual([]);
    });
  });

  describe("start card pinning (leading silence split)", () => {
    it("keeps the composition's first card on taus[0] when a split leaves wordless taus ahead of the first word", () => {
      // First word starts 0.8s in — the recording opens with silence.
      const alignment = [word("hello", 0.8, 1.5), word("world", 1.5, 2.5)];
      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "hello world\n", offset: 0, duration: 3 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
        combinedTranscriptText: "hello world\n",
      });

      const withComp = applyEdits(project, [
        {
          type: "addComposition",
          name: "Speed",
          specs: [{ mediaRefId: "combined-1", offset: asTrack(0), duration: 3, text: "hello world\n" }],
          cardBoundaries: [{ tauIndex: 0 }],
        },
      ]);
      const compBefore = withComp.compositions[0];
      const original = compBefore.taus[0];
      expect((compBefore.composition.timeline.cards!.components[0] as CardBoundaryComponent).tauAnchor.tauId).toBe(original.id);

      // speed-silence shape: 0.25s audible pad, 0.49s sped silence, then speech from 0.74s.
      const result = applyEdits(withComp, [
        {
          type: "replaceTau",
          tauId: original.id,
          newTaus: [
            { mediaRefId: "combined-1", offset: asTrack(0), duration: 0.25, speed: 1, suppressAutoMerge: true },
            { mediaRefId: "combined-1", offset: asTrack(0.25), duration: 0.49, speed: 2, suppressAutoMerge: true },
            { mediaRefId: "combined-1", offset: asTrack(0.74), duration: 2.26, speed: 1, suppressAutoMerge: true },
          ],
        },
      ]);

      const comp = result.compositions[0];
      expect(comp.taus).toHaveLength(3);
      const card = comp.composition.timeline.cards!.components[0] as CardBoundaryComponent;
      // Source-time placement alone would follow "hello" onto the third tau
      // (offset 0.74); the start card is structural and must stay on taus[0] @ 0.
      expect(card.tauAnchor.tauId).toBe(comp.taus[0].id);
      expect(card.tauAnchor.location).toBe(0);
    });
  });

  describe("multi-edit", () => {
    it("applies multiple replaceTau edits in one call", () => {
      const alignment = [
        word("hello", 0, 1),
        word("world", 1, 2),
        word("foo", 3, 4),
        word("bar", 4, 5),
      ];

      const comp = makeComp("Test", [
        { id: "tau-a", text: "hello world\n", mediaRefId: "combined-1", offset: 0, duration: 2 },
        { id: "tau-b", text: "foo bar\n", mediaRefId: "combined-1", offset: 3, duration: 2 },
      ]);

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 5 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
        compositions: [comp],
      });

      const result = applyEdits(project, [
        {
          type: "replaceTau",
          tauId: "tau-a",
          newTaus: [{ mediaRefId: "combined-1", offset: asTrack(0), duration: 1, text: "hello\n" }],
        },
        {
          type: "replaceTau",
          tauId: "tau-b",
          newTaus: [{ mediaRefId: "combined-1", offset: asTrack(3), duration: 1, text: "foo\n" }],
        },
      ]);

      const taus = result.compositions[0].taus;
      expect(taus).toHaveLength(2);
      expect(taus[0].text.string).toBe("hello\n");
      expect(taus[0].audioSegment?.duration).toBe(1);
      expect(taus[1].text.string).toBe("foo\n");
      expect(taus[1].audioSegment?.duration).toBe(1);
    });
  });

  describe("three-layer cascade", () => {
    it("writes the sequence, its transcript and the composition anew", () => {
      const trackAlignment = [
        word("hello", 0, 1),
        word("world", 1, 2),
        word("foo", 2, 3),
        word("bar", 3, 4),
      ];
      const combinedAlignment = [...trackAlignment];

      // Composition references the combined mediaRefId with text covering all words
      const comp = makeComp("Test", [
        { text: "hello world foo bar\n", mediaRefId: "combined-1", offset: 0, duration: 4 },
      ]);

      // Track has a single tau covering 0-4; transcript text covers all words
      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment,
        trackTaus: [{ id: "track-tau-1", text: "hello world foo bar\n", offset: 0, duration: 4 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment,
        compositions: [comp],
      });


      // Replace track tau to only cover 0-2 (dropping "foo" and "bar")
      const result = applyEdits(project, [
        {
          type: "replaceTau",
          tauId: "track-tau-1",
          newTaus: [
            { mediaRefId: "track-1", offset: asTrack(0), duration: 2, text: "hello world\n" },
          ],
        },
        { type: "rebuildSequenceAlignment", sequenceMediaRefId: asSeqRefId("combined-1") },
      ]);

      const seq = result.sequences[0];
      expect((seq.mediaRef.voiceover?.metadata?.alignment ?? []).map((w) => w.word)).toEqual(["hello", "world"]);
      expect(seq.transcript.timeline.superTau.taus[0].text.string.trim()).toBe("hello world");

      const compTaus = result.compositions[0].taus;
      expect(compTaus).toHaveLength(1);
      expect(compTaus[0].text.string).toBe("hello world\n");
    });
  });

  describe("addComposition — duplicate name guard", () => {
    it("throws when adding a composition with a duplicate name", () => {
      const alignment = [word("hello", 0, 1), word("world", 1, 2)];

      const comp = makeComp("Test", [
        { text: "hello world\n", mediaRefId: "combined-1", offset: 0, duration: 2 },
      ]);

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 2 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
        compositions: [comp],
      });

      expect(() =>
        applyEdits(project, [
          {
            type: "addComposition",
            name: "Test",
            specs: [{ mediaRefId: "combined-1", offset: asTrack(0), duration: 2, text: "hello world\n" }],
          },
        ]),
      ).toThrow(/composition "Test" already exists/);
    });
  });

  describe("addComposition", () => {
    it("creates a new composition with specs", () => {
      const alignment = [
        word("hello", 0, 1),
        word("world", 1, 2),
        word("foo", 2, 3),
      ];

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 3 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
      });

      const result = applyEdits(project, [
        {
          type: "addComposition",
          name: "New Comp",
          specs: [
            { mediaRefId: "combined-1", offset: asTrack(0), duration: 2, text: "hello world\n" },
            { mediaRefId: "combined-1", offset: asTrack(2), duration: 1, text: "foo " },
          ],
        },
      ]);

      expect(result.compositions).toHaveLength(1);
      const comp = result.compositions[0];
      expect(comp.composition.name).toBe("New Comp");
      expect(comp.taus).toHaveLength(2);
      expect(comp.taus[0].text.string).toBe("hello world\n");
      // A non-continuing (paragraph-ending) tau force-appends "\n" (trailing
      // space stripped) — see buildAddCompositionEdit. Only continuesAsParagraph
      // specs keep a trailing space.
      expect(comp.taus[1].text.string).toBe("foo\n");
    });
  });

  // ─── a track clip cut, then the rebuild ────────────────────────────────────────────

  describe("a track clip cut and rebuilt: multiple compositions", () => {
    it("refreshes all compositions referencing the same sequence", () => {
      const trackAlignment = [
        word("hello", 0, 1),
        word("world", 1, 2),
        word("foo", 2, 3),
        word("bar", 3, 4),
      ];
      const combinedAlignment = [...trackAlignment];

      const compA = makeComp("Comp A", [
        { text: "hello world foo bar\n", mediaRefId: "combined-1", offset: 0, duration: 4 },
      ]);
      const compB = makeComp("Comp B", [
        { text: "hello world\n", mediaRefId: "combined-1", offset: 0, duration: 2 },
        { text: "foo bar\n", mediaRefId: "combined-1", offset: 2, duration: 2 },
      ]);

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment,
        trackTaus: [{ id: "track-tau-1", text: "hello world foo bar\n", offset: 0, duration: 4 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment,
        compositions: [compA, compB],
      });

      // Trim track to first 2 seconds — drops "foo" and "bar"
      const result = applyEdits(project, [
        {
          type: "replaceTau",
          tauId: "track-tau-1",
          newTaus: [{ mediaRefId: "track-1", offset: asTrack(0), duration: 2, text: "hello world\n" }],
        },
        { type: "rebuildSequenceAlignment", sequenceMediaRefId: asSeqRefId("combined-1") },
      ]);

      // Comp A: single tau should lose "foo bar"
      const compATaus = result.compositions.find(c => c.composition.name === "Comp A")!.taus;
      expect(compATaus).toHaveLength(1);
      expect(compATaus[0].text.string).toBe("hello world\n");

      // Comp B: first tau unchanged, second tau's words should be pruned
      const compBTaus = result.compositions.find(c => c.composition.name === "Comp B")!.taus;
      expect(compBTaus).toHaveLength(2);
      expect(compBTaus[0].text.string).toBe("hello world\n");
      expect(compBTaus[1].text.string).toBe("\n"); // all words removed
    });
  });

  describe("a track clip cut and rebuilt: sequence with multiple tracks", () => {
    it("combines words from all tracks when refreshing", () => {
      // Two tracks with different time ranges — no overlap
      const track1Alignment = [word("hello", 0, 1), word("world", 1, 2)];
      const track2Alignment = [word("foo", 2, 3), word("bar", 3, 4)];
      const combinedAlignment = [...track1Alignment, ...track2Alignment];

      const comp = makeComp("Test", [
        { text: "hello world foo bar\n", mediaRefId: "combined-1", offset: 0, duration: 4 },
      ]);

      // Build a project with two tracks manually
      const trackRef1 = makeMediaRef("track-1", track1Alignment);
      const trackRef2 = makeMediaRef("track-2", track2Alignment);
      const combinedRef = makeMediaRef("combined-1", combinedAlignment, {
        trackSceneIds: ["scene-1", "scene-2"],
      });

      const scene1 = makeScene("scene-1", "track-1", [
        { id: "t1-tau", text: "hello world\n", offset: 0, duration: 2 },
      ]);
      const scene2 = makeScene("scene-2", "track-2", [
        // track 2 starts 2 s in: a gap first, so its audio plays at its recording time
        { text: "\n", offset: 0, duration: 2, gap: true },
        { id: "t2-tau", text: "foo bar\n", offset: 2, duration: 2 },
      ]);

      const t1Transcript = makeTranscript("track-1", "hello world\n");
      const t2Transcript = makeTranscript("track-2", "foo bar\n");
      const combinedTranscript = makeTranscript("combined-1", "hello world foo bar\n");

      const doc: DescriptDocument = {
        documentVersion: 1,
        projectId: "test-project",
        mediaLibrary: { mediaRefs: [trackRef1, trackRef2, combinedRef] },
        compositions: [comp],
        sequenceScenes: [scene1, scene2],
        transcripts: [t1Transcript, t2Transcript, combinedTranscript],
        voices: [],
      };

      const project = resolveProject(doc);

      // Replace track-1's tau to only keep "hello" (0-1s)
      const result = applyEdits(project, [
        {
          type: "replaceTau",
          tauId: "t1-tau",
          newTaus: [{ mediaRefId: "track-1", offset: asTrack(0), duration: 1, text: "hello\n" }],
        },
        { type: "rebuildSequenceAlignment", sequenceMediaRefId: asSeqRefId("combined-1") },
      ]);

      // Composition should show words from both tracks: "hello" from track-1, "foo bar" from track-2
      const compTaus = result.compositions[0].taus;
      expect(compTaus).toHaveLength(1);
      expect(compTaus[0].text.string).toBe("hello\nfoo bar\n");
    });
  });

  describe("a track clip cut and rebuilt: composition with taus from multiple sequences", () => {
    it("only refreshes taus from the edited sequence", () => {
      // Sequence 1: words "hello world" (track-1, combined-1)
      const track1Alignment = [word("hello", 0, 1), word("world", 1, 2)];
      const trackRef1 = makeMediaRef("track-1", track1Alignment);
      const combinedRef1 = makeMediaRef("combined-1", track1Alignment, {
        trackSceneIds: ["scene-1"],
      });
      const scene1 = makeScene("scene-1", "track-1", [
        { id: "t1-tau", text: "hello world\n", offset: 0, duration: 2 },
      ]);

      // Sequence 2: words "foo bar" (track-2, combined-2)
      const track2Alignment = [word("foo", 0, 1), word("bar", 1, 2)];
      const trackRef2 = makeMediaRef("track-2", track2Alignment);
      const combinedRef2 = makeMediaRef("combined-2", track2Alignment, {
        trackSceneIds: ["scene-2"],
      });
      const scene2 = makeScene("scene-2", "track-2", [
        { id: "t2-tau", text: "foo bar\n", offset: 0, duration: 2 },
      ]);

      // Composition references BOTH sequences
      const comp = makeComp("Mixed", [
        { text: "hello world\n", mediaRefId: "combined-1", offset: 0, duration: 2 },
        { text: "foo bar\n", mediaRefId: "combined-2", offset: 0, duration: 2 },
      ]);

      const doc: DescriptDocument = {
        documentVersion: 1,
        projectId: "test-project",
        mediaLibrary: { mediaRefs: [trackRef1, trackRef2, combinedRef1, combinedRef2] },
        compositions: [comp],
        sequenceScenes: [scene1, scene2],
        transcripts: [
          makeTranscript("track-1", "hello world\n"),
          makeTranscript("track-2", "foo bar\n"),
          makeTranscript("combined-1", "hello world\n"),
          makeTranscript("combined-2", "foo bar\n"),
        ],
        voices: [],
      };

      const project = resolveProject(doc);

      // Edit track-1: trim to just "hello"
      const result = applyEdits(project, [
        {
          type: "replaceTau",
          tauId: "t1-tau",
          newTaus: [{ mediaRefId: "track-1", offset: asTrack(0), duration: 1, text: "hello\n" }],
        },
        { type: "rebuildSequenceAlignment", sequenceMediaRefId: asSeqRefId("combined-1") },
      ]);

      const compTaus = result.compositions[0].taus;
      expect(compTaus).toHaveLength(2);
      // Tau from sequence 1 should be refreshed — "world" dropped
      expect(compTaus[0].text.string).toBe("hello\n");
      // Tau from sequence 2 should be unchanged
      expect(compTaus[1].text.string).toBe("foo bar\n");
    });
  });

  describe("a track clip cut and rebuilt: multi-track excise with spacer", () => {
    it("excludes excised word from track 2 but keeps all words from track 1", () => {
      // Track 1 (speaker A): "hello world" at 0-2s
      const track1Alignment = [word("hello", 0, 1), word("world", 1, 2)];
      // Track 2 (speaker B): "foo bar" at 2-4s
      const track2Alignment = [word("foo", 2, 3), word("bar", 3, 4)];
      const combinedAlignment = [...track1Alignment, ...track2Alignment];

      const trackRef1 = makeMediaRef("track-1", track1Alignment);
      const trackRef2 = makeMediaRef("track-2", track2Alignment);
      const combinedRef = makeMediaRef("combined-1", combinedAlignment, {
        trackSceneIds: ["scene-1", "scene-2"],
      });

      const scene1 = makeScene("scene-1", "track-1", [
        { id: "t1-tau", text: "hello world\n", offset: 0, duration: 2 },
      ]);
      // Track 2 has a single tau covering "foo bar"
      const scene2 = makeScene("scene-2", "track-2", [
        // track 2 starts 2 s in: a gap first, so its audio plays at its recording time
        { text: "\n", offset: 0, duration: 2, gap: true },
        { id: "t2-tau", text: "foo bar\n", offset: 2, duration: 2 },
      ]);

      const comp = makeComp("Test", [
        { text: "hello world foo bar\n", mediaRefId: "combined-1", offset: 0, duration: 4 },
      ]);

      const doc: DescriptDocument = {
        documentVersion: 1,
        projectId: "test-project",
        mediaLibrary: { mediaRefs: [trackRef1, trackRef2, combinedRef] },
        compositions: [comp],
        sequenceScenes: [scene1, scene2],
        transcripts: [
          makeTranscript("track-1", "hello world\n"),
          makeTranscript("track-2", "foo bar\n"),
          makeTranscript("combined-1", "hello world foo bar\n"),
        ],
        voices: [],
      };

      const project = resolveProject(doc);

      // Excise "foo" from track 2: replace with [spacer for 2-3, keep "bar" at 3-4]
      const result = applyEdits(project, [
        {
          type: "replaceTau",
          tauId: "t2-tau",
          newTaus: [
            { offset: asTrack(2), duration: 1, gain: 0 }, // spacer — excises "foo"
            { mediaRefId: "track-2", offset: asTrack(3), duration: 1, text: "bar\n" },
          ],
        },
        { type: "rebuildSequenceAlignment", sequenceMediaRefId: asSeqRefId("combined-1") },
      ]);

      // Composition should have all track 1 words + only "bar" from track 2
      const compTaus = result.compositions[0].taus;
      expect(compTaus).toHaveLength(1);
      expect(compTaus[0].text.string).toBe("hello world\nbar\n");
    });
  });

  // ─── rebuildSequenceAlignment tests ─────────────────────────────────────────

  describe("rebuildSequenceAlignment", () => {
    /**
     * The four parallel structures must stay byte-aligned for lJ pairing.
     * Construct a sequence whose combined alignment is missing cross-talk words
     * (simulating Descript's corrupt-word suppression), then rebuild from
     * per-track data and verify all four structures grow consistently.
     */
    it("rebuilds all four parallel structures with consistent word counts", () => {
      // Two non-overlapping tracks with distinct speakers. Per-track alignment
      // sees all 4 words but the combined alignment is missing one — simulating
      // Descript's corrupt-word suppression.
      const track1Alignment = [
        word("hello", 0, 1, "speaker-a"),
        word("world", 1, 2, "speaker-a"),
      ];
      const track2Alignment = [
        word("foo", 2, 3, "speaker-b"),
        word("bar", 3, 4, "speaker-b"),
      ];

      const staleCombinedAlignment = [
        word("hello", 0, 1, "speaker-a"),
        word("world", 1, 2, "speaker-a"),
        // "foo" missing — rebuild should recover it
        word("bar", 3, 4, "speaker-b"),
      ];

      const trackRef1 = makeMediaRef("track-1", track1Alignment);
      const trackRef2 = makeMediaRef("track-2", track2Alignment);
      const combinedRef = makeMediaRef("combined-1", staleCombinedAlignment, {
        trackSceneIds: ["scene-1", "scene-2"],
      });

      const scene1 = makeScene("scene-1", "track-1", [
        { id: "t1-tau", text: "hello world\n", offset: 0, duration: 2 },
      ]);
      const scene2 = makeScene("scene-2", "track-2", [
        // track 2 starts 2 s in: a gap first, so its audio plays at its recording time
        { text: "\n", offset: 0, duration: 2, gap: true },
        { id: "t2-tau", text: "foo bar\n", offset: 2, duration: 2 },
      ]);

      // Comp tau text reflects stale combined alignment (3 words, missing "foo")
      const comp = makeComp("Test", [
        {
          id: "comp-tau",
          text: "hello world bar\n",
          mediaRefId: "combined-1",
          offset: 0,
          duration: 4,
        },
      ]);

      const t1Transcript = makeTranscript("track-1", "hello world\n");
      const t2Transcript = makeTranscript("track-2", "foo bar\n");
      const combinedTranscript = makeTranscript("combined-1", "hello world bar\n");

      const doc: DescriptDocument = {
        documentVersion: 1,
        projectId: "test-project",
        mediaLibrary: { mediaRefs: [trackRef1, trackRef2, combinedRef] },
        compositions: [comp],
        sequenceScenes: [scene1, scene2],
        transcripts: [t1Transcript, t2Transcript, combinedTranscript],
        voices: [],
      };

      const project = resolveProject(doc);

      // Sanity: stale state has 3 words across structures
      expect(project.sequences[0].mediaRef.voiceover!.metadata!.alignment).toHaveLength(3);

      // Recovery re-derives the whole sequence: `full`. A default (partial) rebuild keeps the
      // stored words wherever the tracks didn't change — here, everywhere.
      const kept = applyEdits(project, [{ type: "rebuildSequenceAlignment", sequenceMediaRefId: asSeqRefId("combined-1") }]);
      expect(kept.sequences[0].mediaRef.voiceover!.metadata!.alignment!.map((w) => w.word)).not.toContain("foo");

      const result = applyEdits(project, [
        { type: "rebuildSequenceAlignment", sequenceMediaRefId: asSeqRefId("combined-1"), full: true },
      ]);

      const seq = result.sequences[0];
      const combinedAlignment = seq.mediaRef.voiceover!.metadata!.alignment!;
      const seqTauText = seq.transcript.timeline!.superTau!.taus[0].text.string;
      const compTauText = result.compositions[0].taus[0].text.string;

      // (1) Combined alignment recovered all 4 words (hello/world/foo/bar)
      const alignmentBareWords = combinedAlignment.map(w => w.word);
      expect(alignmentBareWords).toContain("foo");
      expect(combinedAlignment).toHaveLength(4);

      // (2) alignmentSource updated — Descript-native schema: contiguous
      // {offset, duration, sceneId, tauId} intervals with resolvable ids
      // (the old {index, mediaRefId} shape crashed Shorten word gaps).
      const alignmentSource = (seq.mediaRef.voiceover!.metadata!.alignmentSource ?? []) as {
        offset: number; duration: number; sceneId: string; tauId: string;
      }[];
      expect(alignmentSource.length).toBeGreaterThan(0);
      const sceneTauIds = new Map(
        seq.tracks.map(t => [t.scene.id, new Set(t.scene.timeline.superTau.taus.map(x => x.id))]),
      );
      let prevEnd = 0;
      for (const entry of alignmentSource) {
        expect(typeof entry.offset).toBe("number");
        expect(entry.duration).toBeGreaterThan(0);
        expect(sceneTauIds.has(entry.sceneId)).toBe(true);
        expect(sceneTauIds.get(entry.sceneId)!.has(entry.tauId)).toBe(true);
        expect(Math.abs(entry.offset - prevEnd)).toBeLessThan(1e-6); // contiguous partition
        prevEnd = entry.offset + entry.duration;
      }

      // (3) Combined transcript tau text — word count must equal alignment count
      const transcriptWordCount = seqTauText.trim().split(/\s+/).length;
      expect(transcriptWordCount).toBe(combinedAlignment.length);

      // (4) Composition tau text — word count must equal alignment count for
      // the slice [offset, offset+duration]. comp tau covers 0–4s which is
      // the full alignment range, so all 4 words should be present.
      const compWordCount = compTauText.trim().split(/\s+/).length;
      expect(compWordCount).toBe(4);
      expect(compTauText).toContain("foo");

      // Cross-check: the four-structure write must produce a drift-free doc.
      // textProblems is the same lJ-style invariant ProjectStore.save() runs.
      const driftErrors = textProblems(result.doc);
      expect(driftErrors).toEqual([]);
    });

    it("throws if the sequence is not found", () => {
      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: [word("hi", 0, 1)],
        trackTaus: [{ text: "hi\n", offset: 0, duration: 1 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: [word("hi", 0, 1)],
      });

      expect(() =>
        applyEdits(project, [
          { type: "rebuildSequenceAlignment", sequenceMediaRefId: asSeqRefId("missing-ref") },
        ]),
      ).toThrow(/not found/);
    });
  });

  // ─── copyComposition tests ──────────────────────────────────────────────────

  describe("copyComposition", () => {
    it("copies a composition with new IDs and same content", () => {
      const alignment = [word("hello", 0, 1), word("world", 1, 2)];

      const comp = makeComp("Original", [
        { id: "tau-1", text: "hello world\n", mediaRefId: "combined-1", offset: 0, duration: 2 },
      ]);

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 2 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
        compositions: [comp],
      });

      const result = applyEdits(project, [
        { type: "copyComposition", sourceCompositionName: "Original" },
      ]);

      expect(result.compositions).toHaveLength(2);
      const original = result.compositions.find(c => c.composition.name === "Original")!;
      const copy = result.compositions.find(c => c.composition.name === "Original (copy)")!;

      // Same content
      expect(copy.taus).toHaveLength(1);
      expect(copy.taus[0].text.string).toBe("hello world\n");
      expect(copy.taus[0].audioSegment?.offset).toBe(0);
      expect(copy.taus[0].audioSegment?.duration).toBe(2);

      // Different IDs
      expect(copy.composition.id).not.toBe(original.composition.id);
      expect(copy.taus[0].id).not.toBe(original.taus[0].id);
    });

    it("copies with a custom name", () => {
      const alignment = [word("hello", 0, 1)];

      const comp = makeComp("Source", [
        { text: "hello\n", mediaRefId: "combined-1", offset: 0, duration: 1 },
      ]);

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 1 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
        compositions: [comp],
      });

      const result = applyEdits(project, [
        { type: "copyComposition", sourceCompositionName: "Source", newName: "My Custom Name" },
      ]);

      expect(result.compositions).toHaveLength(2);
      expect(result.compositions[1].composition.name).toBe("My Custom Name");
    });

    it("throws when source composition is not found", () => {
      const alignment = [word("hello", 0, 1)];

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 1 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
      });

      expect(() =>
        applyEdits(project, [
          { type: "copyComposition", sourceCompositionName: "Nonexistent" },
        ]),
      ).toThrow(/composition "Nonexistent" not found/);
    });

    it("registers copy in rootCompositionFolder", () => {
      const alignment = [word("hello", 0, 1)];

      const comp = makeComp("Original", [
        { text: "hello\n", mediaRefId: "combined-1", offset: 0, duration: 1 },
      ]);

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 1 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
        compositions: [comp],
      });

      // Add rootCompositionFolder to the doc
      project.doc.rootCompositionFolder = {
        id: "folder-1",
        name: "Compositions",
        items: [{ id: comp.id, type: "composition" }],
      };

      const result = applyEdits(project, [
        { type: "copyComposition", sourceCompositionName: "Original" },
      ]);

      const folder = result.doc.rootCompositionFolder!;
      expect(folder.items).toHaveLength(2);
      const copyComp = result.compositions.find(c => c.composition.name === "Original (copy)")!;
      expect(folder.items[1].id).toBe(copyComp.composition.id);
      expect(folder.items[1].type).toBe("composition");
    });
  });

  // ─── addComposition — extended features ─────────────────────────────────────

  describe("addComposition — card boundaries and markers", () => {
    it("creates card boundaries at multiple tau indices", () => {
      const alignment = [
        word("hello", 0, 1),
        word("world", 1, 2),
        word("foo", 2, 3),
      ];

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 3 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
      });

      const result = applyEdits(project, [
        {
          type: "addComposition",
          name: "With Cards",
          specs: [
            { mediaRefId: "combined-1", offset: asTrack(0), duration: 1, text: "hello\n" },
            { mediaRefId: "combined-1", offset: asTrack(1), duration: 1, text: "world\n" },
            { mediaRefId: "combined-1", offset: asTrack(2), duration: 1, text: "foo\n" },
          ],
          cardBoundaries: [{ tauIndex: 0 }, { tauIndex: 2 }],
        },
      ]);

      const comp = result.compositions[0].composition;
      const cards = comp.timeline.cards!;
      expect(cards.components).toHaveLength(2);

      // Card boundaries should anchor to taus at indices 0 and 2
      const taus = result.compositions[0].taus;
      const anchors = cards!.components.map(
        (c) => (c as import("../lib/types.js").CardBoundaryComponent).tauAnchor.tauId,
      );
      expect(anchors).toContain(taus[0].id);
      expect(anchors).toContain(taus[2].id);
    });

    it("creates markers on noAudioTrack", () => {
      const alignment = [word("hello", 0, 1), word("world", 1, 2)];

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 2 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
      });

      const result = applyEdits(project, [
        {
          type: "addComposition",
          name: "With Markers",
          specs: [
            { mediaRefId: "combined-1", offset: asTrack(0), duration: 1, text: "hello\n" },
            { mediaRefId: "combined-1", offset: asTrack(1), duration: 1, text: "world\n" },
          ],
          markers: [
            { text: "## Introduction", tauIndex: 0 },
            { text: "## Body", tauIndex: 1 },
          ],
        },
      ]);

      const comp = result.compositions[0].composition;
      const noAudio = comp.timeline.noAudioTrack!;
      expect(noAudio.components).toHaveLength(2);

      const taus = result.compositions[0].taus;
      const m0 = noAudio!.components[0] as MarkerComponent;
      const m1 = noAudio!.components[1] as MarkerComponent;
      expect(m0.text).toBe("## Introduction");
      expect(m0.tauAnchor.tauId).toBe(taus[0].id);
      expect(m1.text).toBe("## Body");
      expect(m1.tauAnchor.tauId).toBe(taus[1].id);
    });

    it("deduplicates card boundaries from addCardBoundary and cardBoundaries", () => {
      const alignment = [word("hello", 0, 1), word("world", 1, 2)];

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 2 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
      });

      const result = applyEdits(project, [
        {
          type: "addComposition",
          name: "Dedup Cards",
          specs: [
            { mediaRefId: "combined-1", offset: asTrack(0), duration: 1, text: "hello\n" },
            { mediaRefId: "combined-1", offset: asTrack(1), duration: 1, text: "world\n" },
          ],
          addCardBoundary: true,       // adds card at tau 0
          cardBoundaries: [{ tauIndex: 0 }],  // also targets tau 0
        },
      ]);

      const cards = result.compositions[0].composition.timeline.cards!;
      // Should only have one card boundary for tau 0, not two
      expect(cards!.components).toHaveLength(1);
    });

    it("creates text-only taus without audioSegment", () => {
      const alignment = [word("hello", 0, 1)];

      const project = buildProject({
        trackMediaRefId: "track-1",
        trackSceneId: "scene-1",
        trackAlignment: alignment,
        trackTaus: [{ text: "all\n", offset: 0, duration: 1 }],
        combinedMediaRefId: "combined-1",
        combinedAlignment: alignment,
      });

      const result = applyEdits(project, [
        {
          type: "addComposition",
          name: "Mixed",
          specs: [
            { text: "Script note\n" },  // text-only — no offset/duration
            { mediaRefId: "combined-1", offset: asTrack(0), duration: 1, text: "hello\n" },
          ],
        },
      ]);

      const taus = result.compositions[0].taus;
      expect(taus).toHaveLength(2);

      // Text-only tau
      expect(taus[0].text.string).toBe("Script note\n");
      expect(taus[0].audioSegment).toBeUndefined();

      // Audio tau
      expect(taus[1].text.string).toBe("hello\n");
      expect(taus[1].audioSegment?.mediaRefId).toBe("combined-1");
    });
  });

  // ─── addComposition — text required ──────────────────────────────────────────

  describe("addComposition — text required", () => {
    it("derives text from formatted words when audio tau spec omits text", () => {
      // When text is omitted, applyEdits derives it from sliceFormattedWords +
      // renderFormattedWords, producing properly formatted text.

      const track1Alignment = [word("hello", 0, 1), word("world", 1, 2)];
      const track2Alignment = [word("yeah", 0.5, 1.0)];
      const combinedAlignment = [
        word("hello", 0, 1),
        word("yeah", 0.5, 1.0),
        word("world", 1, 2),
      ];

      // Track 1: normal speech covering 0-2s
      const scene1 = makeScene("scene-1", "track-1", [
        { id: "t1-tau", text: "hello world\n", offset: 0, duration: 2 },
      ]);

      // Track 2: backchannel excised — spacer tau with gain=0
      const scene2 = makeScene("scene-2", "track-2", [
        { id: "t2-tau", text: "\n", offset: 0.5, duration: 0.5 },
      ]);
      // Make the spacer tau match real excision: no mediaRefId, gain=0
      delete scene2.timeline.superTau.taus[0].audioSegment!.mediaRefId;
      scene2.timeline.superTau.taus[0].audioSegment!.gain = 0;

      const trackRef1 = makeMediaRef("track-1", track1Alignment);
      const trackRef2 = makeMediaRef("track-2", track2Alignment);
      const combinedRef = makeMediaRef("combined-1", combinedAlignment, {
        trackSceneIds: ["scene-1", "scene-2"],
      });

      const t1Transcript = makeTranscript("track-1", "hello world\n");
      const t2Transcript = makeTranscript("track-2", "yeah\n");
      const combinedTranscript = makeTranscript("combined-1", "hello yeah world\n");

      const doc: DescriptDocument = {
        documentVersion: 1,
        projectId: "test-project",
        mediaLibrary: { mediaRefs: [trackRef1, trackRef2, combinedRef] },
        compositions: [],
        sequenceScenes: [scene1, scene2],
        transcripts: [t1Transcript, t2Transcript, combinedTranscript],
        voices: [],
      };

      const project = resolveProject(doc);

      const result = applyEdits(project, [
        {
          type: "addComposition",
          name: "Test Comp",
          specs: [
            { mediaRefId: "combined-1", offset: asTrack(0), duration: 2 },
          ],
        },
      ]);
      const comp = result.doc.compositions.find((c) => c.name === "Test Comp");
      const tau = comp!.timeline.superTau.taus[0];
      // Text derived from formatted words — should contain the words in range
      expect(tau.text.string).toContain("hello");
      expect(tau.text.string).toContain("world");
    });
  });
});
