/** optimistic.test.ts — an edit shown before the server confirms it, and what a write came to
 *  (lib/fst/optimistic.ts, lib/fst/write-path.ts writeOutcome). */
import { describe, it, expect } from "vitest";
import { confirmVerdict, dropAction, editPath, undoPlanFor, type PathState } from "../lib/fst/optimistic.js";
import { writeOutcome } from "../lib/fst/write-path.js";
import type { LastWrite } from "../lib/fst/routes.js";

it("editPath: made here only when nothing stands in the way, and says what does", () => {
  const ok: PathState = { frozen: false, optimistic: { trim: true }, pending: false, loaded: true };
  const why = (more: Partial<PathState>, op = "trim") => { const p = editPath(op, { ...ok, ...more }); return "wait" in p ? p.wait : "local"; };
  expect([why({}), why({ frozen: true }), why({ pending: true }), why({ loaded: false }), why({}, "spread")])
    .toEqual(["local", "write-frozen", expect.stringMatching(/in flight/), expect.stringMatching(/no local doc/), expect.stringMatching(/disabled/)]);
});
it("undoPlanFor: a plan is for one head", () => {
  expect([undoPlanFor("p", 4, 4), undoPlanFor("p", 3, 4), undoPlanFor(null, 4, 4)]).toEqual([{ plan: "p" }, { wait: "plan is for an older head" }, { wait: expect.stringMatching(/^no plan/) as string }]);
});
it("confirmVerdict: the same hash, another, or nothing waiting", () => {
  const posted = { stage: "posting", localHash: "a" } as const;
  expect([confirmVerdict(posted, "a"), confirmVerdict(posted, "b"), confirmVerdict({ stage: "hashing" }, "a"), confirmVerdict(null, "a")]).toEqual(["match", "mismatch", "mismatch", "stale"]);
});
it("dropAction: a moved project resyncs; anything else takes the edit back", () => {
  expect([409, 422, 500, undefined].map((s) => dropAction(s))).toEqual([{ do: "resync" }, { do: "revert", diverged: true }, { do: "revert", diverged: false }, { do: "revert", diverged: false }]);
});

describe("writeOutcome", () => {
  const last = (op: string, ok: boolean, error?: string) => ({ op, ok, error }) as unknown as LastWrite;
  it("reads this write's answer, whatever its label carries", () => {
    expect(writeOutcome(last("spread:adam>don", true), "spread")).toHaveProperty("did");
    expect(writeOutcome(last("trim", false, "would overlap"), "trim")).toEqual({ refused: "would overlap" });
    expect(writeOutcome(last("revert:cut", false, "moved"), "undo")).toEqual({ refused: "moved" });
  });
  it("another client's refusal is not this write's", () => {
    expect(writeOutcome(last("cut", false, "no"), "trim")).toEqual({ unknown: true });
    expect(writeOutcome(undefined, "trim")).toEqual({ unknown: true });
  });
});
