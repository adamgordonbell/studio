/**
 * Damage the save gate refuses, mended by its rules' repairs (lib/mend.ts): what an edit made, with the edit,
 * and what a project had, in one step. For each gate rule a damaged document whose repair the gate lets by,
 * and one that is left to a person.
 */
import { describe, expect, it } from "vitest";
import { byHand, damageOf, mendEdit, repairProject } from "../lib/mend.js";
import { resolveProject } from "../lib/resolve-project.js";
import { refusedOf, saveGate, saveProblems } from "../lib/save-gate.js";
import { saveGateNoNewRules, saveGateRules } from "../lib/lint/index.js";
import { DAMAGE, whole } from "./gate-damage.js";

const load = (doc = whole()) => resolveProject(doc);

it("there is a damaged document that mends for every rule of the gate", () => {
  const mends = new Set(Object.values(DAMAGE).filter((d) => d.mends).map((d) => d.rule));
  expect([...mends].sort()).toEqual([...saveGateRules, ...saveGateNoNewRules].map((r) => r.name).sort());
});

describe.each(Object.entries(DAMAGE).filter(([, d]) => d.mends))("%s", (_, { rule, make }) => {
  it("made by an edit, it is mended with it: the gate, held to all of it, has nothing left to say", () => {
    const [was, now] = [load(), load(make())];
    const m = mendEdit(was, now, was.doc);
    expect(m?.mended).toHaveLength(1);
    expect(saveGate(was.doc, m!.project.doc)).toEqual([]);
  });

  it("had by the project, one repair clears it and every later save goes through", () => {
    const p = load(make());
    const { stops, other } = damageOf(p.doc);
    expect([...stops, ...other].map((x) => x.by)).toEqual([rule]);
    const r = repairProject(p);
    expect(r?.left).toEqual([]);
    const { doc } = r!.project;
    expect(refusedOf(saveProblems(doc), saveProblems(whole()))).toEqual([]);
    expect(saveGate(doc, doc)).toEqual([]);
    expect(repairProject(r!.project), "nothing is left to repair").toBeNull();
  });
});

describe.each(Object.entries(DAMAGE).filter(([, d]) => !d.mends))("%s", (_, { rule, make }) => {
  it("is left to a person, with what to do", () => {
    const [was, now] = [load(), load(make())];
    expect(mendEdit(was, now, was.doc)).toBeNull();
    const { stops, other } = damageOf(now.doc);
    const mine = [...stops, ...other].find((p) => p.by === rule)!;
    expect(byHand(mine, now.doc, "p")).toMatch(/fix-dup-tau-ids\.ts p|correct them in Descript/);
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
