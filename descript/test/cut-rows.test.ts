/**
 * cut-rows.test.ts — findings at one cut as one row (lib/fst/cut-rows.ts), and what that row offers.
 */
import { describe, it, expect } from "vitest";
import { headed, joinCuts, movesOf, reasons } from "../lib/fst/cut-rows.js";
import { rowOffer } from "../lib/fst/row-offer.js";
import { rowCommand } from "../lib/fst/row-command.js";
import { rowModel } from "../lib/fst/row-model.js";
import { PANEL } from "../lib/fst/row-policy.js";
import type { ClipLike } from "../lib/fst/sped-clips.js";
import type { LintRow } from "../lib/fst/routes.js";

const row = (rule: string, compTime: number | null, more: object = {}): LintRow =>
  ({ rule, message: `0:10: ${rule}`, said: rule, speaker: "adam", srcStart: 1, srcEnd: 2, spanClock: "seq", tier: "check", compTime, ...more }) as unknown as LintRow;
const move = (edge: "start" | "end", toSrcTime: number) => ({ moveEdge: { tauId: edge === "end" ? "a" : "b", edge, toSrcTime, by: 0.1, why: `${edge} to ${toSrcTime}` } });
const told = (rows: LintRow[]) => joinCuts(rows).map((r) => reasons(r).map((x) => x.rule.replace("tau-", "")).join("+"));
const clips: ClipLike[] = [
  { type: "kept", tauId: "a", sourceId: "R", sourceStart: 0, sourceEnd: 5, outStart: 0, outEnd: 5 },
  { type: "kept", tauId: "b", sourceId: "R", sourceStart: 6, sourceEnd: 9, outStart: 5, outEnd: 8 },
] as ClipLike[];

describe("joinCuts", () => {
  it("one row per cut, the sound at the edge first; a cut with one finding, and every other rule, stay as they were", () => {
    const rows = [row("tau-suspect-seam", 10), row("tau-filler", 10), row("tau-cut-sound", 10.001), row("tau-tight-seam", 10), row("tau-suspect-seam", 11), row("tau-cut-sound", null)];
    expect(told(rows)).toEqual(["cut-sound+suspect-seam+tight-seam", "filler", "suspect-seam", "cut-sound"]);
    expect(joinCuts(rows)[2], "a join with clean edges is its own row").toBe(rows[4]);
  });
  it("a dismissed finding leaves the open one listed; both dismissed are one row; a resolved one is a record", () => {
    const [cut, seam] = [row("tau-cut-sound", 10), row("tau-suspect-seam", 10)];
    const off = (r: LintRow): LintRow => ({ ...r, ignored: true }) as LintRow;
    expect(told([off(cut), seam])).toEqual(["cut-sound", "suspect-seam"]);
    expect(told([off(cut), off(seam)])).toEqual(["cut-sound+suspect-seam"]);
    expect(told([{ ...cut, resolved: true } as LintRow, seam])).toEqual(["cut-sound", "suspect-seam"]);
  });
  it("is as urgent as its most urgent finding, and any of them can be put at its head", () => {
    const [joined] = joinCuts([row("tau-cut-sound", 10), row("tau-suspect-seam", 10, { tier: "fix" })]);
    expect(joined.tier).toBe("fix");
    const other = headed(joined, (r) => r.rule === "tau-suspect-seam");
    expect(other && reasons(other).map((r) => r.rule)).toEqual(["tau-suspect-seam", "tau-cut-sound"]);
  });
});

describe("what a joined row offers", () => {
  const joined = (cut: object, seam: object) => joinCuts([row("tau-cut-sound", 10, cut), row("tau-suspect-seam", 10, seam)])[0];
  const offer = (r: LintRow) => rowOffer(r, true, PANEL);

  it("two different moves are both there, each writes its own, and neither is the key's", () => {
    const o = offer(joined(move("end", 5.2), move("start", 5.8)));
    expect(o.main).toBeNull();
    const wrote = o.actions.map((a) => rowCommand((a.of ?? row("x", 1)) as LintRow, a, clips, "c", PANEL));
    expect(o.actions.map((a) => a.of?.rule)).toEqual([undefined, "tau-suspect-seam"]);
    expect(wrote[1]).toMatchObject({ write: "trim", body: { tauId: "b", edge: "start", toSrcTime: 5.8 } });
  });
  it("both edges on a sound: a move for each, and the key makes the first", () => {
    const [r] = joinCuts([row("tau-cut-sound", 10, move("end", 5.2)), row("tau-cut-sound", 10, move("start", 5.8))]);
    expect(offer(r)).toMatchObject({ actions: [{ kind: "move-edge" }, { kind: "move-edge" }], main: { kind: "move-edge" } });
  });
  it("the same move twice is one, and the key makes it", () => {
    const r = joined(move("end", 5.2), move("end", 5.202));
    expect(movesOf(r)).toHaveLength(1);
    expect(offer(r)).toMatchObject({ actions: [{ kind: "move-edge" }], main: { kind: "move-edge" } });
  });
  it("closing the seam comes first, and once, where both edges offer it", () => {
    const close = (seamEdge: string) => ({ tauId: seamEdge === "end" ? "a" : "b", seamGap: 0.2, seamEdge, seamFrom: 5, seamTo: 5.2 });
    const [r] = joinCuts([row("tau-suspect-seam", 10, move("start", 5.8)), row("tau-cut-sound", 10, close("end")), row("tau-cut-sound", 10, close("start"))]);
    expect(offer(r)).toMatchObject({ actions: [{ kind: "close-seam" }, { kind: "move-edge" }], main: { kind: "close-seam" } });
  });
  it("shows a tag for each reason, with its words on the hover", () => {
    const r = joined({}, move("start", 5.8));
    const m = rowModel(r, offer(r), { edit: true, sped: false, recheck: false, at: 10, qSet: "", words: new Set() });
    expect(m.tags.map((t) => [t.text, t.title])).toEqual([["cut-sound", "tau-cut-sound"], ["no-breath", "tau-suspect-seam"]]);
    expect(m.data).toMatchObject({ rule: "tau-cut-sound", also: "tau-suspect-seam" });
  });
});
