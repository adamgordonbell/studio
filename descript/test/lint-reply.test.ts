/** lint-reply.test.ts — which answers the panel takes for its rows (lib/fst/lint-reply.ts). */
import { it, expect } from "vitest";
import { afterRowChange, historyFailed, lintFailed, lintReplies, type Asked } from "../lib/fst/lint-reply.js";

const asked = (): Asked => ({ view: "p|A", n: 2 });
const at = (n: number, view = "p|A") => ({ view, n });

it("another composition's rows are not this one's, and an older answer does not replace a newer", () => {
  expect([lintReplies(asked(), "p|A", at(1)), lintReplies(asked(), "p|B", at(1)), lintReplies(asked(), "p|A", at(3))]).toEqual([true, false, false]);
});

it("an answer asked for before a row was ignored does not bring it back; the one asked for after counts", () => {
  const shown = afterRowChange(2, at(1))!;
  expect([lintReplies(asked(), "p|A", shown), lintReplies({ view: "p|A", n: 3 }, "p|A", shown)]).toEqual([false, true]);
  expect(afterRowChange(2, at(2))).toBeNull(); // none on its way
});

it("lintFailed keeps this composition's rows, clears another's, and says nothing for one left behind", () => {
  expect([lintFailed(asked(), "p|A", at(1)), lintFailed(asked(), "p|A", at(1, "p|B")), lintFailed(asked(), "p|B", at(1)), lintFailed(asked(), "p|A", at(3))]).toEqual(["stale", "clear", "drop", "drop"]);
});
it("historyFailed blames an old server only for a 404", () => {
  expect(historyFailed(404, "HTTP 404")).toMatch(/predates this view/);
  expect([historyFailed(500, "HTTP 500"), historyFailed(null, "Failed to fetch")]).toEqual(["history could not be loaded: HTTP 500", "history could not be loaded: Failed to fetch"]);
});
