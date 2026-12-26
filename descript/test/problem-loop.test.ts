/**
 * problem-loop.test.ts — `problems fix`'s plan and `problems show`'s recheck (lib/problem-loop.ts).
 */
import { describe, it, expect } from "vitest";
import { asComp, asRef, asSeq, asTrack } from "../lib/clock-types.js";
import { asTrackName } from "../lib/id-types.js";
import { CLI } from "../lib/fst/row-policy.js";
import { noRow, planFix, rowEdge, severalRows, withIds, recheck, seenOf, knownBefore, knownOf, stillThere, type IdRow } from "../lib/problem-loop.js";

const row = (id: string, compTime: number, extra: Partial<IdRow> = {}): IdRow =>
  ({ id, rule: "tau-cut-sound", message: `${id} message`, compTime: asComp(compTime), ...extra }) as IdRow;
const move = { tauId: "t1", edge: "end" as const, toSrcTime: asRef(12.3), by: 0.02, why: "in to the trough" };

describe("planFix", () => {
  it("applies the mechanical options, leaves the rest to read", () => {
    const rows = [
      row("a", 10, { moveEdge: move }),
      row("b", 20, { redact: true, mutes: [{ speaker: asTrackName("don"), s0: asTrack(1), s1: asTrack(1.4) }] }),
      row("c", 30, { seamGap: 0.2, seamEdge: "end", tauId: "t3" }),
      row("d", 40, { spreadOut: { first: "adam", second: "don", s0: asSeq(5), s1: asSeq(6), overlap: 0.3, d: 0.4 } }),
      row("e", 50, { tauId: "t5", cutEdge: "start" }),
      row("f", 60, { moveEdge: move, ignored: true }),
    ];
    const p = planFix(rows, CLI, []);
    expect(p.apply.map((a) => [a.id, a.flag])).toEqual([
      ["a", "--move-edge"],
      ["b", "--mute don"],
      ["c", "--close-seam"],
      ["d", "--spread adam-first"],
    ]);
    expect(p.skip.map((s) => s.id)).toEqual(["e"]);
  });
  it("does not close a seam that brings a removed word back: another fix of the cut, or the reader's to say", () => {
    const seam = { seamGap: 0.24, seamEdge: "end" as const, tauId: "t1", seamWords: "of," };
    const p = planFix([row("a", 10, seam), row("b", 20, { ...seam, moveEdge: move })], CLI, []);
    expect(p.skip).toEqual([{ id: "a", why: expect.stringMatching(/--close-seam.*“of,”/) as string }]);
    expect(p.apply.map((a) => [a.id, a.flag])).toEqual([["b", "--move-edge"]]);
  });
  it("carries each option as resolve reads it", () => {
    const mutes = (speaker: string) => [{ speaker: asTrackName(speaker), s0: asTrack(1), s1: asTrack(1.4) }];
    const { apply } = planFix([row("a", 10, { moveEdge: move }), row("b", 20, { redact: true, mutes: mutes("Host narration") })], CLI, []);
    expect(apply.map((x) => [x.flag, x.option])).toEqual([["--move-edge", { "move-edge": "" }], ['--mute "Host narration"', { mute: "Host narration" }]]);
  });
});

describe("the ids of a finding heard more than once", () => {
  const heard = (...clips: string[]) => clips.map((tauId, i) => row("", 10 * (i + 1), { tauId }));
  const ids = (rows: IdRow[], seen: string[] = []) => withIds(rows, () => "abcde", severalRows(rows, () => "abcde", seen), (r) => r.tauId).map((r) => r.id);
  it("each keeps its own when another is resolved, down to the last", () => {
    const [a, b, c] = ids(heard("t1", "t2", "t3"));
    expect(new Set([a, b, c]).size).toBe(3);
    expect(ids(heard("t2", "t3"), [a, b, c])).toEqual([b, c]);
    expect(ids(heard("t3"), [a, b, c])).toEqual([c]);
  });
  it("one that is heard once is called by the finding alone, which names none of several", () => {
    expect(ids(heard("t1"))).toEqual(["abcde"]);
    const rows = heard("t1", "t2").map((r, i) => ({ ...r, id: ids(heard("t1", "t2"))[i] }));
    expect(noRow("abcde", rows)).toMatch(/^abcde is 2 rows by now, one for each clip that plays it: abcde-/);
    expect(noRow("fffff", rows)).toBe("no row fffff");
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
    const out = recheck("a", asComp(100), [row("near1", 98.5), row("x9", 101.2), row("far", 110)], known);
    expect(out[0]).toMatch(/^fixed: no row at this edge now/);
    expect(out.some((l) => /near\s+near1/.test(l))).toBe(true);
    expect(out.some((l) => /NEW\s+x9/.test(l))).toBe(true);
    expect(out.some((l) => /far/.test(l))).toBe(false);
    expect(out.at(-1)).toMatch(/the problem moved/);
  });
  it("a resolved row says so; nothing near says so", () => {
    expect(recheck("a", asComp(100), [row("a", 100, { resolved: true })], known)).toEqual(["fixed: a is in the resolved log", "no other open row within 3 s of it"]);
  });
  it("a same-rule row left at the spot is the problem still there, not a fix", () => {
    const out = recheck("a", asComp(100), [row("a", 100, { resolved: true }), row("a2", 100.02)], known);
    expect(out[0]).toMatch(/^NOT fixed: a2 is the same problem at this spot now/);
    expect(out.some((l) => /NEW\s+a2|near\s+a2/.test(l))).toBe(false);
    // gone from the lint: the rule comes from what was remembered
    expect(recheck("a", asComp(100), [row("a2", 99.9)], known, "tau-cut-sound")[0]).toMatch(/^NOT fixed/);
    // another rule there is a neighbour, not the same problem
    expect(recheck("a", asComp(100), [row("b", 100.1, { rule: "tau-filler" })], known, "tau-cut-sound")[0]).toMatch(/^fixed/);
  });
  it("a row whose id moved but says what a seen row said is not NEW", () => {
    const seen = { info1: seenOf(row("info1", 101, { rule: "alignment-suspect-gap", message: "129:39 gap" }), undefined, 1) };
    const out = recheck("a", asComp(100), [row("info2", 101.2, { rule: "alignment-suspect-gap", message: "129:39 gap" })], knownOf(Object.entries(seen)), "tau-cut-sound");
    expect(out.join("\n")).not.toMatch(/NEW/);
  });
  it("stillThere finds only an open row of the same rule within the spot", () => {
    const all = [row("x", 100.5), row("y", 100.1, { ignored: true }), row("z", 100.2)];
    expect(stillThere("tau-cut-sound", asComp(100), all)?.id).toBe("z");
    expect(stillThere("tau-cut-sound", null, all)).toBeUndefined();
  });
  it("with nothing remembered, nothing is called new", () => {
    expect(recheck("a", asComp(100), [row("x9", 101)], new Set()).join("\n")).not.toMatch(/NEW/);
  });
});

describe("what a change made", () => {
  it("rows first seen after the changed row was last seen open are new", () => {
    const seen = {
      a: { ...seenOf(row("a", 100), undefined, 1000), last: 1000 },
      b: seenOf(row("b", 101), undefined, 500),
      c: seenOf(row("c", 102), undefined, 2000), // first seen after the change to a
    };
    expect([...knownBefore(seen, "a")].filter((k) => !k.includes("|")).sort()).toEqual(["a", "b"]);
    // seen again resolved: first and last-open carry forward
    expect(seenOf(row("a", 100, { resolved: true }), seen.a, 3000)).toMatchObject({ first: 1000, last: 1000 });
  });
});
