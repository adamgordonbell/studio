/**
 * spread-apply-rows.test.ts — applySpreadRows' control flow with the planner mocked:
 * the straddle clip at the covered floor, the apply-time fallback to the next offer, and
 * the apply-time cost cap. (Real-plan behaviour: spread-batch-stale.test.ts.)
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { asSeq } from "../lib/clock-types";
import type { ResolvedProject } from "../lib/types.js";
import type { SpreadSpec } from "../lib/spread-edits.js";

/** Per (first→second @ s0): the plan to return, or an error to throw. */
const plans = new Map<string, { pFirst: number; pSecond: number; d: number } | Error>();
const calls: Omit<SpreadSpec, "labelsDir">[] = [];
const key = (first: string, second: string, s0: number) => `${first}→${second}@${s0}`;

vi.mock("../lib/spread-edits.js", async (orig) => ({
  ...(await orig<typeof import("../lib/spread-edits.js")>()),
  computeSpreadEdits: (_p: ResolvedProject, spec: SpreadSpec) => {
    calls.push(spec);
    const plan = plans.get(key(spec.first, spec.second, spec.s0));
    if (!plan) throw new Error(`no plan for ${key(spec.first, spec.second, spec.s0)}`);
    if (plan instanceof Error) throw plan;
    return { edits: [], stats: { plan: { first: spec.first, second: spec.second, ...plan } } };
  },
  findSpreadSpacers: () => null,
}));
vi.mock("../lib/store/apply-edits.js", () => ({ applyEdits: (p: ResolvedProject) => p }));

const { applySpreadRows } = await import("../lib/spread-crosstalk-edits.js");
type Row = Parameters<typeof applySpreadRows>[1][number];

const P = {} as ResolvedProject;
const turnWay = { first: "don", second: "adam", d: 1 };
const otherWay = { first: "adam", second: "don", d: 0.5 };

beforeEach(() => {
  plans.clear();
  calls.length = 0;
});

describe("applySpreadRows", () => {
  it("a row straddling an applied spread's window is planned on its valid part [s0, floor)", () => {
    plans.set(key("don", "adam", 100), { pFirst: 101.5, pSecond: 98, d: 1 }); // floor → 98
    plans.set(key("don", "adam", 97), { pFirst: 97.8, pSecond: 96, d: 0.4 });
    const late: Row = { s0: asSeq(100), s1: asSeq(101), text: "late", offers: [turnWay] };
    const straddle: Row = { s0: asSeq(97), s1: asSeq(99), text: "straddle", offers: [turnWay] };
    const res = applySpreadRows(P, [straddle, late]);
    expect(res.applied.map((r) => r.text)).toEqual(["late", "straddle"]);
    expect(straddle.covered).toBeUndefined();
    const spec = calls.find((c) => c.s0 === 97)!;
    expect(spec.s1).toBe(98); // clipped at the floor, not 99
  });

  it("falls back to the next offer when the first throws at apply time, and records it", () => {
    plans.set(key("don", "adam", 10), new Error("no word anchor"));
    plans.set(key("adam", "don", 10), { pFirst: 11.2, pSecond: 9.5, d: 0.6 });
    const r: Row = { s0: asSeq(10), s1: asSeq(10.4), text: "x y", offers: [turnWay, otherWay] };
    const res = applySpreadRows(P, [r]);
    expect(res.applied).toEqual([r]);
    expect(r.applied).toMatchObject({ first: "adam", second: "don", d: 0.6 });
    expect(r.fallback).toMatch(/don→adam failed to apply \(no word anchor\); used adam→don/);
    expect(r.skip).toBeUndefined();
  });

  it("caps on the apply-time d, not the priced one", () => {
    plans.set(key("don", "adam", 10), { pFirst: 11, pSecond: 9, d: 4.3 }); // priced 1, pays 4.3
    const r: Row = { s0: asSeq(10), s1: asSeq(10.4), text: "x y", offers: [turnWay, otherWay], maxCost: 2 };
    const res = applySpreadRows(P, [r]);
    expect(res.applied).toEqual([]);
    expect(r.skipKind).toBe("capped");
    expect(r.skip).toMatch(/4\.3s at apply time \(> 2s cap\)/);
    expect(calls).toHaveLength(1); // the cap never swaps to the other direction
  });
});
