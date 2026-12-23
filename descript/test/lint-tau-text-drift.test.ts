/**
 * lint-tau-text-drift.test.ts — verify the tau-text-drift lint rule mirrors Descript's
 * lJ pairing rule (50% occupancy slice, asymmetric < vs <= at boundaries).
 *
 * Catches the kind of drift our save gate matches — comp drift in particular,
 * which validateDocumentDeep currently skips. With this rule we don't need a
 * Descript UI round-trip to confirm whether an edit produced lJ-clean output.
 */

import { asTrack } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { tauTextDriftRule } from "../lib/lint/rules/tau-text-drift";
import type { DescriptDocument } from "../lib/types";

function buildDoc(opts: {
  alignment: { word: string; startTime: number; endTime: number }[];
  tauText: string;
  tauOffset: number;
  tauDuration: number;
  layer?: "composition" | "sequenceScene" | "transcript";
}): DescriptDocument {
  const refId = "ref-1";
  const sceneId = "scene-1";
  const tauId = "tau-1";
  const layer = opts.layer ?? "composition";
  const scene = {
    id: sceneId,
    name: "test-scene",
    timeline: {
      superTau: {
        taus: [{
          id: tauId,
          text: { string: opts.tauText, attributes: [] },
          audioSegment: {
            mediaRefId: refId,
            offset: opts.tauOffset,
            duration: opts.tauDuration,
            gain: 1,
            speed: 1,
          },
        }],
      },
    },
  };
  const doc: DescriptDocument = {
    documentVersion: 1,
    projectId: "test",
    mediaLibrary: {
      mediaRefs: [{
        id: refId,
        voiceover: { metadata: { alignment: opts.alignment } },
      } as never],
    },
    compositions: layer === "composition" ? ([scene] as never) : [],
    sequenceScenes: layer === "sequenceScene" ? ([scene] as never) : [],
    transcripts: layer === "transcript" ? ([scene] as never) : [],
  };
  return doc;
}

describe("tau-text-drift rule", () => {
  it("reports zero issues when text matches alignment slice", () => {
    const doc = buildDoc({
      alignment: [
        { word: "hello", startTime: 0, endTime: 0.5 },
        { word: "world", startTime: 0.5, endTime: 1.0 },
      ],
      tauText: "hello world",
      tauOffset: 0,
      tauDuration: 1.0,
    });
    expect(runRule(tauTextDriftRule, doc)).toEqual([]);
  });

  it("flags drift when tau text has extra word", () => {
    const doc = buildDoc({
      alignment: [
        { word: "hello", startTime: 0, endTime: 0.5 },
        { word: "world", startTime: 0.5, endTime: 1.0 },
      ],
      tauText: "hello cruel world",
      tauOffset: 0,
      tauDuration: 1.0,
    });
    const issues = runRule(tauTextDriftRule, doc);
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toMatch(/text\[3\].*vs align\[2\]/);
  });

  it("flags drift when tau text drops a word from the slice", () => {
    const doc = buildDoc({
      alignment: [
        { word: "hello", startTime: 0, endTime: 0.5 },
        { word: "world", startTime: 0.5, endTime: 1.0 },
      ],
      tauText: "hello",
      tauOffset: 0,
      tauDuration: 1.0,
    });
    const issues = runRule(tauTextDriftRule, doc);
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toMatch(/text\[1\].*vs align\[2\]/);
  });

  it("keeps boundary words at exactly 50% occupancy (matches d3)", () => {
    // Word at [0.0, 1.0] sliced into [0.5, 1.5]: 50% inside (endTime - offset = 0.5,
    // r0 = 1.0 * 0.5 = 0.5; condition is < r0, so 0.5 < 0.5 is false → KEEP).
    const doc = buildDoc({
      alignment: [
        { word: "hello", startTime: 0.0, endTime: 1.0 },
        { word: "world", startTime: 1.0, endTime: 1.5 },
      ],
      tauText: "hello world",
      tauOffset: 0.5,
      tauDuration: 1.0,
    });
    expect(runRule(tauTextDriftRule, doc)).toEqual([]);
  });

  it("drops boundary words below 50% occupancy", () => {
    // Word at [0.0, 1.0] sliced into [0.75, 1.5]: 25% inside — dropped.
    const doc = buildDoc({
      alignment: [
        { word: "hello", startTime: 0.0, endTime: 1.0 },
        { word: "world", startTime: 1.0, endTime: 1.5 },
      ],
      tauText: "world",
      tauOffset: 0.75,
      tauDuration: 0.75,
    });
    expect(runRule(tauTextDriftRule, doc)).toEqual([]);
  });

  it("flags the empty-text-but-word-in-slice continuer pattern", () => {
    // Mirrors the actual ep121 bug: tau covers a range where alignment has
    // a single word straddling start (76% inside), tau text empty.
    const doc = buildDoc({
      alignment: [
        { word: "Right", startTime: 3085.25, endTime: 3086.44 },
      ],
      tauText: "",
      tauOffset: 3085.53,
      tauDuration: 27.05,
    });
    const issues = runRule(tauTextDriftRule, doc);
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toMatch(/text\[0\].*vs align\[1\].*Right/i);
  });

  it("checks a struck clip like any other, as the app does", () => {
    const doc = buildDoc({
      alignment: [{ word: "hello", startTime: 0, endTime: 1 }],
      tauText: "",
      tauOffset: 0,
      tauDuration: 1,
    });
    // Mark the tau as blocked
    doc.compositions[0].timeline.superTau.taus[0].isBlocked = true;
    expect(runRule(tauTextDriftRule, doc)).toHaveLength(1);
  });

  it("checks all three layers (transcript / sequenceScene / composition)", () => {
    for (const layer of ["transcript", "sequenceScene", "composition"] as const) {
      const doc = buildDoc({
        alignment: [{ word: "hello", startTime: 0, endTime: 1 }],
        tauText: "world",
        tauOffset: 0,
        tauDuration: 1,
        layer,
      });
      const issues = runRule(tauTextDriftRule, doc);
      expect(issues).toHaveLength(1);
      expect(issues[0].message).toContain(layer);
    }
  });
});

