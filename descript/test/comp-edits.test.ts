/**
 * comp-edits.test.ts — the index-addressed composition edit batch behind `descript edit-comp`.
 *
 * Three things have to hold: the JSON spec is validated (a typo fails before any network call), an
 * index means "position BEFORE any edit" (a remove never shifts the indexes after it), and every
 * piece's text pairs with its own source span — a `set` to a span outside the original clip and a
 * `trim` that extends an edge both used to keep the OLD text (2026-09-25, three bricked projects).
 * The save gate (`lintForSave` against the pre-edit doc) is the check for the last one, exactly as
 * the CLI runs it in memory.
 */

import { asTrack } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import { makeTau, makeTrack, resolveProject } from "../lib/doc-helpers.js";
import { lintForSave } from "../lib/lint/index.js";
import { tauTextDriftRule } from "../lib/lint/rules/tau-text-drift.js";
import {
  parseCompEditSpecs,
  planCompEdits,
  applyCompEditPlan,
  describeCompEdits,
  compareCompTaus,
  listCompTaus,
  audioTaus,
  findComp,
  type CompEditSpec,
} from "../lib/comp-edits.js";
import type { AlignmentWord, Composition, DescriptDocument, MediaRef, ResolvedProject, SequenceScene, Transcript } from "../lib/types.js";
import { runRule } from "../lib/lint/inputs.js";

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

