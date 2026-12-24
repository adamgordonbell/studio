/**
 * finding-delta.test.ts — what an edit did to the findings (lib/fst/delta.ts), and what a receipt says of it.
 */
import { describe, expect, it } from "vitest";
import { asComp, type CompT } from "../lib/clock-types.js";
import { delta, knownRow } from "../lib/fst/delta.js";
import { sameFinding, type FindingProbe } from "../lib/fst/finding-id.js";
import { isIgnored } from "../lib/fst/ignores.js";
import { rowsAfter, type IdRow } from "../lib/problem-loop.js";

const cut = (id: string, at: number, cutEdge: "start" | "end" | undefined, more: Partial<IdRow> = {}): IdRow =>
  ({ id, rule: "tau-cut-sound", speaker: "adam", srcStart: at, srcEnd: at, spanClock: "track", compTime: asComp(at), cutEdge, message: id, ...more }) as IdRow;
const about = (id: string, what: string): IdRow => ({ id, rule: "tau-suspect-gap", about: what, message: id, compTime: asComp(1) }) as IdRow;
const ids = (d: ReturnType<typeof delta<IdRow>>) => ({ gone: d.gone.map((r) => r.id), still: d.still.map((s) => [s.was.id, s.now.id]), made: d.made.map((r) => r.id) });

describe("delta", () => {
  it("sorts the findings into gone, still there and made", () => {
    const before = [cut("a", 10, "end"), cut("b", 20, "end"), about("c", "clip 1"), about("d", "clip 2")];
    const after = [cut("b2", 20.02, "end"), about("d2", "clip 2"), about("e", "clip 3"), cut("f", 30, "end")];
    expect(ids(delta(before, after, knownRow))).toEqual({ gone: ["a", "c"], still: [["b", "b2"], ["d", "d2"]], made: ["e", "f"] });
  });
  it("the same findings: nothing gone, nothing made, whichever way round", () => {
    const list = [cut("a", 10, "start"), cut("b", 10.03, "end"), about("c", "clip 1")];
    for (const other of [list, [...list].reverse()]) expect(delta(list, other, knownRow)).toMatchObject({ gone: [], made: [] });
  });
  it("tells the two edges of a very short clip apart", () => {
    const [start, end] = [cut("start", 10, "start"), cut("end", 10.033, "end")];
    expect(ids(delta([start, end], [end], knownRow))).toEqual({ gone: ["start"], still: [["end", "end"]], made: [] });
  });
  it("does not take a finding of another composition for it", () => {
    const row = cut("a", 10, "end");
    const [here, there] = ["one", "two"].map((comp) => ({ row, comp }));
    expect(delta([here, there], [there], (x) => ({ ...knownRow(x.row), comp: x.comp })).gone).toEqual([here]);
  });
});

describe("a dismissal of a sound at one edge", () => {
  const probe = (at: number, cutEdge?: "start" | "end"): FindingProbe => ({ rule: "tau-cut-sound", speaker: "adam", s0: at, s1: at, cutEdge });
  it("leaves the other edge's row open", () => {
    expect(sameFinding(probe(10, "start"), probe(10.033, "end"))).toBe(false);
    expect(sameFinding(probe(10, "start"), probe(10.033, "start"))).toBe(true);
  });
  it("made before edges were recorded holds for either", () => {
    const old = [probe(10)] as unknown as Parameters<typeof isIgnored>[0];
    expect((["start", "end"] as const).map((e) => isIgnored(old, probe(10.033, e)))).toEqual([true, true]);
  });
});

describe("rowsAfter: what a receipt says of the rows", () => {
  const at = (t: number | null) => () => Promise.resolve(t as CompT | null);
  const said = async (before: IdRow[], after: IdRow[], asked: IdRow[], spot: number | null = null) => {
    const r = await rowsAfter(before, after, asked, at(spot));
    return { asked: r.asked.map((s) => [s.row.id, s.state, s.now?.id]), made: r.made.map((x) => x.id), cleared: r.cleared.map((x) => x.id), open: r.open };
  };
  const [a, b] = [cut("a", 10, "end"), cut("b", 50, "end")];
  it("the row asked for is gone, another it cleared, one it made", async () => {
    expect(await said([a, b], [cut("n", 90, "end")], [a], 10)).toEqual({ asked: [["a", "fixed", undefined]], made: ["n"], cleared: ["b"], open: 1 });
  });
  it("a new row of the rule at the spot is the problem moved, asked for or not", async () => {
    const moved = cut("a2", 10.2, "end");
    expect(await said([a], [moved], [a], 10)).toEqual({ asked: [["a", "not fixed", "a2"]], made: [], cleared: [], open: 1 });
    expect((await said([a], [moved], [], 10)).asked).toEqual([["a", "not fixed", "a2"]]);
  });
  it("a row that was at the spot all along is not", async () => {
    const face = cut("face", 10.1, "start");
    expect(await said([a, face], [face], [a], 10)).toEqual({ asked: [["a", "fixed", undefined]], made: [], cleared: [], open: 1 });
  });
  it("one dismissed is ignored; one no longer dismissed is open again", async () => {
    const ignored = cut("a", 10, "end", { ignored: true });
    expect((await said([a], [ignored], [a])).asked).toEqual([["a", "ignored", undefined]]);
    expect((await said([ignored], [a], [ignored])).asked).toEqual([["a", "open again", "a"]]);
  });
});