// ─── fix: blank track clip over spoken words ─────────────────────────────────

import crypto from "node:crypto";
import { resolveProject, makeTau } from "../lib/doc-helpers";
import { applyEdits } from "../lib/store/apply-edits";
import { collectFixEdits, runLint } from "../lib/lint/index";
import type { AlignmentWord, MediaRef, SequenceScene, Transcript } from "../lib/types";
import { runRule } from "../lib/lint/inputs";

const w = (word: string, s: number, e: number): AlignmentWord => ({ word, startTime: s, endTime: e });

function fixtureProject(opts: { transcriptText: string; secondTauText?: string }) {
  const align = [w("hello", 0, 1), w("world", 1, 2), w("foo", 2, 3), w("bar", 3, 4)];
  const trackRef: MediaRef = { id: "track-1", audio: { duration: 100 }, voiceover: { metadata: { alignment: align } } };
  const combinedRef: MediaRef = { id: "combined-1", audio: { duration: 100, trackSceneIds: ["scene-1"] }, voiceover: { metadata: { alignment: [...align] } } };
  const scene: SequenceScene = {
    id: "scene-1", name: "adam", type: "sequence",
    timeline: { id: crypto.randomUUID(), superTau: { id: crypto.randomUUID(), taus: [
      Object.assign(makeTau({ text: "Hello, world.\n", mediaRefId: "track-1", offset: asTrack(0), duration: 2 }), { id: "tau-a" }),
      Object.assign(makeTau({ text: opts.secondTauText ?? "\n", mediaRefId: "track-1", offset: asTrack(2), duration: 2 }), { id: "tau-b" }),
    ] } },
  };
  const transcript = (refId: string, text: string): Transcript => ({
    id: crypto.randomUUID(), name: "Transcript", type: "transcript", transcriptVoiceoverRefId: refId,
    timeline: { id: crypto.randomUUID(), superTau: { id: crypto.randomUUID(), taus: [makeTau({ text, mediaRefId: refId, offset: asTrack(0), duration: 100 })] } },
  });
  return resolveProject({
    documentVersion: 1, projectId: "test",
    mediaLibrary: { mediaRefs: [trackRef, combinedRef] },
    compositions: [], sequenceScenes: [scene],
    transcripts: [transcript("track-1", opts.transcriptText), transcript("combined-1", "Hello, world. Foo bar.\n")],
    voices: [],
  } as never);
}

