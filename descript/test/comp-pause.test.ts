/**
 * comp-pause.test.ts — a pause put where two clips of a composition meet (`edit-comp`'s `pause`):
 * where it may go, that nothing but the composition's clock changes, that the passes which shorten
 * silence leave it, and that undo gives the document back. Random histories with one in them are
 * test/undo-exact.test.ts's; an episode's draft kept in step round one is here.
 */
import { describe, expect, it } from "vitest";
import { planSilence } from "../lib/audio/silence-plan.js";
import { findSilentRegions, outsidePauses, renderAudio } from "../lib/audio/render.js";
import { resolveTrackEnergyAsync } from "../lib/audio/resolve-energy.js";
import { appProblems } from "../lib/app-validate.js";
import { asComp, asRef, plus } from "../lib/clock-types.js";
import { joinAt, joinBeside, PAUSE_MAX_S } from "../lib/comp-pause.js";
import { heardAround } from "../lib/comp-pause-heard.js";
import { applyCompEditPlan, findComp, parseCompEditSpecs, planCompEdits, type CompEditSpec } from "../lib/comp-edits.js";
import { compPlaces } from "../lib/coordinate-clock.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import type { ActionEntry } from "../lib/fst/resolved.js";
import { allRules, runLint } from "../lib/lint/index.js";
import { listMarkers } from "../lib/markers.js";
import { lintForSave } from "../lib/save-gate.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { pieceOf } from "../lib/clip-piece.js";
import { isAudioTau, type ResolvedProject, type Tau } from "../lib/types.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { COMP, apply, build, episode125, expectInStep, tausOf, type Episode } from "./episode-walk-harness.js";
import { parting, recorded, revert, settled } from "./undo-harness.js";
import { CUT, FIXTURES, type FixtureName } from "./edit-table-fixtures.js";

const load = (name: FixtureName) => resolveProject(FIXTURES[name]());
const of = (p: ResolvedProject) => findComp(p, CUT);
const isGap = (t: Tau) => !!t.audioSegment && !t.audioSegment.mediaRefId;
const make = (p: ResolvedProject, specs: CompEditSpec[], comp = CUT) => applyCompEditPlan(p, planCompEdits(p, comp, specs));
const second = (p: ResolvedProject) => compPlaces(of(p).taus)[1];

describe("what the file may say", () => {
  const read = (e: object) => parseCompEditSpecs([{ op: "pause", ...e }]);
  it("a time, or a clip and its side", () => {
    expect(read({ at: "7:37.0", seconds: 0.35 })).toEqual([{ op: "pause", at: 457, seconds: 0.35 }]);
    expect(read({ before: "47ddad60", seconds: 1 })).toEqual([{ op: "pause", clip: "47ddad60", side: "before", seconds: 1 }]);
  });
  it.each([[{ at: 1 }], [{ at: 1, seconds: 0 }], [{ at: 1, seconds: 0.05 }], [{ at: 1, seconds: PAUSE_MAX_S + 0.1 }], [{ at: 1, seconds: "0.35" }], [{ at: 1, seconds: NaN }]])("a length out of range: %j", (e) => {
    expect(() => read(e)).toThrow(/edits\[0\]: pause needs "seconds", from 0\.1 to 5/);
  });
  it.each([[{}], [{ at: 1, before: "abcdef" }], [{ before: "abcdef", after: "abcdef" }]])("no place, or two: %j", (e) => {
    expect(() => read({ ...e, seconds: 1 })).toThrow(/needs one of/);
  });
});

