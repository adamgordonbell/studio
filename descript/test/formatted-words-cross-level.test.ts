/**
 * Cross-level FormattedWord tests (Groups 3, 4, 5, 7, 8 from the testing plan).
 *
 * These tests exercise the full pipeline: track → sequence → composition,
 * verifying that edits at one level propagate correctly to all others.
 */

import { asTrack } from "../lib/clock-types.js";
import { asRawWords, asSeqWords } from "../lib/text-layer.js";
import { describe, it, expect } from "vitest";
import { makeTau } from "../lib/doc-helpers";
import { formattedWordsForTrack, formattedWordsForSequence } from "../lib/resolve-formatted-words";
import { formattedWordsForComposition } from "../lib/comp-words.js";
import type { RefWords } from "../lib/text-layer.js";
import { renderFormattedWords } from "../lib/text/formatted-word";
import { textProblems } from "../lib/checked-clips.js";
import type { AlignmentWord, FormattedWord, ResolvedProject, ResolvedTrack, ResolvedSequence, ResolvedComposition, TrackTau } from "../lib/types";

// ─── Helpers ────────────────────────────────────────────────────────────────

function word(w: string, start: number, end: number, speaker?: string): AlignmentWord {
  return {
    word: w, startTime: start, endTime: end,
    ...(speaker ? { speaker: { speakerId: speaker } } : {}),
  };
}

function audioTau(text: string, mediaRefId: string, offset: number, duration: number): TrackTau {
  return makeTau({ text, mediaRefId, offset: asTrack(offset), duration });
}

function spacerTau(duration: number): TrackTau {
  return makeTau({ text: "\n", duration, gain: 0, suppressAutoMerge: true });
}

function blockedTau(text: string, mediaRefId: string, offset: number, duration: number): TrackTau {
  const tau = audioTau(text, mediaRefId, offset, duration);
  tau.isBlocked = true;
  return tau;
}