describe("tau-text-drift fix — blank track clip over spoken words", () => {
  it("only the blank track clip is fixable; a drifted non-blank clip is not", () => {
    const project = fixtureProject({ transcriptText: "Hello, world. Foo bar.\n" });
    const issues = runRule(tauTextDriftRule, project.doc);
    const blank = issues.find((i) => (i.data as { tauId: string }).tauId === "tau-b");
    expect(blank?.fixable).toBe(true);
    expect(blank?.message).toContain("blank clip over words");
    const drifted = fixtureProject({ transcriptText: "Hello, world. Foo bar.\n", secondTauText: "foo baz\n" });
    expect(runRule(tauTextDriftRule, drifted.doc).every((i) => !i.fixable)).toBe(true);
  });

  it("writes the Transcript's formatted words back and the drift clears", () => {
    const project = fixtureProject({ transcriptText: "Hello, world. Foo bar.\n" });
    const edits = collectFixEdits(runLint(project.doc, [tauTextDriftRule]), project, [tauTextDriftRule]);
    expect(edits.map((e) => e.type)).toEqual(["replaceTau", "rebuildSequenceAlignment"]);
    const fixed = applyEdits(project, edits);
    const taus = fixed.tracks[0].scene.timeline.superTau.taus;
    expect(taus.map((t) => t.id)).toEqual(["tau-a", "tau-b"]); // id kept: alignmentSource references it
    expect(taus[1].text.string).toBe("Foo bar.\n");
    expect(runRule(tauTextDriftRule, fixed.doc)).toEqual([]);
  });

  it("falls back to the raw alignment spelling when the Transcript drifted too", () => {
    const project = fixtureProject({ transcriptText: "Hello there world foo bar\n" });
    const edits = collectFixEdits(runLint(project.doc, [tauTextDriftRule]), project, [tauTextDriftRule]);
    const fixed = applyEdits(project, edits);
    expect(fixed.tracks[0].scene.timeline.superTau.taus[1].text.string).toBe("foo bar\n");
    expect(runRule(tauTextDriftRule, fixed.doc).filter((i) => (i.data as { layer: string }).layer === "sequenceScene")).toEqual([]);
  });
});

// ─── fix: track clip only MISSING words (the pre-71de05b restore shape) ──────

describe("tau-text-drift fix — track clip missing words", () => {
  it("inserts the absent words and keeps every existing token as written", () => {
    const project = fixtureProject({ transcriptText: "Hello, world. Foo bar.\n", secondTauText: "Bar!\n" });
    const issues = runRule(tauTextDriftRule, project.doc);
    const missing = issues.find((i) => (i.data as { tauId: string }).tauId === "tau-b");
    expect(missing?.fixable).toBe(true);
    expect(missing?.message).toContain("1 word(s) missing");
    const fixed = applyEdits(project, collectFixEdits(runLint(project.doc, [tauTextDriftRule]), project, [tauTextDriftRule]));
    expect(fixed.tracks[0].scene.timeline.superTau.taus[1].text.string).toBe("foo Bar!\n");
    expect(runRule(tauTextDriftRule, fixed.doc).filter((i) => (i.data as { layer: string }).layer === "sequenceScene")).toEqual([]);
  });

  it("is not fixable when the text has a word the alignment lacks", () => {
    const project = fixtureProject({ transcriptText: "Hello, world. Foo bar.\n", secondTauText: "bar baz\n" });
    expect(runRule(tauTextDriftRule, project.doc).every((i) => !i.fixable)).toBe(true);
  });
});

// ─── fix: a standalone Transcript missing words (ep122 "122 final", 2026-12-03) ───────────

describe("tau-text-drift fix — standalone Transcript missing words", () => {
  it("inserts the absent word in the Transcript, text only, and the drift clears", () => {
    // the track's own Transcript lost "Foo"; the track clips are fine
    const project = fixtureProject({ transcriptText: "Hello, world. bar.\n", secondTauText: "Foo bar.\n" });
    const issue = runRule(tauTextDriftRule, project.doc).find((i) => (i.data as { layer: string }).layer === "transcript");
    expect(issue?.fixable).toBe(true);
    const edits = collectFixEdits(runLint(project.doc, [tauTextDriftRule]), project, [tauTextDriftRule]);
    expect(edits.map((e) => e.type)).toEqual(["setTranscriptTauText"]);
    const fixed = applyEdits(project, edits);
    const tr = (fixed.doc.transcripts ?? []).find((t) => t.transcriptVoiceoverRefId === "track-1")!;
    expect(tr.timeline.superTau.taus[0].text.string).toBe("Hello, world. foo bar.\n"); // raw alignment spelling, as for track clips
    expect(runRule(tauTextDriftRule, fixed.doc)).toEqual([]);
  });
});
