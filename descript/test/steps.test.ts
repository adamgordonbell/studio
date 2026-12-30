/** steps.test.ts — the writes that made a document: all of them, and the list ends. */
import { expect, it } from "vitest";
import { asComp } from "../lib/clock-types.js";
import { didOf } from "../lib/fst/did.js";
import { buildMusicEdits } from "../lib/fst/music-edits.js";
import { musicBeds } from "../lib/fst/music-view.js";
import { rowOfStep } from "../lib/fst/record-edit.js";
import { compsOf } from "../lib/fst/resolved.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { findComp } from "../lib/comp-edits.js";
import { applyBedsPlan, parseBedsPlan, planBeds } from "../lib/music-beds.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { keepSteps, stepsBetween } from "../lib/store/steps.js";
import { MUSIC_COMP, readUiEdit, withMusic } from "./ui-edit-music.js";

keepSteps();
const project = withMusic(readUiEdit()), riff = project.doc.mediaLibrary.mediaRefs.find((r) => r.displayName?.startsWith("test riff"))!;

it("a write of nothing among them does not make the list go round for ever, nor hide the one before it", () => {
  const { id } = findComp(project, MUSIC_COMP).taus[0];
  const one = applyEdits(project, [{ type: "replaceTau", tauId: id, newTaus: [] }], { share: true }), two = applyEdits(one, [], { share: true });
  expect(two.doc).toBe(one.doc);
  expect(stepsBetween(project.doc, two.doc)?.map((w) => w.edits.length)).toEqual([1]);
});

it("beds, one of them only a gap, are told of, and undone by their rows", () => {
  const spec = parseBedsPlan({ assets: { riff: "/riff.wav" }, beds: [{ at: "50", gapBefore: 2, anchor: "bed", clips: [{ asset: "riff", duration: 4 }] }, { at: "60", gapBefore: 1.5, clips: [] }] });
  const plan = planBeds(project, MUSIC_COMP, spec, new Map([["riff", { mediaRefId: riff.id, duration: 16, label: "riff" }]])), done = applyBedsPlan(project, plan, { share: true });
  expect(stepsBetween(project.doc, done.project.doc)).toHaveLength(3);
  const rows = done.applied.flatMap(({ pre, after }) => rowOfStep(pre, after, { op: "beds", comp: MUSIC_COMP }));
  expect(rows).toHaveLength(2);
  expect(rows.map(compsOf), "a composition's rows, not the sequence's").toEqual([[MUSIC_COMP], [MUSIC_COMP]]);
  const back = undoRows(done.project, rows, { live: new Set(rows.map((r) => r.id)), log: rows });
  expect(back.refused).toEqual([]);
  expect(back.project.doc).toEqual(project.doc);
});

it("a change of the music is said by its layers", () => {
  const [bed] = musicBeds(project.doc, findComp(project, MUSIC_COMP)), edits = buildMusicEdits(project, { op: "music", comp: MUSIC_COMP, bed: bed.layers.map((l) => l.id), change: { do: "move", to: asComp(bed.start + 1) } });
  const { heard, also } = didOf({ pre: project, edits, after: applyEdits(project, edits, { share: true }) });
  expect(also).toHaveLength(2);
  expect(also[0]).toMatch(/^".*": music "riff" plays at 0:07\.\d\d–0:15\.\d\d, not 0:06\.\d\d–0:14\.\d\d$/);
  expect(heard.every((h) => !h.clips)).toBe(true);
});
