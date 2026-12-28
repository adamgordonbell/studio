/**
 * comp-roundtrip.test.ts — pull a composition to markdown, edit it, push it back (docs/comp-roundtrip.md).
 *
 * The bar for every case: the pushed result reads back as the edited markdown, clips the edit
 * didn't reach are unchanged, the save gate is clean, and text that isn't on tape is refused.
 */

import { asTrack, asRef } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import { makeTau, makeTrack, resolveProject } from "../lib/doc-helpers.js";
import { lintForSave } from "../lib/save-gate.js";
import { audioTaus, findComp } from "../lib/comp-edits.js";
import { pullComp } from "../lib/comp-roundtrip/pull.js";
import { legalCut } from "../lib/episode/legal-cut.js";
import { oneSource } from "../lib/episode/sources.js";
import { timesAcross, seamView, matchAcross, twinCopies } from "../lib/comp-roundtrip/across.js";
import { planPush, applyPush, doubledAudio } from "../lib/comp-roundtrip/push.js";
import { draftAsPush } from "../lib/comp-roundtrip/from-draft.js";
import type { AlignmentWord, Composition, DescriptDocument, MediaRef, ResolvedProject, SequenceScene, Transcript } from "../lib/types.js";

// ─── Fixture (the apply-edits.test.ts shape: one track, one combined sequence, one comp) ────────

const word = (w: string, start: number, end: number): AlignmentWord => ({ word: w, startTime: start, endTime: end });

function makeComp(name: string, taus: { id: string; text: string; offset: number; duration: number }[]): Composition {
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
  audio: { duration: 100, ...(trackSceneIds ? { trackSceneIds } : {}) },
  voiceover: { metadata: { alignment } },
});

/** Eight one-second words aa…hh on the combined ref; the comp keeps [0,2) [2,4) and [6,8). */
const ALIGN = ["aa", "bb", "cc", "dd", "ee", "ff", "gg", "hh"].map((w, i) => word(w, i, i + 1));
const TEXT = "aa bb cc dd ee ff gg hh\n";

