/**
 * tau-id-collision.test.ts — the ep122 "122 final" corruption class (2026-07-17).
 *
 * replaceTau's piece-id minting is deterministic (client's optimistic apply and
 * the server's authoritative apply must mint identical ids so the docs hash-equal).
 * The original scheme seeded ONLY off (original id, piece index) — but piece 0
 * keeps the original id, so splitting the same clip region TWICE re-minted the
 * first split's piece ids while those pieces still existed → duplicate ids.
 * Thirteen edits later a silence-range targeting a duplicated id landed on the
 * wrong copy and inserted 232s of material into one lane (caught by track-sync).
 *
 * Pinned here:
 *   1. re-splitting the kept piece mints ids UNIQUE against the whole doc,
 *   2. the re-salted minting is still deterministic across independent applies,
 *   3. replaceTau REFUSES to edit an id that matches more than one tau,
 *   4. the doc-duplicate-id lint flags a doc that already carries duplicates.
 */

import { asTrack } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import { rebuildsForTracks } from "../lib/track-sequences";
import { applyEdits } from "../lib/store/apply-edits.js";
import { resolveProject, makeTau } from "../lib/doc-helpers.js";
import { docDuplicateIdRule } from "../lib/lint/rules/doc-duplicate-id.js";
import type { DescriptDocument, AlignmentWord, SequenceScene, Transcript, MediaRef, ResolvedProject, Tau } from "../lib/types.js";
import { runRule } from "../lib/lint/inputs.js";

function word(w: string, start: number, end: number): AlignmentWord {
  return { word: w, startTime: start, endTime: end };
}

function makeScene(sceneId: string, mediaRefId: string, taus: { id?: string; text: string; offset: number; duration: number }[]): SequenceScene {
  const builtTaus = taus.map((t) =>
    Object.assign(makeTau({ text: t.text, mediaRefId, offset: asTrack(t.offset), duration: t.duration }), t.id ? { id: t.id } : {}),
  );
  return {
    id: sceneId,
    name: "Track",
    type: "sequence",
    timeline: { id: crypto.randomUUID(), superTau: { id: crypto.randomUUID(), taus: builtTaus } },
  };
}

function makeTranscript(mediaRefId: string, text: string): Transcript {
  return {
    id: crypto.randomUUID(),
    name: "Transcript",
    type: "transcript",
    transcriptVoiceoverRefId: mediaRefId,
    timeline: { id: crypto.randomUUID(), superTau: { id: crypto.randomUUID(), taus: [makeTau({ text, mediaRefId, offset: asTrack(0), duration: 100 })] } },
  };
}

function makeMediaRef(id: string, alignment: AlignmentWord[], opts?: { trackSceneIds?: string[] }): MediaRef {
  return {
    id,
    audio: { duration: 100, ...(opts?.trackSceneIds ? { trackSceneIds: opts.trackSceneIds } : {}) },
    voiceover: { metadata: { alignment } },
  };
}

/** One track ("scene-1" on track-1) + combined ref — the lane the incident hit. */
function buildProject(trackTaus: { id?: string; text: string; offset: number; duration: number }[]): ResolvedProject {
  const alignment = [word("aa", 0.5, 1), word("bb", 3, 3.5), word("cc", 6, 6.5), word("dd", 9, 9.5)];
  const doc: DescriptDocument = {
    documentVersion: 1,
    projectId: "test-project",
    mediaLibrary: {
      mediaRefs: [makeMediaRef("track-1", alignment), makeMediaRef("combined-1", alignment, { trackSceneIds: ["scene-1"] })],
    },
    compositions: [],
    sequenceScenes: [makeScene("scene-1", "track-1", trackTaus)],
    transcripts: [makeTranscript("track-1", "transcript\n"), makeTranscript("combined-1", "combined\n")],
    voices: [],
  };
  return resolveProject(doc);
}

const sceneIds = (p: ResolvedProject): string[] => p.doc.sequenceScenes![0].timeline.superTau.taus.map((t: Tau) => t.id);

/** The incident shape: redact [4,5] out of a 0–10 clip, then redact [1,2] out of
 *  the kept FIRST piece (which retained the original id). */
