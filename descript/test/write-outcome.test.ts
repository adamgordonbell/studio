/** write-outcome.test.ts — what a write came to, read from the server's `last` (lib/fst/write-path.ts writeOutcome). */
import { expect, it } from "vitest";
import { writeOutcome } from "../lib/fst/write-path.js";
import type { LastWrite } from "../lib/fst/routes.js";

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
