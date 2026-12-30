/** music-edits.test.ts — a bed moved, turned up or down, made longer or shorter: what is heard after it, that the
 *  save gate takes it, that taking it back leaves the document as it was, and that both apply paths agree. */
import { beforeAll, describe, expect, it } from "vitest";
import { asComp, asRef } from "../lib/clock-types.js";
import { findComp } from "../lib/comp-edits.js";
import { buildFstEdits } from "../lib/fst/edits.js";
import { lengthRange, musicSays, relaid, type MusicChange } from "../lib/fst/music-edits.js";
import { gainAt, landingOf, musicBeds, type MusicBed } from "../lib/fst/music-view.js";
import { lintForSave } from "../lib/save-gate.js";
import { computeInverseEdits } from "../lib/fst/action-log.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { ResolvedProject } from "../lib/types.js";
import { MUSIC_COMP, readUiEdit, withMusic } from "./ui-edit-music.js";

let project: ResolvedProject, beds: MusicBed[];
const bedsOf = (p: ResolvedProject) => musicBeds(p.doc, findComp(p, MUSIC_COMP));
beforeAll(() => { project = withMusic(readUiEdit()); beds = bedsOf(project); });

/** The bed once `change` is made of it, after every check an edit has to pass. */
function made(i: number, change: MusicChange, on = project): { bed: MusicBed; after: ResolvedProject } {
  const was = bedsOf(on), bed = was[i];
  const edits = buildFstEdits(on, { op: "music", comp: MUSIC_COMP, bed: bed.layers.map((l) => l.id), change });
  const after = applyEdits(on, edits, { share: true });
  const back = applyEdits(after, computeInverseEdits(on, edits), { share: true }).doc;
  expect([back.pinScenes, back.compositions], "taken back").toEqual([on.doc.pinScenes, on.doc.compositions]);
  const now = bedsOf(after), mine = new Set(bed.layers.map((l) => l.id)), rest = (all: MusicBed[]) => all.filter((b) => !b.layers.some((l) => mine.has(l.id)));
  expect(rest(now), "the other beds").toEqual(rest(was));
  return { bed: now.find((b) => b.layers.some((l) => mine.has(l.id)))!, after };
}
const near = (x: number) => expect.closeTo(x, 4);
const heardAt = (b: MusicBed, t: number): number => Math.max(...b.layers.map((l) => gainAt(l, asComp(t))));

describe("move", () => {
  it.each([12.34, 0, 50])("to %s, all of it, to the thousandth", (to) => {
    const { bed, after } = made(1, { do: "move", to: asComp(to) });
    expect(bed.start).toBeCloseTo(to, 4);
    expect(bed.layers.map((l) => l.start - bed.start)).toEqual(beds[1].layers.map((l) => near(l.start - beds[1].start)));
    expect(new Set(bed.layers.map((l) => l.caret)).size, "hung on one word").toBe(1);
    expect(after.doc.pinScenes).toEqual(project.doc.pinScenes);
  });
  it("into a space it hangs on the word the space is before, so that a longer space does not leave it behind", () => {
    const { bed, after } = made(0, { do: "move", to: asComp(beds[0].start + 0.5) });
    const gap = findComp(after, MUSIC_COMP).taus.find((t) => !t.audioSegment?.mediaRefId)!;
    const wider = applyEdits(after, buildFstEdits(after, { op: "space", comp: MUSIC_COMP, at: { gap: gap.id }, seconds: 4 }));
    expect(bedsOf(wider)[0].start - bed.start).toBeCloseTo(1, 4);
  });
  it("not off either end, and not a bed that is not there now", () => {
    expect(() => made(1, { do: "move", to: asComp(-1) })).toThrow("before");
    expect(() => made(1, { do: "move", to: asComp(500) })).toThrow("after the last word");
    expect(() => buildFstEdits(project, { op: "music", comp: MUSIC_COMP, bed: [beds[1].id], change: { do: "level", by: 2 } })).toThrow("changed since");
  });
});

describe("level", () => {
  it("every layer by as much, and its shape as it was", () => {
    const { bed } = made(0, { do: "level", by: 0.5 }), was = beds[0];
    for (const t of [1, 3.1, 6, 11]) expect(heardAt(bed, was.start + t)).toBeCloseTo(heardAt(was, was.start + t) / 2, 4);
  });
  it("no further than the app goes", () => { expect(Math.max(...made(0, { do: "level", by: 100 }).bed.layers.map((l) => l.gain))).toBe(4); });
});

