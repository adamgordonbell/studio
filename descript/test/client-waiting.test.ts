/** client-waiting.test.ts — what the badge beside the clock says (client/waiting.ts): count, sign and tone. */
import { expect, it } from "vitest";
import { badgeOf, type WaitingShown } from "../client/waiting.js";
import type { Kept } from "../lib/fst/outbox.js";

const kept = (when: number, project = "p"): Kept<unknown> => ({ id: `x:${when}`, page: "x", n: 1, tab: "t", order: 1, project, op: "cut", edit: {}, body: {}, touched: null, base: "a", left: "b", needs: [], says: { what: "cut", comp: "c" }, when, sent: false });
const shown = (o: Partial<WaitingShown>): WaitingShown => ({ line: { up: true, why: null }, waiting: [], held: [], notes: 0, unstored: false, project: "p", on: () => [], ...o });
const DOWN = { up: false, why: "the server does not answer" };
const said = (o: Partial<WaitingShown>, now = 10_000) => { const b = badgeOf(shown(o), now); return b && [b.text, b.tone]; };

it("says nothing while all is saved in good time", () => {
  expect(said({})).toBeNull();
  expect(said({ waiting: [kept(9_000)] })).toBeNull();
});
it("counts what is late, what waits with no line, and what must be decided", () => {
  expect(said({ waiting: [kept(1), kept(9_000)] })).toEqual(["⇡ 2", "blue"]);
  expect(said({ line: DOWN })).toEqual(["◌ offline", "orange"]);
  expect(said({ line: DOWN, waiting: [kept(9_999)], notes: 1 })).toEqual(["◌ offline · 2", "orange"]);
  expect(said({ held: [kept(1)] })).toEqual(["⚠ 1", "orange"]);
  expect(said({ held: [kept(1)], line: DOWN, waiting: [kept(2)] })).toEqual(["⚠ 1  ◌ offline · 1", "orange"]);
  expect(said({ unstored: true })).toEqual(["⚠ not stored", "orange"]);
});
it("says on hover why, and that some are of another project", () => {
  const title = badgeOf(shown({ line: DOWN, waiting: [kept(1, "q")] }), 10_000)?.title;
  expect(title).toContain("the server does not answer");
  expect(title).toContain("1 edit of another project");
});