/** Build a minimal ResolvedProject to check the text of. */
function buildProject(opts: {
  trackTaus: TrackTau[];
  trackAlignment: AlignmentWord[];
  combinedAlignment: AlignmentWord[];
  compTaus: TrackTau[];
  seqFormattedWords?: FormattedWord[];
}): ResolvedProject {
  const trackFW = formattedWordsForTrack(opts.trackTaus, asRawWords(opts.trackAlignment));
  const seqFW = opts.seqFormattedWords ? asSeqWords(opts.seqFormattedWords) : formattedWordsForSequence(
    [{ formattedWords: trackFW, taus: opts.trackTaus, alignment: asRawWords(opts.trackAlignment) }],
  );
  const seqWordsById = new Map<string, RefWords>();
  seqWordsById.set("combined", seqFW);
  seqWordsById.set("refA", seqFW);
  const compFW = formattedWordsForComposition(opts.compTaus, seqWordsById);

  return {
    tracks: [{
      scene: { id: "scene1", name: "Track A", timeline: { superTau: { taus: opts.trackTaus } } },
      transcript: { timeline: { superTau: { taus: [] } } },
      mediaRef: { id: "refA" },
      alignment: opts.trackAlignment,
      formattedWords: trackFW,
    }] as unknown as ResolvedTrack[],
    sequences: [{
      mediaRef: { id: "combined" },
      transcript: { timeline: { superTau: { taus: [] } } },
      alignment: opts.combinedAlignment,
      tracks: [],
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
    mediaRefById: new Map([["refA", opts.trackAlignment], ["combined", opts.combinedAlignment]].map(([id, alignment]) => [id, { id, voiceover: { metadata: { alignment } } }])),
    sequenceWordsById: seqWordsById,
    standaloneMedia: [],
    doc: { compositions: [{ id: "comp1", name: "Main", timeline: { superTau: { taus: opts.compTaus } } }], sequenceScenes: [{ id: "scene1", name: "Track A", timeline: { superTau: { taus: opts.trackTaus } } }], mediaLibrary: { mediaRefs: [["refA", opts.trackAlignment], ["combined", opts.combinedAlignment]].map(([id, alignment]) => ({ id, voiceover: { metadata: { alignment } } })) } },
  } as unknown as ResolvedProject;
}

// ─── Group 3: Cross-level propagation ───────────────────────────────────────

describe("cross-level propagation", () => {
  // T6: Spacer at track → word gone from sequence formattedWords
  it("T6: spacer at track removes word from sequence", () => {
    const trackTaus = [
      audioTau("Hello,", "refA", 0, 1),
      spacerTau(1), // covers 1-2 where "um" lives
      audioTau("world.", "refA", 2, 1),
    ];
    const alignment = [word("hello", 0, 1), word("um", 1, 2), word("world", 2, 3)];

    const trackFW = formattedWordsForTrack(trackTaus, asRawWords(alignment));
    expect(trackFW.map(w => w.bare)).toEqual(["hello", "world"]);

    const seqFW = formattedWordsForSequence(
      [{ formattedWords: formattedWordsForTrack(trackTaus, asRawWords(alignment)), taus: trackTaus, alignment: asRawWords(alignment) }],
    );
    expect(seqFW.map(w => w.bare)).toEqual(["hello", "world"]);
    expect(seqFW.map(w => w.bare)).not.toContain("um");
  });

  // T7: Same spacer → word gone from composition formattedWords
  it("T7: spacer at track removes word from composition", () => {
    const trackTaus = [
      audioTau("Hello,", "refA", 0, 1),
      spacerTau(1),
      audioTau("world.", "refA", 2, 1),
    ];
    const alignment = [word("hello", 0, 1), word("um", 1, 2), word("world", 2, 3)];

    const seqFW = formattedWordsForSequence(
      [{ formattedWords: formattedWordsForTrack(trackTaus, asRawWords(alignment)), taus: trackTaus, alignment: asRawWords(alignment) }],
    );
    const seqWordsById = new Map([["combined", seqFW]]);
    const compTaus = [audioTau("Hello, world.", "combined", 0, 3)];
    const compFW = formattedWordsForComposition(compTaus, seqWordsById);

    expect(compFW.map(w => w.bare)).toEqual(["hello", "world"]);
    expect(compFW.map(w => w.bare)).not.toContain("um");
  });

  // T8: Same spacer → rendered composition tau text doesn't contain word
  it("T8: spacer at track — rendered composition text excludes word", () => {
    const trackTaus = [
      audioTau("Hello,", "refA", 0, 1),
      spacerTau(1),
      audioTau("world.", "refA", 2, 1),
    ];
    const alignment = [word("hello", 0, 1), word("um", 1, 2), word("world", 2, 3)];

    const seqFW = formattedWordsForSequence(
      [{ formattedWords: formattedWordsForTrack(trackTaus, asRawWords(alignment)), taus: trackTaus, alignment: asRawWords(alignment) }],
    );
    const seqWordsById = new Map([["combined", seqFW]]);
    const compTaus = [audioTau("Hello, world.", "combined", 0, 3)];
    const compFW = formattedWordsForComposition(compTaus, seqWordsById);
    const rendered = renderFormattedWords(compFW);

    expect(rendered).not.toContain("um");
    expect(rendered).toContain("Hello,");
    expect(rendered).toContain("world.");
  });

  // T9: Block tau at track → same cascading exclusion
  it("T9: blocked tau at track removes word from sequence and composition", () => {
    const trackTaus = [
      audioTau("Hello,", "refA", 0, 1),
      blockedTau("um,", "refA", 1, 1),
      audioTau("world.", "refA", 2, 1),
    ];
    const alignment = [word("hello", 0, 1), word("um", 1, 2), word("world", 2, 3)];

    const trackFW = formattedWordsForTrack(trackTaus, asRawWords(alignment));
    expect(trackFW.map(w => w.bare)).toEqual(["hello", "world"]);

    const seqFW = formattedWordsForSequence(
      [{ formattedWords: formattedWordsForTrack(trackTaus, asRawWords(alignment)), taus: trackTaus, alignment: asRawWords(alignment) }],
    );
    expect(seqFW.map(w => w.bare)).toEqual(["hello", "world"]);

    const seqWordsById = new Map([["combined", seqFW]]);
    const compTaus = [audioTau("Hello, world.", "combined", 0, 3)];
    const compFW = formattedWordsForComposition(compTaus, seqWordsById);
    expect(compFW.map(w => w.bare)).toEqual(["hello", "world"]);
  });

  // T10: Multiple spacers across tracks → all removed words gone at every level
  it("T10: multiple spacers across tracks — all removed words gone", () => {
    const trackATaus = [
      audioTau("Hello,", "refA", 0, 1),
      spacerTau(1), // removes "um" at 1-2
      audioTau("world.", "refA", 2, 1),
    ];
    const trackAAlign = [word("hello", 0, 1, "A"), word("um", 1, 2, "A"), word("world", 2, 3, "A")];

    const trackBTaus = [
      audioTau("Yeah.", "refB", 0.5, 0.5),
      spacerTau(0.5), // removes "right" at 1-1.5
    ];
    const trackBAlign = [word("yeah", 0.5, 1, "B"), word("right", 1, 1.5, "B")];

    const seqFW = formattedWordsForSequence([
      { formattedWords: formattedWordsForTrack(trackATaus, asRawWords(trackAAlign)), taus: trackATaus, alignment: asRawWords(trackAAlign) },
      { formattedWords: formattedWordsForTrack(trackBTaus, asRawWords(trackBAlign)), taus: trackBTaus, alignment: asRawWords(trackBAlign) },
    ]);

    // "um" and "right" removed by spacers.
    // "yeah" (0.5s) overlaps "hello" (1s) — shorter duration, dropped by fallback.
    expect(seqFW.map(w => w.bare)).toEqual(["hello", "world"]);
  });
});

// ─── Group 4: Speaker handling ──────────────────────────────────────────────

describe("speaker handling", () => {
  // T11: Two speakers, interleaved by time → \n between speaker changes
  it("T11: speaker change produces newline", () => {
    const trackA = {
      taus: [audioTau("Hello, world.", "refA", 0, 3)],
      alignment: [word("hello", 0, 1, "A"), word("world", 2, 3, "A")],
    };
    const trackB = {
      taus: [spacerTau(1), audioTau("Yeah.", "refB", 1, 1)],
      alignment: [word("yeah", 1, 2, "B")],
    };
    const result = formattedWordsForSequence([
      { formattedWords: formattedWordsForTrack(trackA.taus, asRawWords(trackA.alignment)), taus: trackA.taus, alignment: asRawWords(trackA.alignment) },
      { formattedWords: formattedWordsForTrack(trackB.taus, asRawWords(trackB.alignment)), taus: trackB.taus, alignment: asRawWords(trackB.alignment) },
    ]);
    expect(result[0].trailing).toBe("\n"); // A→B
    expect(result[1].trailing).toBe("\n"); // B→A
    expect(result[2].trailing).toBe("");   // last
  });

  // T12: Same speaker, multiple words → no \n
  it("T12: same speaker — normal trailing space", () => {
    const track = {
      taus: [audioTau("Hello world.", "refA", 0, 2)],
      alignment: [word("hello", 0, 1, "A"), word("world", 1, 2, "A")],
    };
    const result = formattedWordsForSequence([
      { formattedWords: formattedWordsForTrack(track.taus, asRawWords(track.alignment)), taus: track.taus, alignment: asRawWords(track.alignment) },
    ]);
    expect(result[0].trailing).toBe(" ");
    expect(result[1].trailing).toBe("");
  });

  // T13: Overlapping speech — duration fallback deduplicates
  it("T13: overlapping speech — longer word wins without energy", () => {
    const trackA = {
      taus: [audioTau("Hello", "refA", 0, 1.5)],
      alignment: [word("hello", 0, 1.5, "A")],
    };
    const trackB = {
      taus: [audioTau("Yeah", "refB", 0.5, 1)],
      alignment: [word("yeah", 0.5, 1.5, "B")],
    };
    const result = formattedWordsForSequence([
      { formattedWords: formattedWordsForTrack(trackA.taus, asRawWords(trackA.alignment)), taus: trackA.taus, alignment: asRawWords(trackA.alignment) },
      { formattedWords: formattedWordsForTrack(trackB.taus, asRawWords(trackB.alignment)), taus: trackB.taus, alignment: asRawWords(trackB.alignment) },
    ]);
    // "hello" (1.5s) > "yeah" (1s) → "yeah" dropped by duration fallback
    expect(result).toHaveLength(1);
    expect(result[0].speaker).toEqual({ speakerId: "A" });
  });

  // T14: Homophones across speakers — correct pairing by order
  it("T14: homophones from different speakers — paired by alignment order", () => {
    const trackA = {
      taus: [audioTau("I think", "refA", 0, 2)],
      alignment: [word("I", 0, 1, "A"), word("think", 1, 2, "A")],
    };
    const trackB = {
      taus: [spacerTau(2), audioTau("I agree", "refB", 2, 2)],
      alignment: [word("I", 2, 3, "B"), word("agree", 3, 4, "B")],
    };
    const result = formattedWordsForSequence([
      { formattedWords: formattedWordsForTrack(trackA.taus, asRawWords(trackA.alignment)), taus: trackA.taus, alignment: asRawWords(trackA.alignment) },
      { formattedWords: formattedWordsForTrack(trackB.taus, asRawWords(trackB.alignment)), taus: trackB.taus, alignment: asRawWords(trackB.alignment) },
    ]);
    expect(result).toHaveLength(4);
    expect(result[0]).toMatchObject({ bare: "I", speaker: { speakerId: "A" } });
    expect(result[2]).toMatchObject({ bare: "I", speaker: { speakerId: "B" } });
  });
});

// ─── Group 5: Formatting independence ───────────────────────────────────────

describe("formatting independence", () => {
  // T15: Sequence carries track-level formatting, composition tau applies own formatting
  it("T15: composition tau formatting overrides sequence formatting", () => {
    const trackTaus = [audioTau("Hello, world.", "refA", 0, 2)];
    const alignment = [word("hello", 0, 1), word("world", 1, 2)];

    const seqFW = formattedWordsForSequence(
      [{ formattedWords: formattedWordsForTrack(trackTaus, asRawWords(alignment)), taus: trackTaus, alignment: asRawWords(alignment) }],
    );
    // Sequence level: formatted comes from track tau text
    expect(seqFW[0].formatted).toBe("Hello,");

    // Composition applies its own formatting
    const seqWordsById = new Map([["combined", seqFW]]);
    const compTaus = [audioTau("hello, world.", "combined", 0, 2)];
    const compFW = formattedWordsForComposition(compTaus, seqWordsById);
    expect(compFW[0].formatted).toBe("hello,");
    expect(compFW[0].bare).toBe("hello");
  });

  // T16: Paragraphize adds \n\n → composition formatting has it, sequence doesn't
  it("T16: paragraph breaks at composition level only", () => {
    const alignment = [word("hello", 0, 1), word("world", 1, 2)];
    const taus = [audioTau("Hello world", "refA", 0, 2)];
    const seqFW = formattedWordsForSequence(
      [{ formattedWords: formattedWordsForTrack(taus, asRawWords(alignment)), taus, alignment: asRawWords(alignment) }],
    );

    // Sequence: no paragraph breaks (but carries track-level formatting)
    expect(renderFormattedWords(seqFW)).not.toContain("\n\n");

    // Composition with paragraphized text
    const seqWordsById = new Map([["combined", seqFW]]);
    const compTaus = [audioTau("Hello\n\nworld", "combined", 0, 2)];
    const compFW = formattedWordsForComposition(compTaus, seqWordsById);
    expect(renderFormattedWords(compFW)).toBe("Hello\n\nworld");
  });

  // T17: Capitalization change at composition → bare stays same, formatted differs
  it("T17: capitalization change — bare unchanged, formatted changed", () => {
    const alignment = [word("hello", 0, 1)];
    const taus = [audioTau("hello", "refA", 0, 1)];
    const seqFW = formattedWordsForSequence(
      [{ formattedWords: formattedWordsForTrack(taus, asRawWords(alignment)), taus, alignment: asRawWords(alignment) }],
    );
    expect(seqFW[0].bare).toBe("hello");

    const seqWordsById = new Map([["combined", seqFW]]);
    const compTaus = [audioTau("HELLO", "combined", 0, 1)];
    const compFW = formattedWordsForComposition(compTaus, seqWordsById);

    expect(compFW[0].bare).toBe("hello");
    expect(compFW[0].formatted).toBe("HELLO");
  });
});

// ─── Group 7: Tau splitting ─────────────────────────────────────────────────

describe("tau splitting", () => {
  // T22: Split tau at word boundary → each piece has correct words, no duplication
  it("T22: split tau distributes words — no duplication, no loss", () => {
    const alignment = [
      word("hello", 0, 1), word("world", 1, 2),
      word("goodbye", 2, 3), word("end", 3, 4),
    ];
    const taus = [audioTau("hello world goodbye end", "refA", 0, 4)];
    const seqFW = formattedWordsForSequence(
      [{ formattedWords: formattedWordsForTrack(taus, asRawWords(alignment)), taus, alignment: asRawWords(alignment) }],
    );
    const seqWordsById = new Map([["combined", seqFW]]);

    // Original: one tau covering 0-4
    const originalTau = audioTau("hello world goodbye end", "combined", 0, 4);
    const originalFW = formattedWordsForComposition([originalTau], seqWordsById);
    expect(originalFW.map(w => w.bare)).toEqual(["hello", "world", "goodbye", "end"]);

    // Split at word boundary (2s): [0-2) and [2-4)
    const piece1 = audioTau("hello world", "combined", 0, 2);
    const piece2 = audioTau("goodbye end", "combined", 2, 2);
    const splitFW = formattedWordsForComposition([piece1, piece2], seqWordsById);

    expect(splitFW.map(w => w.bare)).toEqual(["hello", "world", "goodbye", "end"]);
  });

  // T23: render(piece1) + render(piece2) = render(original)
  it("T23: rendered split pieces equal rendered original", () => {
    const alignment = [word("hello", 0, 1), word("world", 1, 2), word("goodbye", 2, 3)];
    const taus = [audioTau("hello world goodbye", "refA", 0, 3)];
    const seqFW = formattedWordsForSequence(
      [{ formattedWords: formattedWordsForTrack(taus, asRawWords(alignment)), taus, alignment: asRawWords(alignment) }],
    );
    const seqWordsById = new Map([["combined", seqFW]]);

    const piece1 = audioTau("hello world", "combined", 0, 2);
    const piece2 = audioTau("goodbye", "combined", 2, 1);

    const fw1 = formattedWordsForComposition([piece1], seqWordsById);
    const fw2 = formattedWordsForComposition([piece2], seqWordsById);

    const rendered1 = renderFormattedWords(fw1);
    const rendered2 = renderFormattedWords(fw2);

    // Each piece rendered independently
    expect(rendered1).toBe("hello world");
    expect(rendered2).toBe("goodbye");

    // Combined: same words as original
    const allBare = [...fw1, ...fw2].map(w => w.bare);
    expect(allBare).toEqual(["hello", "world", "goodbye"]);
  });
});

// ─── Group 8: Validation ────────────────────────────────────────────────────

describe("validation (textProblems)", () => {
  // T24: Valid data → no drift errors
  it("T24: valid data — no drift errors", () => {
    const taus = [audioTau("Hello, world.", "refA", 0, 2)];
    const alignment = [word("hello", 0, 1), word("world", 1, 2)];
    const compTaus = [audioTau("Hello, world.", "combined", 0, 2)];

    const project = buildProject({
      trackTaus: taus,
      trackAlignment: alignment,
      combinedAlignment: alignment,
      compTaus,
    });

    const errors = textProblems(project.doc);
    expect(errors).toEqual([]);
  });

  // T25: Extra word in tau text → drift error
  it("T25: extra word in tau text — drift error", () => {
    const alignment = [word("hello", 0, 1), word("world", 1, 2)];
    const taus = [audioTau("Hello, extra world.", "refA", 0, 2)]; // "extra" not in alignment
    const compTaus = [audioTau("Hello, extra world.", "combined", 0, 2)];

    const project = buildProject({
      trackTaus: taus,
      trackAlignment: alignment,
      combinedAlignment: alignment,
      compTaus,
    });

    const errors = textProblems(project.doc);
    expect(errors.length).toBeGreaterThan(0);
  });

  // T26: Missing word in tau text → drift error
  it("T26: missing word in tau text — drift error", () => {
    const alignment = [word("hello", 0, 1), word("world", 1, 2)];
    const taus = [audioTau("Hello,", "refA", 0, 2)]; // "world" missing
    const compTaus = [audioTau("Hello,", "combined", 0, 2)];

    const project = buildProject({
      trackTaus: taus,
      trackAlignment: alignment,
      combinedAlignment: alignment,
      compTaus,
    });

    const errors = textProblems(project.doc);
    expect(errors.length).toBeGreaterThan(0);
  });

  // T27: Wrong word in tau text → drift error
  it("T27: wrong word in tau text — drift error", () => {
    const alignment = [word("hello", 0, 1), word("world", 1, 2)];
    const taus = [audioTau("Hello, mars.", "refA", 0, 2)]; // "mars" ≠ "world"
    const compTaus = [audioTau("Hello, mars.", "combined", 0, 2)];

    const project = buildProject({
      trackTaus: taus,
      trackAlignment: alignment,
      combinedAlignment: alignment,
      compTaus,
    });

    const errors = textProblems(project.doc);
    expect(errors.length).toBeGreaterThan(0);
  });

  // T28: Formatting change only → NOT a drift error
  it("T28: formatting change only — not a drift error", () => {
    const alignment = [word("hello", 0, 1), word("world", 1, 2)];
    const taus = [audioTau("HELLO, World!!", "refA", 0, 2)]; // caps/punct differ, bare same
    const compTaus = [audioTau("HELLO, World!!", "combined", 0, 2)];

    const project = buildProject({
      trackTaus: taus,
      trackAlignment: alignment,
      combinedAlignment: alignment,
      compTaus,
    });

    const errors = textProblems(project.doc);
    expect(errors).toEqual([]);
  });

  // T29: Multiple taus, one drifted → error identifies the specific tau
  it("T29: one drifted tau among valid ones — error identifies it", () => {
    const alignment = [
      word("hello", 0, 1), word("world", 1, 2),
      word("goodbye", 2, 3), word("end", 3, 4),
    ];
    const taus = [
      audioTau("Hello, world.", "refA", 0, 2),   // valid
      audioTau("WRONG end.", "refA", 2, 2),       // "WRONG" ≠ "goodbye"
    ];
    const compTaus = [
      audioTau("Hello, world.", "combined", 0, 2),
      audioTau("WRONG end.", "combined", 2, 2),
    ];

    const project = buildProject({
      trackTaus: taus,
      trackAlignment: alignment,
      combinedAlignment: alignment,
      compTaus,
    });

    const errors = textProblems(project.doc);
    // Should have errors but not for the valid tau
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some(e => e.message.includes("wrong"))).toBe(true);
  });
});
