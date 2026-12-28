/**
 * outbox-exact.test.ts — the random walks of test/outbox.test.ts, many more of them, and over a Descript that
 * gives a document back with its keys in another order. `OUTBOX_SEEDS=10` runs ten times as many.
 */
import { expect, it } from "vitest";
import { smallProjects } from "./commands-harness.js";
import { walks } from "./outbox-walk.js";

const TIMES = Number(process.env.OUTBOX_SEEDS ?? 1);
const docs = smallProjects().filter(([name]) => !name.startsWith("twins"));

it("alone: the document is the one the same edits leave online", async () => {
  const t = await walks(docs, 90 * TIMES, { foreign: false });
  expect(t.wrong).toEqual([]);
  expect(t.held).toBeLessThanOrEqual(t.saved / 100); // see `laws`: asked about, though nobody else was there
});
it("alone, each load with its keys in another order: heard the same", async () => {
  expect((await walks(docs, 70 * TIMES, { foreign: false, otherKeys: true })).wrong).toEqual([]);
});
it("with others: each edit is in the document or held, and none is gone", async () => {
  expect((await walks(docs, 90 * TIMES, { foreign: true })).wrong).toEqual([]);
  expect((await walks(docs, 40 * TIMES, { foreign: true, otherKeys: true })).wrong).toEqual([]);
});