function buildProject(comp: Composition = defaultComp(), align: AlignmentWord[] = ALIGN, text = TEXT): ResolvedProject {
  const scene: SequenceScene = {
    id: "scene-1",
    name: "Track",
    type: "sequence",
    timeline: { id: crypto.randomUUID(), superTau: { id: crypto.randomUUID(), taus: [makeTau({ text, mediaRefId: "track-1", offset: asTrack(0), duration: align.length })] } },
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

const ids = (p: ResolvedProject) => audioTaus(findComp(p, "Cut")).map((t) => t.id);
const line = (md: string) => md.split("\n").find((l) => l.startsWith("> "))!;

function push(edit: (md: string) => string) {
  const project = buildProject();
  const { markdown, map } = pullComp(project, "Cut");
  const plan = planPush(project, map, edit(markdown));
  const res = applyPush(project, map, plan);
  return { project, plan, res, gate: lintForSave(res.project.doc, project.doc), repull: pullComp(res.project, "Cut").markdown };
}

describe("comp-roundtrip", () => {
  it("pulls every played word into one line with its clip", () => {
    const { markdown, map } = pullComp(buildProject(), "Cut");
    expect(line(markdown)).toBe("> Unknown: aa bb cc dd ... gg hh");
    expect(map.words.map((w) => w.tau)).toEqual(["tau-1", "tau-1", "tau-2", "tau-2", "tau-3", "tau-3"]);
  });

  it("says where words are cut out inside a line, so that what it writes is a legal cut", () => {
    const { markdown } = pullComp(buildProject(), "Cut"), tape = oneSource("> Unknown: aa bb cc dd ee ff gg hh\n");
    expect(legalCut(markdown, tape)).toMatchObject({ ok: true });
    expect(legalCut(markdown.replace(" ... ", " "), tape)).toMatchObject({ ok: false });
  });

  it("another speaker's word in between is no cut", () => {
    const p = buildProject();
    const own = p.sequences[0].formattedWords;
    p.voiceMap.byId.set("v1", "ann");
    p.voiceMap.byId.set("v2", "bob");
    own.forEach((w, i) => { w.speaker = { speakerId: i === 4 || i === 5 ? "v2" : "v1" }; });
    expect(pullComp(p, "Cut").markdown).not.toContain("...");
  });

  it("identity: no edit touches nothing", () => {
    const { res, plan } = push((md) => md);
    expect(plan.deleted).toBe(0);
    expect(res.touched.size).toBe(0);
    expect(res.moves).toBe(0);
    expect(res.verify.streamEqual).toBe(true);
  });

  it("deleting a word re-cuts only its clip", () => {
    const { res, gate, repull } = push((md) => md.replace("cc dd", "dd"));
    expect(line(repull)).toBe("> Unknown: aa bb ... dd ... gg hh");
    expect([...res.touched]).toEqual(["tau-2"]);
    expect(res.verify).toMatchObject({ streamEqual: true, preservedOk: true });
    expect(gate).toEqual([]);
  });

  it("reordering moves whole clips, untouched", () => {
    const { res, gate, repull } = push((md) => md.replace("aa bb cc dd ... gg hh", "gg hh aa bb cc dd"));
    expect(ids(res.project)).toEqual(["tau-3", "tau-1", "tau-2"]);
    expect(res.touched.size).toBe(0);
    expect(repull).toContain("> Unknown: gg hh");
    expect(res.verify).toMatchObject({ streamEqual: true, preservedOk: true });
    expect(gate).toEqual([]);
  });

  it("splitting a clip to reorder within it", () => {
    const { res, gate } = push((md) => md.replace("aa bb cc dd ... gg hh", "bb aa cc dd ... gg hh"));
    expect(res.verify).toMatchObject({ streamEqual: true, preservedOk: true });
    expect(gate).toEqual([]);
  });

  it("restores a word from the source gap between its neighbours", () => {
    const { res, plan, gate, repull } = push((md) => md.replace("dd ... gg", "dd ee ... gg"));
    expect(plan.restored).toHaveLength(1);
    expect(plan.restored[0]).toMatchObject({ inGap: true, s: 4, e: 5 });
    expect(line(repull)).toBe("> Unknown: aa bb cc dd ee ... gg hh");
    expect(res.verify).toMatchObject({ streamEqual: true, preservedOk: true });
    expect(gate).toEqual([]);
  });

  it("a kept short run takes the copy beside its neighbour, not a cut sentence's", () => {
    // "aa bb cc dd ee ff cc dd gg" → "aa cc dd gg": the "cc dd" before "gg" (6–8 s) is the one
    // that plays on into it; the copy at 2–4 s would splice in audio from the cut sentence.
    const ws = ["aa", "bb", "cc", "dd", "ee", "ff", "cc", "dd", "gg"];
    const align = ws.map((w, i) => word(w, i, i + 1));
    const text = ws.join(" ") + "\n";
    const project = buildProject(makeComp("Cut", [{ id: "tau-1", text, offset: 0, duration: 9 }]), align, text);
    const { markdown, map } = pullComp(project, "Cut");
    const res = applyPush(project, map, planPush(project, map, markdown.replace(ws.join(" "), "aa cc dd gg")));
    const kept = audioTaus(findComp(res.project, "Cut")).map((t) => [t.audioSegment!.offset, t.audioSegment!.offset + t.audioSegment!.duration]);
    expect(kept.every(([a, b]) => b <= 1.5 || a >= 5.5)).toBe(true);
    expect(res.verify).toMatchObject({ streamEqual: true, preservedOk: true });
  });

  it("a line put in goes where the lines around it are, by the one after as by the one before; one or two words only there", () => {
    // "xx yy zz" is said at 0 s and at 70 s, "ww" at 5 s; the composition plays 73-75 s and 90-92 s
    const at = [[0, "xx yy zz"], [5, "ww"], [70, "xx yy zz"], [73, "gg hh"], [90, "aa bb"]] as const;
    const align = at.flatMap(([s, t]) => t.split(" ").map((w, i) => word(w, s + i, s + i + 1)));
    const project = buildProject(makeComp("Cut", [{ id: "tau-1", text: "gg hh\n", offset: 73, duration: 2 }, { id: "tau-2", text: "aa bb\n", offset: 90, duration: 2 }]), align, at.map(([, t]) => t).join(" ") + "\n");
    const { map } = pullComp(project, "Cut");
    const from = (...lines: string[]) => {
      const { restored, refusals } = planPush(project, map, lines.map((l) => `> Unknown: ${l}\n`).join("\n"));
      return [...restored.map((r) => Math.round(r.s)), ...refusals.map((r) => r.why)];
    };
    expect(from("xx yy zz", "gg hh", "aa bb")).toEqual([70]);
    expect(from("gg hh", "xx yy zz", "aa bb")).toEqual([70]);
    expect(from("xx yy zz {@1}", "gg hh", "aa bb")).toEqual([0]);
    expect(from("gg hh", "ww", "aa bb")).toEqual(["too short to place without neighbours"]);
  });

  it.each<[string, string, number[][]]>([
    ["after them", "aa bb cc dd ee ff {@0}", [[0, 6], [7, 8]]],
    ["between them", "aa bb cc dd ee ... hh {@0}", [[0, 5], [7, 8]]],
  ])("a line that names its take, and whose first words play from there: the words put back %s go in", (_, md, spans) => {
    const project = buildProject(makeComp("Cut", [{ id: "tau-1", text: "aa bb\n", offset: 0, duration: 2 }, { id: "tau-2", text: "hh\n", offset: 7, duration: 1 }]));
    const { map } = pullComp(project, "Cut");
    const lines = [md, ...(md.includes("hh") ? [] : ["hh"])].map((l) => `> Unknown: ${l}\n`).join("\n");
    const plan = planPush(project, map, lines), res = applyPush(project, map, plan);
    expect(plan.refusals).toEqual([]);
    expect(audioTaus(findComp(res.project, "Cut")).map((t) => [t.audioSegment!.offset, t.audioSegment!.offset + t.audioSegment!.duration])).toEqual(spans);
    expect(res.verify).toMatchObject({ streamEqual: true, preservedOk: true, doubled: [] });
  });

  it("refuses a word that is not on tape and keeps the word it replaced", () => {
    const { plan, res, repull } = push((md) => md.replace("cc dd", "zz dd"));
    expect(plan.refusals).toEqual([expect.objectContaining({ words: ["zz"] })]);
    expect(line(repull)).toBe("> Unknown: aa bb cc dd ... gg hh");
    expect(res.touched.size).toBe(0);
    expect(res.verify.streamEqual).toBe(true);
  });

  it("restores a line from the recording with a cut word skipped", () => {
    // bb and dd already play; the new line asks for "bb dd ee" again — cc sits between bb and dd
    // in the recording and is skipped, so it comes back as two clips: [bb] and [dd ee]
    const { plan, res, gate } = push((md) => md.replace("> Unknown: aa bb cc dd ... gg hh", "> Unknown: aa bb cc dd ... gg hh\n\n> Unknown: bb dd ee"));
    expect(plan.refusals).toEqual([]);
    expect(plan.restored.map((r) => r.words)).toEqual([["bb"], ["dd", "ee"]]);
    expect(res.verify).toMatchObject({ streamEqual: true, preservedOk: true });
    expect(gate).toEqual([]);
  });

  it("moving a line across a heading re-anchors its marker", () => {
    const comp = defaultComp();
    comp.timeline.noAudioTrack!.components = [
      { type: "markerComponent", id: "m-1", text: "Second", tauAnchor: { tauId: "tau-3", location: 0 }, offsetFromBaseTime: 0, offsetFromAnchor: 0, sortTiebreaker: 0.003, isBlocked: false, baseType: "trackComponent", shortName: "component" },
    ];
    const project = buildProject(comp);
    const { markdown, map } = pullComp(project, "Cut");
    expect(markdown).toContain("> Unknown: aa bb cc dd\n\n## Second\n\n> Unknown: gg hh");
    const plan = planPush(project, map, markdown.replace("cc dd\n\n## Second\n\n> Unknown: gg", "cc\n\n## Second\n\n> Unknown: dd gg"));
    const res = applyPush(project, map, plan);
    expect(res.headings).toMatchObject([{ kind: "moved", text: "Second" }]);
    expect(res.verify).toMatchObject({ streamEqual: true, headingsOk: true });
    expect(pullComp(res.project, "Cut").markdown).toContain("> Unknown: aa bb cc\n\n## Second\n\n> Unknown: dd ... gg hh");
  });

  it("a heading added between two words of a clip, and taken out again: only its marker comes and goes", () => {
    const project = buildProject();
    const { markdown, map } = pullComp(project, "Cut");
    const added = applyPush(project, map, planPush(project, map, markdown.replace("cc dd", "cc\n\n## New\n\n> Unknown: dd")));
    expect(added.headings).toMatchObject([{ kind: "not in composition", text: "New" }]);
    expect([added.touched.size, added.moves, added.verify.headingsOk]).toEqual([0, 0, true]);
    const now = pullComp(added.project, "Cut");
    expect(now.markdown).toContain("> Unknown: aa bb cc\n\n## New\n\n> Unknown: dd ... gg hh");
    const out = applyPush(added.project, now.map, planPush(added.project, now.map, markdown));
    expect(out.headings).toMatchObject([{ kind: "not in draft", text: "New" }]);
    expect(pullComp(out.project, "Cut").markdown).toBe(markdown);
  });

  it("refuses a stale map", () => {
    const project = buildProject();
    const { map } = pullComp(project, "Cut");
    map.taus = map.taus.slice(1);
    expect(() => planPush(project, map, "")).toThrow(/stale map/);
  });
});

// ─── apply --restore: words added at a line's edge come from right against its clip ─────────

/** A recording of [word, start, end]; a comp of [id, start, end] clips; a draft applied to it. */
function applyDraft(rec: [string, number, number][], clips: [string, number, number][], draft: string) {
  const align = rec.map(([w, s, e]) => word(w, s, e));
  const text = rec.map(([w]) => w).join(" ") + "\n";
  const project = buildProject(makeComp("Cut", clips.map(([id, s, e]) => ({ id, text: rec.filter(([, ws]) => ws >= s && ws < e).map(([w]) => w).join(" ") + "\n", offset: s, duration: e - s }))), align, text);
  const { markdown, map } = pullComp(project, "Cut");
  const asPush = draftAsPush(draft, markdown, new Set(["um", "uh"]));
  const plan = planPush(project, map, asPush.markdown);
  const res = applyPush(project, map, plan);
  const spans = audioTaus(findComp(res.project, "Cut")).map((t) => [t.audioSegment!.offset, +(t.audioSegment!.offset + t.audioSegment!.duration).toFixed(3)]);
  return { plan, res, spans, gate: lintForSave(res.project.doc, project.doc), repull: pullComp(res.project, "Cut").markdown };
}
const seq = (ws: string[], at = 0): [string, number, number][] => ws.map((w, i) => [w, at + i, at + i + 1]);

describe("apply --restore: edge words from right against the line's clip", () => {
  it("a word added at a line's start extends its clip back, not the nearest take after the line before", () => {
    // "aa" is said twice: at 1 s (another sentence, right after the line before) and at 4 s, right
    // before the kept "bb cc dd". The free search took the one at 1 s.
    const { plan, res, spans, gate } = applyDraft(seq(["pp", "aa", "qq", "rr", "aa", "bb", "cc", "dd"]), [["tau-1", 0, 1], ["tau-2", 5, 8]], "> unknown: pp\n\n> unknown: aa bb cc dd");
    expect(plan.restored).toEqual([expect.objectContaining({ words: ["aa"], s: 4, e: 5, adjacent: true })]);
    expect(spans).toEqual([[0, 1], [4, 8]]); // one clip: tau-2 extended over "aa"
    expect(res.verify).toMatchObject({ streamEqual: true, preservedOk: true, doubled: [] });
    expect(gate).toEqual([]);
  });

  it("a restored opening sentence is taken whole from before the clip, not stitched from an earlier \"so\"", () => {
    // "so the thing" fits at 2 s too, skipping "what so" (the search allows skipped words), and
    // that "so" is nearer the line before: the restore came back as [so] + [the thing].
    const { plan, spans, res } = applyDraft(seq(["hh", "uh", "so", "what", "so", "the", "thing", "like", "how"]), [["tau-1", 0, 1], ["tau-2", 7, 9]], "> unknown: hh\n\n> unknown: so the thing like how");
    expect(plan.restored).toEqual([expect.objectContaining({ words: ["so", "the", "thing"], s: 4, e: 7 })]);
    expect(spans).toEqual([[0, 1], [4, 9]]);
    expect(res.verify).toMatchObject({ streamEqual: true, preservedOk: true, doubled: [] });
  });

  it("a word on a draft line of its own joins the next line's clip; a ` ... ` keeps a gap cut", () => {
    // "yeah" (its own transcript line) leads into the kept "like"; "its" follows it, then a
    // pause the draft cuts (` ... `) before "you know". Another "yeah" plays as a line of its own
    // at the end: the restore must not take that clip and move it up.
    const rec: [string, number, number][] = [...seq(["ok", "aa", "bb", "cc"]), ["yeah", 5, 6], ["like", 6, 7], ["its", 7, 8], ["you", 10, 11], ["know", 11, 12], ["zz", 13, 14], ["yeah", 17, 18]];
    const clips: [string, number, number][] = [["tau-1", 0, 1], ["tau-2", 6, 7], ["tau-3", 10, 12], ["tau-4", 17, 18]];
    const cut = applyDraft(rec, clips, "> unknown: ok\n\n> unknown: yeah,\n\n> unknown: like its ... you know\n\n> unknown: yeah");
    expect(cut.plan.restored.map((r) => [r.words.join(" "), r.s, r.e])).toEqual([["yeah,", 4.75, 6], ["its", 7, 8.25]]);
    expect(cut.spans).toEqual([[0, 1], [4.75, 8.25], [10, 12], [17, 18]]);
    expect(cut.res.verify).toMatchObject({ streamEqual: true, preservedOk: true, doubled: [] });
    expect(cut.gate).toEqual([]);
    // no cut in the draft: "its" is said straight on into "you know", so the gap is filled
    const whole = applyDraft(rec, clips, "> unknown: ok\n\n> unknown: yeah,\n\n> unknown: like its you know\n\n> unknown: yeah");
    expect(whole.spans).toEqual([[0, 1], [4.75, 12], [17, 18]]);
  });

  it("words not right against the clip fall through to the search", () => {
    // "aa" is said at 2 s only; "xx" and "qq rr" sit between it and either clip: not an edge word
    const { plan } = applyDraft(seq(["pp", "xx", "aa", "qq", "rr", "bb", "cc"]), [["tau-1", 0, 1], ["tau-2", 5, 7]], "> unknown: pp\n\n> unknown: aa bb cc");
    expect(plan.restored.map((r) => [r.words.join(" "), r.s, r.e, r.adjacent])).toEqual([["aa", 2, 3, undefined]]);
  });
});

describe("doubledAudio", () => {
  const clip = (id: string, s: number, e: number) => Object.assign(makeTau({ text: "x\n", mediaRefId: "combined-1", offset: asTrack(s), duration: e - s }), { id });
  it("flags two neighbouring clips that now overlap in the recording, not repeats further apart or overlaps that were there", () => {
    const a = clip("a", 0, 2), b = clip("b", 2, 4), c = clip("c", 6, 8);
    expect(doubledAudio([a, b, c], [a, clip("r", 1, 3), b, c]).now).toEqual([{ ref: "combined-1", s: 1, e: 2 }, { ref: "combined-1", s: 2, e: 3 }]);
    expect(doubledAudio([a, b, c], [a, b, c, clip("r", 0, 2)]).now).toEqual([]); // a repeat, not a stutter
    const o = clip("o", 1.5, 3);
    expect(doubledAudio([a, o], [a, o]).now).toEqual([]);
  });

  const a = clip("a", 0, 2), o = clip("o", 1.5, 3), was = { ref: "combined-1", s: 1.5, e: 2 };
  it.each([
    ["one of the two is cut again somewhere else, and has a new id", [clip("a2", 1, 2), o], [], [was]],
    ["it is less than it was", [clip("a2", 0, 1.8), o], [], [{ ...was, e: 1.8 }]],
    ["it is more than it was", [clip("a2", 0, 2.5), o], [{ ...was, e: 2.5 }], []],
    ["there is a second one like it", [a, o, clip("a2", 0, 2), clip("o2", 1.5, 3)], [{ ...was, s: 1.5, e: 2 }, was], [was]],
  ])("an overlap that was there: %s", (_, after, now, old) => expect(doubledAudio([a, o], after)).toEqual({ now, old }));
});

describe("timesAcross", () => {
  it("maps an older pull's lines to where their words play now", () => {
    const mk = (ws: [string, number, number][]) => ws.map(([t, s, c]) => ({ t, n: t, tau: "x", ti: 0, s: asRef(s), e: asRef(s + 0.2), sp: "Adam", c }));
    const older = { version: 1 as const, comp: "Cut", taus: [], words: mk([["aa", 1, 0], ["bb", 2, 1], ["cc", 10, 9], ["dd", 20, 19], ["ee", 21, 20]]), lines: [{ sp: "Adam", w: [0, 2] as [number, number] }, { sp: "Adam", w: [2, 3] as [number, number] }, { sp: "Adam", w: [3, 5] as [number, number] }] };
    const newer = { ...older, words: mk([["aa", 1, 0], ["bb", 2, 1], ["ee", 21, 2]]), lines: [] };
    const out = timesAcross(older, newer);
    expect(out).toContain("[0:00 → 0:00] Adam: aa bb");
    expect(out).toContain("[0:09 → cut] Adam: cc");
    expect(out).toContain("[0:19 → 0:02, trimmed] Adam: dd ee");
  });
});

describe("seamView", () => {
  it("turns each rework cut into a block seam against a segmented anchor", () => {
    const mk = (ws: [string, number, string][]) => ws.map(([t, s, sp]) => ({ t, n: t, tau: "x", ti: 0, s: asRef(s), e: asRef(s + 0.2), sp }));
    const ow = mk([["aa", 1, "Adam"], ["uh", 2, "Adam"], ["bb", 3, "Adam"], ["cc", 4, "Adam"], ["dd", 5, "Don"]]);
    const older = { version: 1 as const, comp: "Cut", taus: [], words: ow, lines: [{ sp: "Adam", w: [0, 4] as [number, number] }, { sp: "Don", w: [4, 5] as [number, number] }] };
    // the rework cut "uh"; the newer pull also happens to break the line after "bb" (a clip edge)
    const nw = [ow[0], ow[2], ow[3], { ...ow[4], t: "dd." }];
    const newer = { ...older, words: nw, lines: [{ sp: "Adam", w: [0, 2] as [number, number] }, { sp: "Adam", w: [2, 3] as [number, number] }, { sp: "Don", w: [3, 4] as [number, number] }] };
    const { view, anchor } = seamView(older, newer);
    expect(view.split("\n").filter(Boolean)).toEqual(["> Adam: aa", "> Adam: bb cc", "> Don: dd."]);
    expect(anchor.split("\n").filter(Boolean)).toEqual(["> Adam: aa", "> Adam: uh", "> Adam: bb cc", "> Don: dd."]);
  });

  it("keeps a restored run (words the older pull never had) as one block", () => {
    const mk = (ws: [string, number][]) => ws.map(([t, s]) => ({ t, n: t, tau: "x", ti: 0, s: asRef(s), e: asRef(s + 0.2), sp: "Don" }));
    const ow = mk([["aa", 1], ["bb", 2]]);
    const older = { version: 1 as const, comp: "Cut", taus: [], words: ow, lines: [{ sp: "Don", w: [0, 2] as [number, number] }] };
    const nw = [ow[0], ...mk([["xx", 9], ["yy", 9.5]]), ow[1]];
    const newer = { ...older, words: nw, lines: [{ sp: "Don", w: [0, 4] as [number, number] }] };
    expect(seamView(older, newer).view.split("\n").filter(Boolean)).toEqual(["> Don: aa", "> Don: xx yy", "> Don: bb"]);
  });

  it("splits two restores from different stretches of tape", () => {
    const mk = (ws: [string, number][]) => ws.map(([t, s]) => ({ t, n: t, tau: "x", ti: 0, s: asRef(s), e: asRef(s + 0.2), sp: "Don" }));
    const ow = mk([["aa", 1], ["bb", 2]]);
    const older = { version: 1 as const, comp: "Cut", taus: [], words: ow, lines: [{ sp: "Don", w: [0, 2] as [number, number] }] };
    const nw = [ow[0], ...mk([["xx", 9], ["yy", 9.3], ["zz", 40]]), ow[1]];
    const newer = { ...older, words: nw, lines: [{ sp: "Don", w: [0, 5] as [number, number] }] };
    expect(seamView(older, newer).view.split("\n").filter(Boolean)).toEqual(["> Don: aa", "> Don: xx yy", "> Don: zz", "> Don: bb"]);
  });
});

describe("matchAcross / twinCopies", () => {
  const mk = (ws: [string, number, string?][]) => ws.map(([t, s, sp]) => ({ t, n: t, tau: "x", ti: 0, s: asRef(s), e: asRef(s + 0.2), sp: sp ?? "Adam" }));
  const pm = (words: ReturnType<typeof mk>) => ({ version: 1 as const, comp: "Cut", taus: [], words, lines: [] });
  // a cold open plays "big idea" (source 50–51) before the body, which plays it again
  const older = pm(mk([["big", 50], ["idea", 51], ["so", 1], ["today", 2], ["big", 50], ["idea", 51], ["ok", 52]]));

  it("matches a moment the older pull plays twice in order — teaser to teaser, body to body", () => {
    expect(matchAcross(older, older)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    // a start on the half hundredth, a hair off in the newer pull
    const half = (hair: number) => pm(older.words.map((w) => ({ ...w, s: asRef(w.s + 0.005 + hair) })));
    expect(matchAcross(half(1e-9), half(-1e-9))).toEqual([0, 1, 2, 3, 4, 5, 6]);
    // teaser cut: the body's copy matches the body, not the teaser
    expect(matchAcross(older, pm(older.words.slice(2)))).toEqual([2, 3, 4, 5, 6]);
  });

  it("warns when a kept 2-word run has a twin right before where the tape resumes", () => {
    // "they have" kept from the first sentence; the cut resumes right after the second "they have"
    const m = pm(mk([["they", 1], ["have", 2], ["this", 3], ["they", 4], ["have", 5], ["it", 6]]));
    const after = pm([m.words[0], m.words[1], m.words[5]]);
    expect(twinCopies(m, after).map((t) => t.words)).toEqual(["they have"]);
  });
});
