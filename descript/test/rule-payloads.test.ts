/**
 * rule-payloads.test.ts — the payload map covers exactly the rule names.
 *
 * These are type assertions: tsc (`npm run check`) fails on them, vitest only runs them.
 * test/rule-names holds the name list to the registry, so together every registered rule
 * has a payload entry.
 */

import { describe, it, expectTypeOf } from "vitest";
import type { RulePayloads } from "../lib/lint/payloads.js";
import type { LiveRule } from "../lib/lint/rule-names.js";
import type { Issue, Repair, Rule } from "../lib/lint/types.js";
import type { TauCutSoundPayload } from "../lib/lint/rules/tau-cut-sound.js";
import type { allRules } from "../lib/lint/index.js";

describe("rule payloads", () => {
  it("every rule name has a payload entry, and nothing else does", () => {
    expectTypeOf<keyof RulePayloads>().toEqualTypeOf<LiveRule>();
  });

  it("narrowing an issue on its rule types its data", () => {
    expectTypeOf<Extract<Issue, { rule: "tau-cut-sound" }>["data"]>().toEqualTypeOf<TauCutSoundPayload>();
    expectTypeOf<Issue<"seq-text-unpairable">["data"]>().toEqualTypeOf<undefined>();
  });

  it("a rule's repair receives its own rule's issues", () => {
    expectTypeOf<Parameters<Repair<"tau-text-drift">["edits"]>[1]>().toEqualTypeOf<readonly Issue<"tau-text-drift">[]>();
    expectTypeOf<(typeof allRules)[number]>().toEqualTypeOf<Rule>();
  });
});