describe("where it may go", () => {
  it("a time read off a screen finds the join; one inside a clip is refused, and names the joins near it", () => {
    const p = load("cards"), { start } = second(p);
    expect(joinAt(p, of(p), plus(start, 0.14)).at).toBe(start);
    expect(joinAt(p, of(p), plus(start, -0.14)).at).toBe(start);
    expect(() => joinAt(p, of(p), plus(start, 0.3))).toThrow(/is inside clip .* the nearest are/);
    expect(() => joinAt(p, of(p), asComp(0))).toThrow(/not between two clips/);
    expect(() => joinAt(p, of(p), asComp(9999))).toThrow(/not between two clips/);
  });
  it("refused beside a pause, so the same file twice adds one; and twice at one join in a file", () => {
    const p = load("cards"), at = second(p).start;
    const { project } = make(p, [{ op: "pause", at, seconds: 0.4 }]);
    expect(() => planCompEdits(project, CUT, [{ op: "pause", at, seconds: 0.4 }])).toThrow(/a pause at .* already/);
    expect(() => planCompEdits(p, CUT, [{ op: "pause", at, seconds: 0.4 }, { op: "pause", at, seconds: 0.2 }])).toThrow(/two of the edits/);
  });
  it("refused before the first clip and after the last", () => {
    const p = load("cards"), { taus } = of(p);
    expect(() => joinBeside(p, of(p), taus[0], "before")).toThrow(/nothing plays before/);
    expect(() => joinBeside(p, of(p), taus[taus.length - 1], "after")).toThrow(/nothing plays after/);
  });
  it("refused inside a word that runs on from one clip into the next", () => {
    const p = load("cards"), t = of(p).taus.filter(isAudioTau)[0], a = t.audioSegment;
    const word = p.sequenceWordsById.get(a.mediaRefId)!.find((w) => w.startTime > a.offset + 0.1)!;
    const len = (word.startTime + word.endTime) / 2 - a.offset;
    const split = applyEdits(p, [{ type: "replaceTau", tauId: t.id, newTaus: [pieceOf(a, a.offset, len), pieceOf(a, plus(a.offset, len), a.duration - len)] }]);
    expect(() => joinBeside(split, of(split), of(split).taus[0], "after")).toThrow(/inside the word/);
  });
  it("two joins within reach of a time are not chosen between", () => {
    const p = load("cards"), t = of(p).taus.filter(isAudioTau)[1], a = t.audioSegment;
    const split = applyEdits(p, [{ type: "replaceTau", tauId: t.id, newTaus: [pieceOf(a, a.offset, 0.12), pieceOf(a, plus(a.offset, 0.12), a.duration - 0.12)] }]);
    expect(() => joinAt(split, of(split), plus(second(split).start, 0.06))).toThrow(/any of 2 joins/);
  });
});

describe("what it changes", () => {
  const N = 0.35;
  it.each(["at", "before", "after"] as const)("one gap, and the clock after it (%s)", (by) => {
    const p = settled(load("cards")), { start, tau } = second(p);
    const spec: CompEditSpec = by === "at" ? { op: "pause", at: start, seconds: N } : { op: "pause", clip: by === "before" ? tau.id : of(p).taus[0].id, side: by, seconds: N };
    const { project: q } = make(p, [spec]);
    // the document but for this composition's clips
    const rest = (x: ResolvedProject) => JSON.stringify(x.doc, (k, v: unknown) => (k === "isAlignmentValid" ? undefined : v === of(x).composition.timeline.superTau.taus ? 0 : v));
    expect(rest(q)).toBe(rest(p));
    expect(of(q).taus.filter((t) => !isGap(t))).toEqual(of(p).taus);
    expect(of(q).taus.filter(isGap).map((t) => t.text.string.trim())).toEqual([""]);
    const was = new Map(compPlaces(of(p).taus).map((x) => [x.tau.id, x.start]));
    for (const x of compPlaces(of(q).taus)) if (!isGap(x.tau)) expect(x.start - was.get(x.tau.id)!).toBeCloseTo(was.get(x.tau.id)! >= start ? N : 0, 9);
    const [m0, m1] = [listMarkers(p, CUT), listMarkers(q, CUT)];
    m0.forEach((m, i) => expect(m1[i].compTime - m.compTime).toBeCloseTo(m.compTime >= start ? N : 0, 9));
    expect(lintForSave(q.doc, p.doc)).toEqual([]);
    expect(appProblems(q.doc)).toEqual(appProblems(p.doc));
  });
});

describe("undo", () => {
  const pause = (p: ResolvedProject) => {
    const { applied: [{ pre, edits }], project } = make(p, [{ op: "pause", at: second(p).start, seconds: 0.35 }]);
    return { project, rows: manualEntriesForEdits(pre, edits, { op: "edit-comp pause", comp: CUT }) as ActionEntry[] };
  };
  it("gives the document back, and undoing that gives back the same clip", () => {
    const p = settled(load("cards")), { project, rows } = pause(p), log = [...rows];
    const back = revert(project, rows, log);
    expect(parting(p, back)).toBeFalsy();
    const again = revert(back, log.slice(-1), log);
    expect(parting(project, again)).toBeFalsy();
    expect(parting(p, revert(again, log.slice(-1), log))).toBeFalsy();
  });
  it("takes out the pause alone when something else changed since", () => {
    const p = settled(load("cards")), { project, rows } = pause(p);
    const last = of(p).taus.at(-1)!.id, cut = (x: ResolvedProject) => applyEdits(x, [{ type: "replaceTau", tauId: last, newTaus: [] }]);
    expect(parting(cut(p), revert(cut(project), rows, [...rows]))).toBeFalsy();
  });
  it("the row the editor's server would write takes it back too", () => {
    const p = settled(load("cards")), { applied: [{ edits }], project } = make(p, [{ op: "pause", at: second(p).start, seconds: 0.35 }]);
    const rows = recorded("editor", "pause", p, edits, project);
    expect(parting(p, revert(project, rows, [...rows]))).toBeFalsy();
  });
});

