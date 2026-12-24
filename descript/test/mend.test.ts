/**
 * Damage the save gate refuses, mended by its rules' repairs (lib/mend.ts): what an edit made, with the edit,
 * and what a project had, in one step. For each gate rule a damaged document whose repair the gate lets by,
 * and one that is left to a person.
 */
import { describe, expect, it } from "vitest";
import { computeInverseEdits } from "../lib/fst/action-log.js";
import { byHand, damageOf, mendEdit, repairProject, unblockLines, wayOut } from "../lib/mend.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { resolveProject } from "../lib/resolve-project.js";
import { refusedOf, saveGate, saveProblems } from "../lib/save-gate.js";
import { saveGateNoNewRules, saveGateRules } from "../lib/lint/index.js";
import { DAMAGE, whole } from "./gate-damage.js";

const load = (doc = whole()) => resolveProject(doc);

it("there is a damaged document that mends for every rule of the gate", () => {
  const mends = new Set(Object.values(DAMAGE).filter((d) => d.mends).map((d) => d.rule));
  expect([...mends].sort()).toEqual([...saveGateRules, ...saveGateNoNewRules].map((r) => r.name).sort());
});

const cases = Object.entries(DAMAGE);

it.each(cases.filter(([, d]) => d.mends))("%s: made by an edit, it is mended with it", (_, { make }) => {
  const [was, now] = [load(), load(make())];
  const m = mendEdit(was, now, was.doc);
  expect(m?.mended).toHaveLength(1);
  expect(saveGate(was.doc, m!.project.doc)).toEqual([]);
});
it.each(cases.filter(([, d]) => !d.mends))("%s: made by an edit, it is left to the gate", (_, { make }) => {
  const was = load();
  expect(mendEdit(was, load(make()), was.doc)).toBeNull();
});

it.each(cases.filter(([, d]) => d.mends || d.repairs))("%s: had by the project, one repair clears it, every later save goes through, and its undo is exact", (_, { rule, make, old }) => {
  const p = load(make()), before = JSON.stringify(p.doc);
  const { stops, other } = damageOf(p.doc);
  expect([...stops, ...other].map((x) => x.by)).toContain(rule); // two clips of one id leave the cards on them out of order too
  const r = repairProject(p);
  expect(r?.left).toEqual([]);
  const { doc } = r!.project;
  expect(refusedOf(saveProblems(doc), saveProblems(whole())), "held to all of the gate").toEqual([]);
  expect(saveGate(doc, doc)).toEqual([]);
  expect(saveGate(p.doc, doc, { oldFindingsOk: true }), "the repair's own save").toEqual([]);
  expect(repairProject(r!.project), "nothing is left to repair").toBeNull();
  expect(wayOut(r!.project, "p")).toBeNull();
  expect(JSON.stringify(applyEdits(r!.project, computeInverseEdits(p, r!.edits)).doc)).toBe(before);
  const lines = unblockLines(p, "p");
  if (old === "refused") expect(lines).toEqual([expect.stringMatching(/^The project already had \d problems? that stops? every save, whatever the edit\.$/), "Repair it: descript lint p --fix --save-gate", `  (${r!.mended.join(", ")})`]);
  else expect(lines).toEqual([]);
});

describe("left to a person, with what to do", () => {
  it("a clip that says a word its recording does not have", () => {
    const p = load(DAMAGE["a composition's clip that says another word"].make());
    expect(repairProject(p)).toBeNull();
    expect(byHand(damageOf(p.doc).other[0], p.doc, "p")).toMatch(/^the clip says words its recording does not have there: correct them in Descript, or cut/);
    expect(wayOut(p, "p"), "it stops nothing and has no repair: not said").toBeNull();
  });
  it("two scenes of one id, and a video card in a project with no picture: every save is stopped, and the refusal says so", () => {
    const doc = whole();
    doc.compositions.push({ ...structuredClone(doc.compositions[0]), name: "copy" });
    const lines = unblockLines(load(doc), "p");
    expect(lines.filter((l) => l.startsWith("By hand: "))).toContainEqual(expect.stringMatching(/two scenes or recordings have the id .*version history/));
    const dark = DAMAGE["a video card with no picture"].make();
    for (const sc of dark.sequenceScenes!) delete (sc as { videoMetadata?: unknown }).videoMetadata;
    expect(unblockLines(load(dark), "p").join("\n")).toMatch(/By hand: no track of the project has a picture.*descript set-video p/);
  });
});

it("an edit that makes nothing wrong is not touched, whatever the project had", () => {
  const damaged = load(DAMAGE["one layer on two cards"].make());
  expect(mendEdit(damaged, damaged, damaged.doc)).toBeNull();
});
it("an edit is not mended where the project's own damage would stop the save all the same", () => {
  const was = load(DAMAGE["two clips of one id"].make());
  const doc = DAMAGE["words that name a clip that is gone"].make();
  doc.compositions = structuredClone(was.doc.compositions);
  expect(mendEdit(was, load(doc), was.doc)).toBeNull();
});