describe("length", () => {
  const loops = (b: MusicBed) => b.layers.slice(b.loop.from, b.loop.to + 1).map((l) => [l.offset, +l.duration.toFixed(3)]);
  it("a bar longer: more of the riff, and the ending as it was, a bar later", () => {
    const { bed } = made(0, { do: "length", by: 2, edge: "end" }), [was] = beds;
    expect([bed.start, loops(bed)]).toEqual([near(was.start), [[0, 10]]]);
    const end = bed.layers[1], old = was.layers[1];
    expect({ ...end, start: 0, end: 0, caret: "" }).toEqual({ ...old, start: 0, end: 0, caret: "" });
    expect(landingOf(bed)).toBeCloseTo(landingOf(was)! + 2, 4);
  });
  it("past the end of the file it goes round again", () => {
    const { bed } = made(0, { do: "length", by: 14, edge: "end" });
    expect(loops(bed)).toEqual([[0, 16], [0, 6]]);
    expect(bed.layers[1].start).toBeCloseTo(bed.start + 16, 4);
    expect(new Set(bed.layers.map((l) => l.id)).size).toBe(3);
  });
  it("shorter: the second time round goes, then bars of the first, down to one", () => {
    expect(loops(made(1, { do: "length", by: -4, edge: "end" }).bed)).toEqual([[0, 16]]);
    expect(loops(made(1, { do: "length", by: -18, edge: "end" }).bed)).toEqual([[0, 2]]);
    expect(lengthRange(beds[1])).toMatchObject({ least: near(-18), step: 2 });
    expect(() => made(1, { do: "length", by: -20, edge: "end" })).toThrow("shorter than one bar");
  });
  it("at its start: the ending stays where it is", () => {
    const { bed } = made(1, { do: "length", by: 2, edge: "start" });
    expect([bed.start, bed.end]).toEqual([near(beds[1].start - 2), near(beds[1].end)]);
    expect(loops(bed)).toEqual([[14, 2], [0, 16], [0, 4]]);
    expect(loops(made(1, { do: "length", by: -2, edge: "start" }).bed)).toEqual([[2, 14], [0, 4]]);
  });
  it("longer and then shorter by as much is what it was", () => {
    const { after } = made(0, { do: "length", by: 14, edge: "end" });
    const { bed } = made(0, { do: "length", by: -14, edge: "end" }, after);
    expect(bed.layers.map((l) => ({ ...l, line: [] }))).toEqual(beds[0].layers.map((l) => ({ ...l, line: [], caret: bed.layers[0].caret, start: near(l.start), end: near(l.end) })));
    for (const t of [1, 3.1, 6, 7.9, 11]) expect(heardAt(bed, bed.start + t)).toBeCloseTo(heardAt(beds[0], beds[0].start + t), 4);
  });
  it("the volume stays with the words, and what is put in has the level there was", () => {
    const { bed } = made(0, { do: "length", by: 4, edge: "end" }), [was] = beds;
    for (const t of [1, 3.1, 6]) expect(heardAt(bed, was.start + t)).toBeCloseTo(heardAt(was, was.start + t), 4);
    for (const t of [9, 11]) expect(heardAt(bed, was.start + t)).toBeCloseTo(0.24, 3);
    expect(heardAt(bed, was.start + 4 + 11)).toBeCloseTo(heardAt(was, was.start + 11), 4);
  });
  it("only whole bars", () => { expect(() => made(0, { do: "length", by: 1.3, edge: "end" })).toThrow("whole number of bars"); });
  it("the arithmetic of the loop on its own", () => {
    const loop = { restart: asRef(1), limit: asRef(5) };
    expect(relaid([{ offset: asRef(0), plays: 3 }], 4, "end", loop)).toEqual([{ offset: 0, plays: 5 }, { offset: 1, plays: 2 }]);
    expect(relaid([{ offset: asRef(1), plays: 4 }, { offset: asRef(1), plays: 1 }], -4.5, "end", loop)).toEqual([{ offset: 1, plays: 0.5 }]);
  });
});

it("applied by copying and by sharing it is the same document, and what it was made on stays as it was", () => {
  const input = JSON.stringify(project.doc), edits = buildFstEdits(project, { op: "music", comp: MUSIC_COMP, bed: beds[0].layers.map((l) => l.id), change: { do: "length", by: 14, edge: "end" } });
  expect(JSON.stringify(applyEdits(project, edits).doc)).toBe(JSON.stringify(applyEdits(project, edits, { share: true }).doc));
  expect(JSON.stringify(project.doc)).toBe(input);
});

it("the save gate takes a bed moved, and one with a layer more or a layer less", () => {
  const { after: longer } = made(0, { do: "length", by: 14, edge: "end" }), { after: shorter } = made(1, { do: "length", by: -4, edge: "start" }, longer);
  expect(lintForSave(made(2, { do: "move", to: asComp(70) }, shorter).after.doc, project.doc)).toEqual([]);
});

it("a bed moved, then a space put in, then the two taken back in turn", () => {
  const { after } = made(1, { do: "move", to: asComp(20) }), next = findComp(after, MUSIC_COMP).taus.at(-1)!;
  const space = buildFstEdits(after, { op: "space", comp: MUSIC_COMP, at: { before: next.id }, seconds: 1 }), then = applyEdits(after, space);
  const back = applyEdits(then, computeInverseEdits(after, space));
  const move = buildFstEdits(project, { op: "music", comp: MUSIC_COMP, bed: beds[1].layers.map((l) => l.id), change: { do: "move", to: asComp(20) } });
  expect(bedsOf(applyEdits(back, computeInverseEdits(project, move)))).toEqual(beds);
});

it("says what was done", () => {
  expect([musicSays({ do: "move", to: asComp(83.42) }), musicSays({ do: "move", to: asComp(9.96) }), musicSays({ do: "level", by: 0.5 }), musicSays({ do: "length", by: 2.5, edge: "end" })])
    .toEqual(["moved to 1:23.4", "moved to 0:10.0", "6.0 dB quieter", "2.50 s longer at its end"]);
});