describe("the passes that shorten silence", () => {
  /** Two clips with a pause between: `tail` s of quiet ends the first, `head` s begins the second. */
  const beside = (tail: number, head: number) => {
    const p = load("cards"), [a, b] = of(p).taus.filter(isAudioTau), ref = a.audioSegment.mediaRefId, hz = 100;
    const { offset, duration } = a.audioSegment, z = asRef(12);
    const rms = new Float64Array(2000).fill(0.1);
    rms.fill(0, Math.round((offset + duration - tail) * hz), Math.round((offset + duration) * hz));
    rms.fill(0, z * hz, Math.round((z + head) * hz));
    const q = applyEdits(p, [{ type: "replaceTau", tauId: b.id, newTaus: [{ ...pieceOf(a.audioSegment, z, 3), mediaRefId: ref }] }]);
    const { project } = make(q, [{ op: "pause", clip: b.id, side: "before", seconds: 0.35 }]);
    const taus = of(project).taus.slice(0, 3);
    return { taus, energy: new Map([[ref, { rms, hz }]]) };
  };
  const plan = ({ taus, energy }: ReturnType<typeof beside>) => planSilence(taus, energy, new Map(), { silenceThreshold: 0.01 });

  it("take nothing for a pause between two short quiet ends", () => {
    const s = beside(0.3, 0.3);
    // one stretch of 0.95 s to the ear, which was cut into before the pause was told apart
    expect(findSilentRegions(renderAudio(s.taus, s.energy), 0.01).map((r) => r.duration.toFixed(2))).toEqual(["0.95"]);
    expect(plan(s)).toMatchObject({ edits: [], items: [], saved: 0 });
  });
  it("still shorten a long silence beside it, by what they would without it", () => {
    const [item, ...more] = plan(beside(1.5, 0.3)).items;
    expect(more).toEqual([]);
    expect(item.saved).toBeCloseTo(1, 1); // 1.5 s, less 0.35 and 0.15 kept
  });
  it("a region without a pause in it is as it was", () => {
    const { taus } = beside(0.3, 0.3), r = [{ start: 0, end: 1, duration: 1 }];
    expect(outsidePauses(r, taus.filter((t) => !isGap(t)))).toBe(r);
  });
});

it("the report measures every track, and says so when it cannot", async () => {
  const p = load("cards"), join = joinAt(p, of(p), second(p).start);
  expect(heardAround(p, of(p), join, [])).toBeUndefined();
  expect(await resolveTrackEnergyAsync(p, {})).toEqual([]);
  expect(planCompEdits(p, CUT, [{ op: "pause", at: join.at, seconds: 0.35 }]).steps[0].describe).toMatch(/not measured/);
});

describe("an episode with pauses in it (125)", () => {
  /** Built from its draft, with a pause in front of three of its clips. */
  const paused = async (): Promise<{ ep: Episode; after: string[] }> => {
    const ep = await build(await episode125()), p = resolveProject(structuredClone(ep.doc));
    const heard = compPlaces(findComp(p, COMP).taus).filter((x) => isAudioTau(x.tau)), after = [1, 4, heard.length - 2].map((i) => heard[i].tau.id);
    return { ep: { ...ep, doc: make(p, after.map((clip) => ({ op: "pause", clip, side: "before", seconds: 0.35 })), COMP).project.doc }, after };
  };
  const gapsBefore = (ep: Episode) => tausOf(ep.doc).flatMap((t, i, all) => (isGap(t) ? [all[i + 1].id] : []));

  it("check holds, pull and apply have nothing to do, and an apply elsewhere leaves them", async () => {
    const { ep, after } = await paused();
    expect(gapsBefore(ep)).toEqual(after);
    await expectInStep(ep);
    const lines = ep.draft.split("\n"), cut = lines.findIndex((l, i) => i > lines.length / 2 && /^[A-Z][^#:*]{60,}$/.test(l));
    const { after: applied, result } = await apply({ ...ep, draft: lines.filter((_, i) => i !== cut).join("\n") });
    expect(result.removed.length).toBeGreaterThan(0);
    expect(gapsBefore(applied)).toEqual(after);
  });
  it("no lint of the document speaks of one", async () => {
    const { ep } = await paused(), bare = await build(await episode125());
    const said = (e: Episode) => [...runLint(e.doc, allRules).issuesByRule].map(([rule, issues]) => [rule, issues.length] as const);
    const was = new Map(said(bare));
    // two clips that run on are no longer one clip cut in two, with a pause between them
    expect(said(ep).filter(([rule, n]) => n !== was.get(rule))).toEqual([["tau-contiguous-split", was.get("tau-contiguous-split")! - 1]]);
  });
});
