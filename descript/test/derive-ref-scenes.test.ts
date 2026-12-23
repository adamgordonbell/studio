/**
 * derive-ref-scenes.test.ts — the per-lane scene substrate (deriveView refScenes).
 *
 * Handoff C replaced the lane-audio fingerprint (laneSigs, rev-keyed page
 * invalidation) with raw immutable pages + a client-side seq→raw mapping. refScenes
 * is that mapping's substrate AND the view-sig ingredient that makes a lane edit
 * visible when comp geometry is untouched: a track-level redact MUST change it
 * (the play schedule grows a hole), and a comp-level cut MUST NOT (the schedule
 * change lives entirely in the comp walk; the lane mapping is untouched).
 *
 * Scaffold mirrors reality-schedule.test.ts's in-memory doc (never the live fixture).
 */

import { asTrack } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import { deriveView } from "../client/derive.js";
import { applyFstEdit } from "../lib/fst/edits.js";
import { resolveProject, makeTau, makeTrack } from "../lib/doc-helpers.js";
import type {
  DescriptDocument,
  AlignmentWord,
  Composition,
  SequenceScene,
  Transcript,
  MediaRef,
  ResolvedProject,
} from "../lib/types.js";
import { asTrackRefId, trackById } from "../lib/id-types";

function word(w: string, start: number, end: number): AlignmentWord {
  return { word: w, startTime: start, endTime: end };
}

function makeComp(name: string, taus: { id?: string; text: string; mediaRefId: string; offset: number; duration: number }[]): Composition {
  const builtTaus = taus.map((t) =>
    Object.assign(makeTau({ text: t.text, mediaRefId: t.mediaRefId, offset: asTrack(t.offset), duration: t.duration }), t.id ? { id: t.id } : {}),
  );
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
      superTau: { id: crypto.randomUUID(), type: "superTau", taus: builtTaus, effects: [], gain: 1, pan: 0 },
      noAudioTrack: makeTrack("noAudioTrack"),
      cards: makeTrack("cardTrack"),
      pins: makeTrack("pinsTrack"),
      cues: makeTrack("cueTrack"),
    },
  };
}

function makeScene(sceneId: string, mediaRefId: string, taus: { text: string; offset: number; duration: number }[]): SequenceScene {
  return {
    id: sceneId,
    name: "Track",
    type: "sequence",
    timeline: {
      id: crypto.randomUUID(),
      superTau: {
        id: crypto.randomUUID(),
        taus: taus.map((t) => makeTau({ text: t.text, mediaRefId, offset: asTrack(t.offset), duration: t.duration })),
      },
    },
  };
}

function makeTranscript(mediaRefId: string, text: string): Transcript {
  return {
    id: crypto.randomUUID(),
    name: "Transcript",
    type: "transcript",
    transcriptVoiceoverRefId: mediaRefId,
    timeline: {
      id: crypto.randomUUID(),
      superTau: { id: crypto.randomUUID(), taus: [makeTau({ text, mediaRefId, offset: asTrack(0), duration: 100 })] },
    },
  };
}

function makeMediaRef(id: string, alignment: AlignmentWord[], opts?: { trackSceneIds?: string[] }): MediaRef {
  return {
    id,
    audio: { duration: 100, ...(opts?.trackSceneIds ? { trackSceneIds: opts.trackSceneIds } : {}) },
    voiceover: { metadata: { alignment } },
  };
}

function buildProject(compositions: Composition[]): ResolvedProject {
  const alignment = Array.from({ length: 20 }, (_, i) => word(`w${i}`, i * 0.5, i * 0.5 + 0.5));
  // Scene/transcript text must PAIR with the 20 alignment words (the old laneSigs
  // scaffold's "all\n" couldn't, which silently emptied the post-redact rebuild —
  // and its string-inequality assertions passed vacuously on undefined). The
  // redact case below asserts the sequence actually SURVIVES the re-resolve.
  const words20 = Array.from({ length: 20 }, (_, i) => `w${i}`).join(" ") + "\n";
  const doc: DescriptDocument = {
    documentVersion: 1,
    projectId: "test-project",
    mediaLibrary: { mediaRefs: [makeMediaRef("track-1", alignment), makeMediaRef("combined-1", alignment, { trackSceneIds: ["scene-1"] })] },
    compositions,
    sequenceScenes: [makeScene("scene-1", "track-1", [{ text: words20, offset: 0, duration: 10 }])],
    transcripts: [makeTranscript("track-1", words20), makeTranscript("combined-1", words20)],
    voices: [],
  };
  return resolveProject(doc);
}

const freshProject = () =>
  buildProject([makeComp("c", [{ id: "tau-1", text: "hello\n", mediaRefId: "combined-1", offset: 0, duration: 10 }])]);

describe("deriveView words", () => {
  it("each names the recording its time is on", () => {
    const p = buildProject([makeComp("c", [
      { text: "w0 w1\n", mediaRefId: "combined-1", offset: 0, duration: 1 },
      { text: "w0 w1\n", mediaRefId: "track-1", offset: 0, duration: 1 },
    ])]);
    expect(deriveView(p, p.compositions[0], { threshold: 5 }).words.map((w) => [w.w, w.t, w.ref])).toEqual([
      ["w0", 0, "combined-1"], ["w1", 0.5, "combined-1"], ["w0", 0, "track-1"], ["w1", 0.5, "track-1"],
    ]);
  });
});

describe("deriveView refScenes — per-lane scene substrate", () => {
  it("stable and deterministic across re-derivation of the same doc", () => {
    const p = freshProject();
    const a = deriveView(p, p.compositions[0], { threshold: 5 });
    const b = deriveView(p, p.compositions[0], { threshold: 5 });
    expect(a.refScenes["combined-1"]).toBeTruthy();
    expect(a.refScenes["combined-1"]).toHaveLength(1);
    expect(b.refScenes).toEqual(a.refScenes);
  });

  it("a track-level redact CHANGES the lane scene (the mapping grows a hole)", () => {
    const p = freshProject();
    const before = deriveView(p, p.compositions[0], { threshold: 5 }).refScenes["combined-1"];
    const after = applyFstEdit(p, { op: "redact", clock: "track", track: trackById(asTrackRefId("track-1")), s0: asTrack(2), s1: asTrack(3) });
    const scenes = deriveView(after, after.compositions[0], { threshold: 5 }).refScenes["combined-1"];
    expect(scenes, "sequence survives the post-redact re-resolve").toBeTruthy();
    expect(scenes).not.toEqual(before);
    // the hole is structural: the lane splits into segs with a seq gap over [2,3)
    const lane = scenes[0]!;
    expect(lane.length).toBeGreaterThan(before[0]!.length);
    const covers = (t: number): boolean => lane.some((s) => t >= s.outStart && t < s.outStart + (s.srcEnd - s.srcStart) / s.speed);
    expect(covers(2.5)).toBe(false);
    expect(covers(1.5)).toBe(true);
    expect(covers(3.5)).toBe(true);
  });

  it("a comp-level cut leaves the lane scenes UNCHANGED (raw pages + mapping both hold)", () => {
    const p = freshProject();
    const before = deriveView(p, p.compositions[0], { threshold: 5 }).refScenes["combined-1"];
    const after = applyFstEdit(p, { op: "cut", comp: "c", s0: asTrack(4), s1: asTrack(6) });
    const scenes = deriveView(after, after.compositions[0], { threshold: 5 }).refScenes["combined-1"];
    expect(scenes).toEqual(before);
  });
});
