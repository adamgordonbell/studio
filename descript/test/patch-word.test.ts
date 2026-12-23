/**
 * patch-word.test.ts — `descript patch-word`: mute one word of a composition clip and lay a donor
 * take on its own audio layer.
 *
 * What has to hold: the word under --at (or the --word named there) resolves to exactly one
 * alignment word of one kept clip; the split keeps the composition's length and the muted piece
 * is a gain-0 piece (audioSegment and text intact, NOT isBlocked — that is the app's Ignore, which
 * cuts the time); the layer is
 * the app-made pin structure (PinScene in doc.pinScenes, `sceneComponent` on the comp's pins
 * track, `channels:"audio"`, text = the donor's words); ids are deterministic so a re-run is
 * refused; and the save gate — `lintForSave` against the pre-edit doc, as the CLI runs it — is
 * clean, including component order on a pins track that already has pins.
 */

import { asTrack, asComp, asRef } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import { makeTau, makeTrack, resolveProject } from "../lib/doc-helpers.js";
import { lintForSave } from "../lib/lint/index.js";
import { tauTextDriftRule } from "../lib/lint/rules/tau-text-drift.js";
import { refLookup } from "../lib/app-clips.js";
import { clipIndex, findOrderViolations } from "../lib/component-order.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { audioTaus, findComp } from "../lib/comp-edits.js";
import { planPatchWord, applyPatchWordPlan, describePatchWord, DEFAULT_FADE, type PatchWordSpec } from "../lib/patch-word-edits.js";
import type { AlignmentWord, Composition, DescriptDocument, MediaRef, PinComponent, ResolvedProject, SequenceScene, Transcript } from "../lib/types.js";
import { runRule } from "../lib/lint/inputs.js";

// ─── Fixture (the comp-edits.test.ts shape: one track, one combined sequence, one comp) ─────────

const word = (w: string, start: number, end: number): AlignmentWord => ({ word: w, startTime: start, endTime: end });