function doubleSplit(project: ResolvedProject): ResolvedProject {
  const first = applyEdits(project, [
    {
      type: "replaceTau",
      tauId: "tau-orig",
      newTaus: [
        { mediaRefId: "track-1", offset: asTrack(0), duration: 4 },
        { offset: asTrack(0), duration: 1, gain: 0 }, // spacer over [4,5]
        { mediaRefId: "track-1", offset: asTrack(5), duration: 5 },
      ],
    },
    ...rebuildsForTracks(project, new Set(["track-1"])),
  ]);
  return applyEdits(first, [
    {
      type: "replaceTau",
      tauId: "tau-orig", // piece 0 kept the original id — the second split of the same region
      newTaus: [
        { mediaRefId: "track-1", offset: asTrack(0), duration: 1 },
        { offset: asTrack(0), duration: 1, gain: 0 }, // spacer over [1,2]
        { mediaRefId: "track-1", offset: asTrack(2), duration: 2 },
      ],
    },
    ...rebuildsForTracks(project, new Set(["track-1"])),
  ]);
}

describe("replaceTau piece-id minting (ep122 collision class)", () => {
  it("re-splitting the kept piece mints ids unique across the doc", () => {
    const result = doubleSplit(buildProject([{ id: "tau-orig", text: "all\n", offset: 0, duration: 10 }]));
    const ids = sceneIds(result);
    expect(ids).toHaveLength(5); // audio spacer audio spacer audio
    expect(new Set(ids).size).toBe(ids.length); // NO duplicates — the pre-fix scheme collided here
  });

  it("re-salted minting is still deterministic across independent applies", () => {
    const a = sceneIds(doubleSplit(buildProject([{ id: "tau-orig", text: "all\n", offset: 0, duration: 10 }])));
    const b = sceneIds(doubleSplit(buildProject([{ id: "tau-orig", text: "all\n", offset: 0, duration: 10 }])));
    expect(a).toEqual(b); // client optimistic apply === server authoritative apply (hash tripwire)
  });

  it("replaceTau refuses an id that matches more than one tau", () => {
    // A legacy-corrupt doc (duplicates already present, as ep122 had after #298).
    const project = buildProject([
      { id: "tau-dup", text: "first\n", offset: 0, duration: 2 },
      { id: "tau-dup", text: "second\n", offset: 5, duration: 2 },
    ]);
    expect(() =>
      applyEdits(project, [
        { type: "replaceTau", tauId: "tau-dup", newTaus: [{ mediaRefId: "track-1", offset: asTrack(0), duration: 2 }] },
      ]),
    ).toThrow(/matches 2 taus/);
  });
});

describe("doc-duplicate-id, clips", () => {
  it("flags duplicated ids and names both locations", () => {
    const project = buildProject([
      { id: "tau-dup", text: "first\n", offset: 0, duration: 2 },
      { id: "tau-dup", text: "second\n", offset: 5, duration: 2 },
    ]);
    const issues = runRule(docDuplicateIdRule, project.doc);
    expect(issues).toHaveLength(1);
    expect(issues[0].severity).toBe("error");
    expect(issues[0].message).toContain("tau-dup");
    expect(issues[0].data).toEqual({ category: "tau", id: "tau-dup", occurrences: 2 });
  });

  it("sees a pinned layer and a restorable scene, whose clips share the namespace", () => {
    const { doc } = buildProject([{ id: "tau-dup", text: "first\n", offset: 0, duration: 2 }]);
    const copy = { ...structuredClone(doc.sequenceScenes![0]), name: "Copy" };
    doc.pinScenes = [{ ...copy, id: "layer", type: "pin" } as never];
    doc.restorableScenes = [{ ...copy, id: "replaced", type: "restorable" } as never];
    expect(runRule(docDuplicateIdRule, doc).filter((i) => i.data.category === "tau").map((i) => [i.data.occurrences, i.message]), "one finding an id, however many have it")
      .toEqual([[3, expect.stringMatching(/pinned layer "Copy" layer\[0\].*restorable scene replaced\[0\]/)]]);
  });

  it("is silent on a clean doc (including post-fix double splits)", () => {
    const result = doubleSplit(buildProject([{ id: "tau-orig", text: "all\n", offset: 0, duration: 10 }]));
    expect(runRule(docDuplicateIdRule, result.doc)).toEqual([]);
  });
});
