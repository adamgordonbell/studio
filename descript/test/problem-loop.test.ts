/**
 * problem-loop.test.ts — `problems fix`'s plan and `problems show`'s recheck (lib/problem-loop.ts).
 */
import { describe, it, expect } from "vitest";
import { planFix, flagOptions, rowEdge, recheck, seenOf, knownBefore, type IdRow } from "../lib/problem-loop.js";

const row = (id: string, compTime: number, extra: Partial<IdRow> = {}): IdRow => ({ id, rule: "tau-cut-sound", message: `${id} message`, compTime, ...extra });
const move = { tauId: "t1", edge: "end" as const, toSrcTime: 12.3, by: 0.02, why: "in to the trough" };

describe("planFix", () => {
  it("applies the mechanical options, leaves the rest to read", () => {
    const rows = [
      row("a", 10, { moveEdge: move }),
      row("b", 20, { redact: true, mutes: [{ speaker: "don", s0: 1, s1: 1.4 }] }),
      row("c", 30, { seamGap: 0.2, seamEdge: "end", tauId: "t3" }),
      row("d", 40, { spreadOut: { first: "adam", second: "don", s0: 5, s1: 6, overlap: 0.3, d: 0.4 } }),
      row("e", 50, { tauId: "t5", cutEdge: "start" }),
      row("f", 60, { moveEdge: move, ignored: true }),
    ];
    const p = planFix(rows);
    expect(p.apply.map((a) => [a.id, a.flag])).toEqual([
      ["a", "--move-edge"],
      ["b", "--mute don"],
      ["c", "--close-seam"],
      ["d", "--spread adam-first"],
    ]);
    expect(p.skip.map((s) => s.id)).toEqual(["e"]);
  });
  it("a flag reads back as resolve's options", () => {
    expect(flagOptions("--mute don")).toEqual({ mute: "don" });
    expect(flagOptions("--move-edge")).toEqual({ "move-edge": "" });
    expect(flagOptions("--spread adam-first")).toEqual({ spread: "adam-first" });
  });
});

describe("rowEdge", () => {
  it("the row's ready move's edge, else its cut's", () => {
    expect(rowEdge(row("a", 1, { moveEdge: move, tauId: "t9", cutEdge: "start" }))).toEqual({ tauId: "t1", edge: "end" });
    expect(rowEdge(row("b", 1, { tauId: "t9", cutEdge: "start" }))).toEqual({ tauId: "t9", edge: "start" });
    expect(rowEdge(row("c", 1))).toBeUndefined();
  });
});

describe("recheck", () => {
  const known = new Set(["a", "near1"]);
  it("a row gone from the lint is fixed; a row near it that was never seen is NEW", () => {
    const out = recheck("a", 100, [row("near1", 98.5), row("x9", 101.2), row("far", 110)], known);
    expect(out[0]).toMatch(/^fixed: no row at this edge now/);
    expect(out.some((l) => /near\s+near1/.test(l))).toBe(true);
    expect(out.some((l) => /NEW\s+x9/.test(l))).toBe(true);
    expect(out.some((l) => /far/.test(l))).toBe(false);
    expect(out.at(-1)).toMatch(/the problem moved/);
  });
  it("a resolved row says so; nothing near says so", () => {
    expect(recheck("a", 100, [row("a", 100, { resolved: true })], known)).toEqual(["fixed: a is in the resolved log", "no other open row within 3 s of it"]);
  });
  it("with nothing remembered, nothing is called new", () => {
    expect(recheck("a", 100, [row("x9", 101)], new Set()).join("\n")).not.toMatch(/NEW/);
  });
});

describe("what a change made", () => {
  it("rows first seen after the changed row was last seen open are new", () => {
    const seen = {
      a: { ...seenOf(row("a", 100), undefined, 1000), last: 1000 },
      b: seenOf(row("b", 101), undefined, 500),
      c: seenOf(row("c", 102), undefined, 2000), // first seen after the change to a
    };
    expect([...knownBefore(seen, "a")].sort()).toEqual(["a", "b"]);
    // seen again resolved: first and last-open carry forward
    expect(seenOf(row("a", 100, { resolved: true }), seen.a, 3000)).toMatchObject({ first: 1000, last: 1000 });
  });
});