function makeComp(name: string, taus: { id: string; text: string; offset: number; duration: number }[]): Composition {
  return {
    id: "comp-cut",
    name,
    gain: 1,
    pan: 0,
    isMuted: false,
    isSoloed: false,
    effects: [],
    suppressRoomtone: false,
    type: "composition",
    isVideo: true,
    videoMetadata: { width: 1920, height: 1080, framerateNumerator: 30000, framerateDenominator: 1001 },
    timeline: {
      id: crypto.randomUUID(),
      superTau: {
        id: crypto.randomUUID(),
        type: "superTau",
        taus: taus.map((t) => Object.assign(makeTau({ text: t.text, mediaRefId: "combined-1", offset: asTrack(t.offset), duration: t.duration }), { id: t.id })),
        effects: [],
        gain: 1,
        pan: 0,
      },
      noAudioTrack: makeTrack("noAudioTrack"),
      cards: makeTrack("cardTrack"),
      pins: makeTrack("pinsTrack"),
      cues: makeTrack("cueTrack"),
    },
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

const mediaRef = (id: string, alignment: AlignmentWord[], trackSceneIds?: string[]): MediaRef => ({
  id,
  displayName: id === "track-1" ? "camera.mp4" : "camera",
  audio: { duration: 8, ...(trackSceneIds ? { trackSceneIds } : {}) },
  video: { width: 1920, height: 1080 },
  voiceover: { metadata: { alignment: alignment.map((w) => ({ ...w })) } }, // per-fixture copies
});

/** Eight one-second words aa…hh; the comp keeps [0,2) [2,4) and [6,8). */
const WORDS = ["aa", "bb", "cc", "dd", "ee", "ff", "gg", "hh"];
const alignOf = (ws: string[]) => ws.map((w, i) => word(w, i, i + 1));
const ALIGN = alignOf(WORDS);
const TEXT = WORDS.join(" ") + "\n";

function buildProject(comp: Composition = defaultComp(), align: AlignmentWord[] = ALIGN, text: string = TEXT): ResolvedProject {
  const scene: SequenceScene = {
    id: "scene-1",
    name: "Track",
    type: "sequence",
    videoMetadata: { width: 1920, height: 1080, framerateNumerator: 30000, framerateDenominator: 1001 }, // a camera track, as in the real project
    timeline: { id: crypto.randomUUID(), superTau: { id: crypto.randomUUID(), taus: [makeTau({ text, mediaRefId: "track-1", offset: asTrack(0), duration: 8 })] } },
  };
  const doc: DescriptDocument = {
    documentVersion: 1,
    projectId: "test-project",
    mediaLibrary: { mediaRefs: [mediaRef("track-1", align), mediaRef("combined-1", align, ["scene-1"])] },
    compositions: [comp],
    sequenceScenes: [scene],
    transcripts: [makeTranscript("track-1", text), makeTranscript("combined-1", text)],
    voices: [],
  };
  return resolveProject(doc);
}

const defaultComp = () =>
  makeComp("Cut", [
    { id: "tau-1", text: "aa bb\n", offset: 0, duration: 2 },
    { id: "tau-2", text: "cc dd\n", offset: 2, duration: 2 },
    { id: "tau-3", text: "gg hh\n", offset: 6, duration: 2 },
  ]);

const tokens = (s: string) => s.split(/\s+/).filter(Boolean);
const compTaus = (p: ResolvedProject) => audioTaus(findComp(p, "Cut"));
const pinsOf = (p: ResolvedProject) => (findComp(p, "Cut").composition.timeline.pins?.components ?? []) as PinComponent[];
const spec = (over: Partial<PatchWordSpec> = {}): PatchWordSpec => ({ comp: "Cut", at: asComp(3.5), donor: [asTrack(6), asTrack(7)], ...over });
const run = (project: ResolvedProject, s: PatchWordSpec, share = false) => applyPatchWordPlan(project, planPatchWord(project, s), { share });

// ─── Locating the word ──────────────────────────────────────────────────────────

describe("planPatchWord — the word under --at", () => {
  it("maps composition time through the kept clips to the source word", () => {
    // comp 3.5 → tau-2 [2,4) starts at comp 2 → source 3.5 → "dd" [3,4)
    const plan = planPatchWord(buildProject(), spec({ at: asComp(3.5) }));
    expect(plan.target.index).toBe(1);
    expect(plan.target.word.bare).toBe("dd");
    expect([plan.target.s0, plan.target.s1]).toEqual([3, 4]);
    expect(plan.target.compAt).toBe(3);
    // comp 4.5 → tau-3 [6,8) starts at comp 4 → source 6.5 → "gg"
    expect(planPatchWord(buildProject(), spec({ at: asComp(4.5), donor: [asTrack(2), asTrack(3)] })).target.word.bare).toBe("gg");
  });

  it("splits the clip around the word; a word at the clip's edge leaves no sliver", () => {
    const mid = planPatchWord(buildProject(), spec({ at: asComp(3.5) })); // "dd" ends the clip
    expect(mid.pieces.map((p) => [p.offset, p.duration, p.gain === 0])).toEqual([[2, 1, false], [3, 1, true]]);
    expect(mid.mutedIndex).toBe(1);
    const start = planPatchWord(buildProject(), spec({ at: asComp(2.5) })); // "cc" starts the clip
    expect(start.pieces.map((p) => [p.offset, p.duration, p.gain === 0])).toEqual([[2, 1, true], [3, 1, false]]);
    expect(start.mutedIndex).toBe(0);
    // a word inside a longer clip gets three pieces
    const comp = makeComp("Cut", [{ id: "tau-1", text: "aa bb cc dd\n", offset: 0, duration: 4 }]);
    const inner = planPatchWord(buildProject(comp), spec({ at: asComp(1.5), donor: [asTrack(5), asTrack(6)] }));
    expect(inner.pieces.map((p) => [p.offset, p.duration, p.gain === 0])).toEqual([[0, 1, false], [1, 1, true], [2, 2, false]]);
    expect(inner.mutedIndex).toBe(1);
  });

  it("--mute takes a span picked by ear; refuses one that misses the word or leaves the clip", () => {
    const comp = makeComp("Cut", [{ id: "tau-1", text: "aa bb cc dd\n", offset: 0, duration: 4 }]);
    const plan = planPatchWord(buildProject(comp), spec({ at: asComp(1.5), donor: [asTrack(5), asTrack(6.3)], mute: [asTrack(0.9), asTrack(2.2)] }));
    expect(plan.pieces.map((p) => [p.offset, +p.duration!.toFixed(6), p.gain === 0])).toEqual([[0, 0.9, false], [0.9, 1.3, true], [2.2, 1.8, false]]);
    expect(() => planPatchWord(buildProject(comp), spec({ at: asComp(1.5), donor: [asTrack(5), asTrack(6)], mute: [asTrack(1.2), asTrack(2)] }))).toThrow(/doesn't cover/);
    expect(() => planPatchWord(buildProject(comp), spec({ at: asComp(1.5), donor: [asTrack(5), asTrack(6)], mute: [asTrack(1), asTrack(4.5)] }))).toThrow(/outside clip/);
  });

  it("--word corrects an --at that is a word off, with a warning", () => {
    const plan = planPatchWord(buildProject(), spec({ at: asComp(2.5), word: "dd" }));
    expect(plan.target.word.bare).toBe("dd");
    expect(plan.warnings.some((w) => /took "dd"/.test(w))).toBe(true);
  });

  it("--word refuses a word that is not in the clip, listing what is", () => {
    expect(() => planPatchWord(buildProject(), spec({ at: asComp(2.5), word: "zz" }))).toThrow(/no "zz" in clip #1[\s\S]*cc dd/);
  });

  it("--word refuses two equally near occurrences", () => {
    // "xx" at [1,2) and [3,4); --at 2.0 sits on "cc" between them, equally far from both
    const words = ["aa", "xx", "cc", "xx", "ee", "ff", "gg", "hh"];
    const comp = makeComp("Cut", [{ id: "tau-1", text: "aa xx cc xx\n", offset: 0, duration: 4 }]);
    const project = buildProject(comp, alignOf(words), words.join(" ") + "\n");
    expect(() => planPatchWord(project, spec({ at: asComp(2.0), word: "xx", donor: [asTrack(5), asTrack(6)] }))).toThrow(/occurs 2×/);
  });

  it("refuses --at past the end, in a spacer, or on an already-muted clip", () => {
    expect(() => planPatchWord(buildProject(), spec({ at: asComp(9) }))).toThrow(/past the end/);
    const comp = defaultComp();
    comp.timeline.superTau.taus.splice(1, 0, Object.assign(makeTau({ text: "\n", offset: asTrack(0), duration: 0.5, gain: 0 }), { id: "spacer" }));
    expect(() => planPatchWord(buildProject(comp), spec({ at: asComp(2.2) }))).toThrow(/silence spacer/);
    const muted = defaultComp();
    muted.timeline.superTau.taus[1].audioSegment!.gain = 0;
    expect(() => planPatchWord(buildProject(muted), spec({ at: asComp(3.5) }))).toThrow(/already muted/);
    const ignored = defaultComp();
    ignored.timeline.superTau.taus[1].isBlocked = true;
    expect(() => planPatchWord(buildProject(ignored), spec({ at: asComp(3.5) }))).toThrow(/ignored/);
  });

  it("names the compositions when the comp is missing", () => {
    expect(() => planPatchWord(buildProject(), spec({ comp: "Nope" }))).toThrow(/composition "Nope" not found[\s\S]*Cut/);
  });
});

// ─── The donor ──────────────────────────────────────────────────────────────────

describe("planPatchWord — the donor", () => {
  it("defaults to the target clip's ref and reads the donor's words there", () => {
    const plan = planPatchWord(buildProject(), spec({ at: asComp(3.5), donor: [asTrack(6), asTrack(7)] }));
    expect(plan.donor.ref.id).toBe("combined-1");
    expect(plan.donor.words.map((w) => w.bare)).toEqual(["gg"]);
    expect(plan.warnings.some((w) => /donor says "gg", not "dd"/.test(w))).toBe(true);
  });

  it("is quiet when the donor says the word", () => {
    const plan = planPatchWord(buildProject(), spec({ at: asComp(3.5), donor: [asTrack(3), asTrack(4)] }));
    expect(plan.warnings).toEqual([]);
  });

  it("--donor-ref picks another track by scene name or a ref by id", () => {
    expect(planPatchWord(buildProject(), spec({ donorRef: "Track" })).donor.ref.id).toBe("track-1");
    expect(planPatchWord(buildProject(), spec({ donorRef: "track-1" })).donor.ref.id).toBe("track-1");
    expect(() => planPatchWord(buildProject(), spec({ donorRef: "nope" }))).toThrow(/no track of that name[\s\S]*Track/);
  });

  it("refuses a donor span past the media and warns on a length mismatch", () => {
    expect(() => planPatchWord(buildProject(), spec({ donor: [asTrack(7.5), asTrack(8.5)] }))).toThrow(/runs past/);
    const plan = planPatchWord(buildProject(), spec({ at: asComp(3.5), donor: [asTrack(5), asTrack(7)] }));
    expect(plan.warnings.some((w) => /runs past the mute/.test(w))).toBe(true);
  });
});

// ─── Applying: the mute ─────────────────────────────────────────────────────────

describe("applyPatchWordPlan — the mute is a gain-0 piece", () => {
  it("keeps the composition's length, keeps the word's text, silences only the word", () => {
    const project = buildProject();
    const res = run(project, spec({ at: asComp(3.5), donor: [asTrack(3), asTrack(4)] }));
    const taus = compTaus(res.project);
    expect(taus.map((t) => [t.audioSegment!.offset, t.audioSegment!.duration, t.audioSegment!.gain, !!t.isBlocked])).toEqual([
      [0, 2, 1, false],
      [2, 1, 1, false],
      [3, 1, 0, false],
      [6, 2, 1, false],
    ]);
    expect(taus[1].id).toBe("tau-2"); // piece 0 keeps the id
    expect(tokens(taus[1].text.string)).toEqual(["cc"]);
    expect(tokens(taus[2].text.string)).toEqual(["dd"]);
    expect(taus[2].audioSegment).toMatchObject({ mediaRefId: "combined-1", gain: 0, speed: 1, suppressAutoMerge: true });
    expect(res.muted.id).toBe(taus[2].id);
    const total = (p: ResolvedProject) => compTaus(p).reduce((n, t) => n + t.audioSegment!.duration, 0);
    expect(total(res.project)).toBe(total(project));
  });

  it("re-anchors markers and cards across the split", () => {
    const comp = defaultComp();
    comp.timeline.cards!.components.push({ type: "cardBoundaryComponent", id: "card-1", tauAnchor: { tauId: "tau-1", location: 0 }, sortTiebreaker: 0.001, layers: [] });
    comp.timeline.noAudioTrack!.components.push({ type: "markerComponent", id: "m-1", text: "## Two", tauAnchor: { tauId: "tau-3", location: 0 }, sortTiebreaker: 0.003 });
    const res = run(buildProject(comp), spec({ at: asComp(3.5), donor: [asTrack(3), asTrack(4)] }));
    const c = findComp(res.project, "Cut").composition;
    expect(c.timeline.noAudioTrack!.components[0]).toMatchObject({ tauAnchor: { tauId: "tau-3" } });
    expect(c.timeline.cards!.components[0]).toMatchObject({ tauAnchor: { tauId: "tau-1" } });
  });
});

// ─── Applying: the layer ────────────────────────────────────────────────────────

describe("applyPatchWordPlan — the layer is the app's pin structure", () => {
  it("writes one PinScene with an audio-only clip of the donor, and one sceneComponent anchored to the muted clip", () => {
    const project = buildProject();
    const res = run(project, spec({ at: asComp(3.5), donor: [asTrack(6), asTrack(7)] }));
    const scenes = res.project.doc.pinScenes!;
    expect(scenes).toHaveLength(1);
    const scene = scenes[0];
    expect(scene).toMatchObject({
      type: "pin",
      name: "patch: dd",
      gain: 1,
      pan: 0,
      isMuted: false,
      isSoloed: false,
      effects: [],
      suppressRoomtone: false,
      videoMetadata: { width: 1920, height: 1080 }, // copied from the anchor composition, as the app does
    });
    expect(Object.keys(scene.timeline).sort()).toEqual(["LEGACY_voiceoverMetadataTrack", "cards", "cues", "id", "noAudioTrack", "pins", "superTau"].sort());
    expect(scene.timeline.LEGACY_voiceoverMetadataTrack).toEqual({ type: "voiceoverMetadataTrack", id: "temp:vo-meta-track", components: [] });
    expect(scene.timeline.pins).toMatchObject({ type: "pinsTrack", components: [] });
    const clip = scene.timeline.superTau.taus;
    expect(clip).toHaveLength(1);
    expect(clip[0]).toMatchObject({ isBlocked: false, isScriptClip: false, ignoreAlignment: false });
    expect(clip[0].audioSegment).toMatchObject({
      mediaRefId: "combined-1",
      offset: 6,
      duration: 1,
      gain: 1,
      speed: 1,
      suppressAutoMerge: false,
      effects: [],
      channels: "audio",
      audioFades: { fadeInDuration: -DEFAULT_FADE, fadeInShape: 0, fadeOutDuration: -DEFAULT_FADE, fadeOutShape: 0 },
    });
    expect(tokens(clip[0].text.string)).toEqual(["gg"]); // the donor's words, so lJ pairs

    const pins = pinsOf(res.project);
    expect(pins).toHaveLength(1);
    expect(pins[0]).toEqual({
      type: "sceneComponent",
      id: pins[0].id,
      offsetFromBaseTime: 0,
      offsetFromAnchor: 0,
      tauAnchor: { tauId: res.muted.id, location: 0 },
      sortTiebreaker: 1,
      isBlocked: false,
      baseType: "trackComponent",
      shortName: "component",
      sceneId: scene.id,
    });
    expect("endAnchor" in pins[0]).toBe(false);
    expect(findComp(res.project, "Cut").composition.timeline).not.toHaveProperty("layerOrder");
    // not registered in any folder
    expect(res.project.doc.rootSceneFolder).toBeUndefined();
  });

  it("honours --gain, --fade 0 (no fades), --name, and a donor with no words", () => {
    const res = run(buildProject(), spec({ at: asComp(3.5), donor: [asTrack(6), asTrack(7)], gain: 0.8, fade: 0, name: "fix" }));
    const clip = res.project.doc.pinScenes![0].timeline.superTau.taus[0];
    expect(clip.audioSegment!.gain).toBe(0.8);
    expect(clip.audioSegment).not.toHaveProperty("audioFades");
    expect(res.project.doc.pinScenes![0].name).toBe("fix");
    // a span between words gets the app's single-space text
    const project = buildProject();
    project.doc.mediaLibrary.mediaRefs[1].audio!.duration = 20;
    const quiet = applyEdits(project, [{ type: "addAudioPin", compositionId: "comp-cut", anchorTauId: "tau-3", mediaRefId: "combined-1", offset: asTrack(12), duration: 1 }]);
    expect(quiet.doc.pinScenes![0].timeline.superTau.taus[0].text.string).toBe(" ");
  });

  it("mints deterministic ids: the same patch yields the same document on the clone and share paths", () => {
    const a = run(buildProject(), spec({ at: asComp(3.5), donor: [asTrack(6), asTrack(7)] }), false);
    const b = run(buildProject(), spec({ at: asComp(3.5), donor: [asTrack(6), asTrack(7)] }), true);
    expect(JSON.stringify(a.project.doc.pinScenes)).toBe(JSON.stringify(b.project.doc.pinScenes));
    expect(JSON.stringify(pinsOf(a.project))).toBe(JSON.stringify(pinsOf(b.project)));
    expect(a.muted.id).toBe(b.muted.id);
  });

  it("refuses to lay the same pin twice", () => {
    const res = run(buildProject(), spec({ at: asComp(3.5), donor: [asTrack(6), asTrack(7)] }));
    expect(() => applyEdits(res.project, res.pin.edits)).toThrow(/already exists/);
  });

  it("addAudioPin refuses a missing composition, anchor or ref, and a span past the media", () => {
    const p = buildProject();
    const base = { type: "addAudioPin" as const, compositionId: "comp-cut", anchorTauId: "tau-2", mediaRefId: "combined-1", offset: asRef(6), duration: 1 };
    expect(() => applyEdits(p, [{ ...base, compositionId: "nope" }])).toThrow(/composition nope not found/);
    expect(() => applyEdits(p, [{ ...base, anchorTauId: "nope" }])).toThrow(/anchor tau nope/);
    expect(() => applyEdits(p, [{ ...base, mediaRefId: "nope" }])).toThrow(/mediaRef nope not found/);
    expect(() => applyEdits(p, [{ ...base, offset: asTrack(7.5) }])).toThrow(/runs past the media/);
  });
});

// ─── The save gate ──────────────────────────────────────────────────────────────

describe("patch-word — the save gate", () => {
  it("is clean: no new tau-text-drift, unique ids, ordered components", () => {
    const project = buildProject();
    const res = run(project, spec({ at: asComp(3.5), donor: [asTrack(6), asTrack(7)] }), true);
    expect(runRule(tauTextDriftRule, res.project.doc)).toEqual([]);
    expect(lintForSave(res.project.doc, project.doc)).toEqual([]);
  });

  it("keeps a pins track with existing pins in Descript's order", () => {
    const comp = defaultComp();
    const existing: PinComponent = {
      type: "sceneComponent",
      id: "pin-existing",
      offsetFromBaseTime: 0,
      offsetFromAnchor: 0,
      tauAnchor: { tauId: "tau-3", location: 0 },
      sortTiebreaker: 1,
      isBlocked: false,
      baseType: "trackComponent",
      shortName: "component",
      sceneId: "scene-existing",
      endAnchor: { type: "endOfComposition" },
    };
    comp.timeline.pins!.components.push(existing);
    const project = buildProject(comp);
    const res = run(project, spec({ at: asComp(3.5), donor: [asTrack(6), asTrack(7)] }));
    const c = findComp(res.project, "Cut").composition;
    const pins = c.timeline.pins!.components as PinComponent[];
    expect(pins.map((p) => p.tauAnchor.tauId)).toEqual([res.muted.id, "tau-3"]); // new pin (comp 3.0) before the old one (comp 4.0)
    expect(findOrderViolations(pins, clipIndex(c, refLookup(res.project.doc)))).toEqual([]);
    expect(lintForSave(res.project.doc, project.doc)).toEqual([]);
  });

  it("describes the plan and the after-state for the dry run", () => {
    const project = buildProject();
    const plan = planPatchWord(project, spec({ at: asComp(3.5), donor: [asTrack(6), asTrack(7)] }));
    const lines = describePatchWord(plan, applyPatchWordPlan(project, plan));
    expect(lines[0]).toMatch(/target\s+clip #1 0:02.00–0:04.00\s+word "dd" 0:03.00–0:04.00\s+\(comp 0:03.00\)/);
    expect(lines[1]).toMatch(/mute\s+\[0:02.00–0:03.00\] \[0:03.00–0:04.00 MUTED\]/);
    expect(lines[2]).toMatch(/donor\s+sequence ".*" 0:06.00–0:07.00 \(1.00 s\)\s+"gg"\s+gain 1.00\s+fade 12 ms/);
    expect(lines.some((l) => /taus 3 → 4; length 6.000 → 6.000 s/.test(l))).toBe(true);
    expect(lines.some((l) => /MUTED \*\s+dd/.test(l))).toBe(true);
    expect(lines[lines.length - 1]).toMatch(/pins on "Cut": 1; pin scenes in document: 1/);
  });
});
