/** lint-reply.test.ts — which answers the panel takes for its rows (lib/fst/lint-reply.ts). */
import { describe, it, expect } from "vitest";
import { historyFailed, lintFailed, lintReply, type Asked } from "../lib/fst/lint-reply.js";

const asked = (more: Partial<Asked> = {}): Asked => ({ view: "p|A", n: 2, writing: false, hidden: new Set(["x"]), ...more });
const at = (n: number, view = "p|A") => ({ view, n });

describe("lintReply", () => {
  it("another composition's rows are not this one's, and an older answer does not replace a newer", () => {
    expect(lintReply(asked(), "p|B", at(1), new Set())).toEqual({ apply: false });
    expect(lintReply(asked(), "p|A", at(3), new Set())).toEqual({ apply: false });
  });
  it("a row hidden before the question comes back as the answer has it; one hidden since stays hidden", () => {
    expect(lintReply(asked(), "p|A", at(1), new Set(["x", "y"]))).toEqual({ apply: true, keep: ["y"] });
  });
  it("asked while an edit was unconfirmed: the answer is from before it, so nothing comes back yet", () => {
    expect(lintReply(asked({ writing: true }), "p|A", at(1), new Set(["x"]))).toEqual({ apply: true, keep: ["x"] });
  });
});

it("lintFailed keeps this composition's rows, clears another's, and says nothing for one left behind", () => {
  expect([lintFailed(asked(), "p|A", at(1)), lintFailed(asked(), "p|A", at(1, "p|B")), lintFailed(asked(), "p|B", at(1)), lintFailed(asked(), "p|A", at(3))]).toEqual(["stale", "clear", "drop", "drop"]);
});
it("historyFailed blames an old server only for a 404", () => {
  expect(historyFailed(404, "HTTP 404")).toMatch(/predates this view/);
  expect([historyFailed(500, "HTTP 500"), historyFailed(null, "Failed to fetch")]).toEqual(["history could not be loaded: HTTP 500", "history could not be loaded: Failed to fetch"]);
});