function buildProject(comp: Composition = defaultComp()): ResolvedProject {
  const scene: SequenceScene = {
    id: "scene-1",
    name: "Track",
    type: "sequence",
    timeline: { id: crypto.randomUUID(), superTau: { id: crypto.randomUUID(), taus: [makeTau({ text: TEXT, mediaRefId: "track-1", offset: asTrack(0), duration: 8 })] } },
  };
  const doc: DescriptDocument = {
    documentVersion: 1,
    projectId: "test-project",
    mediaLibrary: { mediaRefs: [mediaRef("track-1", ALIGN), mediaRef("combined-1", ALIGN, ["scene-1"])] },
    compositions: [comp],
    sequenceScenes: [scene],
    transcripts: [makeTranscript("track-1", TEXT), makeTranscript("combined-1", TEXT)],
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
const run = (project: ResolvedProject, specs: CompEditSpec[], share = false) => applyCompEditPlan(project, planCompEdits(project, "Cut", specs, { byIndex: true }), { share });

// ─── Spec parsing ───────────────────────────────────────────────────────────────

describe("parseCompEditSpecs", () => {
  it("accepts every op and normalises a scalar remove idx to a list", () => {
    const specs = parseCompEditSpecs([
      { op: "trim", idx: 24, edge: "start", to: 2009.2 },
      { op: "remove", idx: [21, 22, 23] },
      { op: "remove", idx: 5 },
      { op: "merge", idx: 130 },
      { op: "cut", s0: 1804.4, s1: 1804.9 },
      { op: "set", idx: 7, pieces: [[371.2, 374.9], [380, 381]] },
    ]);
    expect(specs).toEqual([
      { op: "trim", clip: 24, edge: "start", to: 2009.2 },
      { op: "remove", clip: [21, 22, 23] },
      { op: "remove", clip: [5] },
      { op: "merge", clip: 130 },
      { op: "cut", s0: 1804.4, s1: 1804.9 },
      { op: "set", clip: 7, pieces: [[371.2, 374.9], [380, 381]] },
    ]);
  });

  it.each([
    [{ op: "trims", idx: 1, edge: "end", to: 3 }, /edits\[0\]: unknown op "trims"/],
    [{ op: "trim", idx: 1.5, edge: "end", to: 3 }, /needs "clip"/],
    [{ op: "trim", idx: -1, edge: "end", to: 3 }, /needs "clip"/],
    [{ op: "trim", idx: 1, edge: "left", to: 3 }, /edge must be "start" or "end"/],
    [{ op: "trim", idx: 1, edge: "end" }, /needs "to"/],
    [{ op: "remove", idx: [] }, /non-empty list/],
    [{ op: "remove", clip: [""] }, /non-empty list/],
    [{ op: "remove", clip: ["a"], idx: [1] }, /one field/],
    [{ op: "trim", clip: "a", edge: "end", to: "33:60" }, /needs "to"/],
    [{ op: "merge" }, /needs "clip"/],
    [{ op: "cut", s0: 5, s1: 5 }, /s1 > s0/],
    [{ op: "cut", s0: 5 }, /needs s0 and s1/],
    [{ op: "set", idx: 1, pieces: [] }, /at least one span/],
    [{ op: "set", idx: 1, pieces: [[1]] }, /pieces\[0\] must be \[s0, s1\]/],
    [{ op: "set", idx: 1, pieces: [[1, 1.005]] }, /pieces\[0\] is 0.005s/],
    ["trim", /edits\[0\]: not an object/],
  ])("rejects %j", (bad, msg) => {
    expect(() => parseCompEditSpecs([bad])).toThrow(msg);
  });

  it("takes a time as it is printed", () => {
    expect(parseCompEditSpecs([{ op: "trim", clip: "tau-1", edge: "end", to: "33:29.20" }, { op: "cut", s0: "1:00", s1: "1:01.5" }, { op: "set", clip: "tau-1", pieces: [["6:11.2", 372]] }])).toEqual([
      { op: "trim", clip: "tau-1", edge: "end", to: 2009.2 },
      { op: "cut", s0: 60, s1: 61.5 },
      { op: "set", clip: "tau-1", pieces: [[371.2, 372]] },
    ]);
  });

  it("rejects a non-array file", () => {
    expect(() => parseCompEditSpecs({ op: "merge", idx: 1 })).toThrow(/must be a JSON array/);
  });
});

// ─── Index resolution ───────────────────────────────────────────────────────────

describe("planCompEdits — index → tau id", () => {
  it("a clip by its id is the same edit as by its place; a number alone is refused, naming the clips it could be", () => {
    const p = buildProject();
    const byId = applyCompEditPlan(p, planCompEdits(p, "Cut", [{ op: "remove", clip: ["tau-2"] }]));
    expect(compTaus(byId.project).map((t) => t.id)).toEqual(compTaus(run(p, [{ op: "remove", clip: [1] }]).project).map((t) => t.id));
    // an id of digits alone, which JSON takes for a number, is an id and not a place
    expect(() => planCompEdits(p, "Cut", [{ op: "remove", clip: [12345678] }])).toThrow(/no clip "12345678" here/);
    expect(() => planCompEdits(p, "Cut", [{ op: "remove", clip: [1] }])).toThrow(/1 is a place in a list.*tau-2 \(counting every clip from 0\) or tau-1 \(counting the heard ones from 1\)/);
    expect(() => planCompEdits(p, "Cut", [{ op: "remove", clip: ["tau-9"] }])).toThrow(/no clip "tau-9" here/);
  });

  it("counts positions BEFORE any edit: a remove does not shift the indexes after it", () => {
    const project = buildProject();
    const res = run(project, [
      { op: "remove", clip: [0] },
      { op: "trim", clip: 2, edge: "start", to: asTrack(6.5) }, // #2 is tau-3 in the pre-edit list, even after #0 is gone
    ]);
    const taus = compTaus(res.project);
    expect(taus.map((t) => t.id)).toEqual(["tau-2", "tau-3"]);
    expect(taus[1].audioSegment).toMatchObject({ offset: 6.5, duration: 1.5 });
  });

  it("refuses an index past the end before applying anything", () => {
    const project = buildProject();
    expect(() => planCompEdits(project, "Cut", [{ op: "remove", clip: [3] }], { byIndex: true })).toThrow(/no clip #3: there are 3 \(#0–#2\)/);
  });

  it("refuses a trim/set/merge aimed at a spacer", () => {
    const comp = defaultComp();
    comp.timeline.superTau.taus.splice(1, 0, Object.assign(makeTau({ text: "\n", offset: asTrack(0), duration: 0.5, gain: 0 }), { id: "spacer" }));
    const project = buildProject(comp);
    expect(audioTaus(findComp(project, "Cut")).map((t) => t.id)).toEqual(["tau-1", "spacer", "tau-2", "tau-3"]); // spacers count
    expect(() => planCompEdits(project, "Cut", [{ op: "trim", clip: 1, edge: "end", to: asTrack(1) }], { byIndex: true })).toThrow(/clip #1 .* is a spacer/);
    expect(() => planCompEdits(project, "Cut", [{ op: "remove", clip: [1] }], { byIndex: true })).not.toThrow(); // but a spacer can be removed
  });

  it("names the compositions when the comp is missing", () => {
    expect(() => planCompEdits(buildProject(), "Nope", [])).toThrow(/composition "Nope" not found[\s\S]*Cut/);
  });
});

// ─── Text pairs with the alignment after an extend / swap ──────────────────────

describe("applyCompEditPlan — text follows the new span (no tau-text-drift)", () => {
  it("set to a span outside the original clip carves the new span's words", () => {
    const project = buildProject();
    const res = run(project, [{ op: "set", clip: 1, pieces: [[asTrack(4), asTrack(6)]] }], true); // tau-2 [2,4) "cc dd" → [4,6)
    const taus = compTaus(res.project);
    expect(taus[1].id).toBe("tau-2"); // piece 0 keeps the id
    expect(taus[1].audioSegment).toMatchObject({ mediaRefId: "combined-1", offset: 4, duration: 2 });
    expect(tokens(taus[1].text.string)).toEqual(["ee", "ff"]);
    expect(runRule(tauTextDriftRule, res.project.doc)).toEqual([]);
    expect(lintForSave(res.project.doc, project.doc)).toEqual([]);
  });

  it("set to two pieces carves each piece for its own span", () => {
    const project = buildProject();
    const res = run(project, [{ op: "set", clip: 2, pieces: [[asTrack(4), asTrack(5)], [asTrack(7), asTrack(8)]] }]); // tau-3 [6,8) → "ee" + "hh"
    const taus = compTaus(res.project);
    expect(taus).toHaveLength(4);
    expect(taus.slice(2).map((t) => tokens(t.text.string))).toEqual([["ee"], ["hh"]]);
    expect(runRule(tauTextDriftRule, res.project.doc)).toEqual([]);
    expect(lintForSave(res.project.doc, project.doc)).toEqual([]);
  });

  it("trim that extends an edge picks up the restored word", () => {
    const project = buildProject();
    const res = run(project, [{ op: "trim", clip: 1, edge: "end", to: asTrack(5) }], true); // tau-2 [2,4) → [2,5), into the removed gap
    const taus = compTaus(res.project);
    expect(taus[1].audioSegment).toMatchObject({ offset: 2, duration: 3 });
    expect(tokens(taus[1].text.string)).toEqual(["cc", "dd", "ee"]);
    expect(runRule(tauTextDriftRule, res.project.doc)).toEqual([]);
    expect(lintForSave(res.project.doc, project.doc)).toEqual([]);
  });

  it("trim that shortens an edge drops the word", () => {
    const project = buildProject();
    const res = run(project, [{ op: "trim", clip: 0, edge: "start", to: asTrack(1) }]);
    expect(tokens(compTaus(res.project)[0].text.string)).toEqual(["bb"]);
    expect(lintForSave(res.project.doc, project.doc)).toEqual([]);
  });

  it("trim refuses to grow into the next clip's source (the FST bound holds)", () => {
    const project = buildProject();
    expect(() => run(project, [{ op: "trim", clip: 0, edge: "end", to: asTrack(3) }])).toThrow(/would overlap the next clip/);
  });
});

// ─── cut: a source span, resolved at apply time ────────────────────────────────

describe("applyCompEditPlan — cut", () => {
  it("a span covering the whole clip removes it", () => {
    const res = run(buildProject(), [{ op: "cut", s0: asTrack(2), s1: asTrack(4) }]);
    expect(compTaus(res.project).map((t) => t.id)).toEqual(["tau-1", "tau-3"]);
  });

  it("a span at the clip's start (within a frame) is a start trim, not a sliver", () => {
    const res = run(buildProject(), [{ op: "cut", s0: asTrack(2.01), s1: asTrack(3) }]);
    const t = compTaus(res.project)[1];
    expect(t.audioSegment).toMatchObject({ offset: 3, duration: 1 });
    expect(tokens(t.text.string)).toEqual(["dd"]);
  });

  it("an interior span splits the clip in two", () => {
    const project = buildProject();
    const res = run(project, [{ op: "cut", s0: asTrack(6.9), s1: asTrack(7.1) }]); // inside tau-3 [6,8)
    const taus = compTaus(res.project);
    expect(taus).toHaveLength(4);
    expect(taus[2].audioSegment!.offset).toBeCloseTo(6, 6);
    expect(taus[2].audioSegment!.duration).toBeCloseTo(0.9, 6);
    expect(taus[3].audioSegment!.offset).toBeCloseTo(7.1, 6);
    expect(taus[3].audioSegment!.duration).toBeCloseTo(0.9, 6);
    expect(taus.slice(2).map((t) => tokens(t.text.string))).toEqual([["gg"], ["hh"]]);
    expect(lintForSave(res.project.doc, project.doc)).toEqual([]);
  });

  it("resolves against the state the earlier steps left", () => {
    // After removing tau-2, the span [2,4) is in no kept clip — the cut says so instead of guessing.
    expect(() => run(buildProject(), [{ op: "remove", clip: [1] }, { op: "cut", s0: asTrack(2.5), s1: asTrack(3) }])).toThrow(/no kept clip in "Cut" holds 0:02.50–0:03.00/);
  });
});

describe("applyCompEditPlan — move", () => {
  it("reorders clips in place: same ids, spans and text, a clean save gate", () => {
    const project = buildProject();
    const res = run(project, [{ op: "move", clip: [2], before: 0 }]);
    const taus = compTaus(res.project);
    expect(taus.map((t) => t.id)).toEqual(["tau-3", "tau-1", "tau-2"]);
    expect(taus.map((t) => tokens(t.text.string))).toEqual([["gg", "hh"], ["aa", "bb"], ["cc", "dd"]]);
    expect(taus[0].audioSegment).toMatchObject({ offset: 6, duration: 2 });
    expect(lintForSave(res.project.doc, project.doc)).toEqual([]);
  });

  it("moves a block in the order listed, to the end", () => {
    const res = run(buildProject(), [{ op: "move", clip: [1, 0], before: "end" }]);
    expect(compTaus(res.project).map((t) => t.id)).toEqual(["tau-3", "tau-2", "tau-1"]);
  });

  it("gives the same result on the shared (immer) path", () => {
    const a = run(buildProject(), [{ op: "move", clip: [2], before: 1 }]);
    const b = run(buildProject(), [{ op: "move", clip: [2], before: 1 }], true);
    expect(compTaus(b.project).map((t) => t.id)).toEqual(compTaus(a.project).map((t) => t.id));
    expect(compTaus(b.project).map((t) => t.id)).toEqual(["tau-1", "tau-3", "tau-2"]);
  });

  it("refuses a target that is one of the moved clips", () => {
    expect(() => run(buildProject(), [{ op: "move", clip: [1, 2], before: 2 }])).toThrow(/one of the moved clips/);
    expect(() => run(buildProject(), [{ op: "move", clip: [1, 1], before: 2 }])).toThrow(/twice/);
    expect(() => parseCompEditSpecs([{ op: "move", clip: [1] }])).toThrow(/before/);
  });
});

// ─── Report + expect ────────────────────────────────────────────────────────────

describe("describeCompEdits / compareCompTaus", () => {
  it("prints the plan, the totals and the touched neighbourhood", () => {
    const project = buildProject();
    const plan = planCompEdits(project, "Cut", [{ op: "remove", clip: [1] }, { op: "trim", clip: 2, edge: "start", to: asTrack(6.5) }], { byIndex: true });
    const res = applyCompEditPlan(project, plan);
    const lines = describeCompEdits(plan, res);
    expect(lines[0]).toBe("remove  #1 tau-2 0:02.00–0:04.00");
    expect(lines[1]).toMatch(/^trim {4}#2 tau-3 0:06.00–0:08.00: start 0:06.00 → 0:06.50/);
    expect(lines).toContain("taus 3 → 2; length 6.000 → 3.500 s");
    const rows = lines.filter((l) => /^\s+#\s*\d/.test(l));
    expect(rows).toHaveLength(2); // both survivors neighbour the removed/trimmed clip
    const touched = rows.filter((l) => /\*\s/.test(l));
    expect(touched).toHaveLength(1);
    expect(touched[0]).toMatch(/#\s+1 tau-3 0:06.50–0:08.00\s+gap\s+4\.500.*\*\s+gg hh/); // 6.5 − (tau-1 ends at 2.0)
  });

  it("lists every audio tau with its index, comp time and source span", () => {
    const rc = findComp(buildProject(), "Cut");
    expect(listCompTaus(rc)).toEqual([
      "#  0  tau-1      0:00.00  0:00.00–0:02.00     2.00s    aa bb",
      "#  1  tau-2      0:02.00  0:02.00–0:04.00     2.00s    cc dd",
      "#  2  tau-3      0:04.00  0:06.00–0:08.00     2.00s    gg hh",
    ]);
    expect(listCompTaus(rc, [1, 1])).toHaveLength(1);
  });

  it("compares positionally within 2 ms and counts extras", () => {
    const res = run(buildProject(), [{ op: "remove", clip: [1] }]);
    const got = compTaus(res.project);
    expect(compareCompTaus(got, [{ offset: 0, duration: 2 }, { offset: 6.001, duration: 2 }])).toEqual({ extra: 0, mismatches: [] });
    const { mismatches, extra } = compareCompTaus(got, [{ offset: 0, duration: 2 }]);
    expect(extra).toBe(1);
    expect(mismatches).toEqual([]);
    expect(compareCompTaus(got, [{ offset: 0, duration: 2 }, { offset: 6.1, duration: 2 }, { offset: 9, duration: 1 }]).mismatches).toEqual([
      { index: 1, want: { offset: 6.1, duration: 2 }, got: { offset: 6, duration: 2 } },
      { index: 2, want: { offset: 9, duration: 1 }, got: undefined },
    ]);
  });
});
