/**
 * rule-payloads.test.ts — the payload map covers exactly the rule names.
 *
 * These are type assertions: tsc (`npm run check`) fails on them, vitest only runs them.
 * test/rule-names holds the name list to the registry, so together every registered rule
 * has a payload entry.
 */

import { describe, it, expectTypeOf } from "vitest";
import type { RulePayloads } from "../lib/lint/payloads.js";
import type { RuleName } from "../lib/lint/rule-names.js";
import type { Issue, Rule } from "../lib/lint/types.js";
import type { TauEnergyCutPayload } from "../lib/lint/rules/tau-energy-cut.js";
import type { allRules } from "../lib/lint/index.js";

describe("rule payloads", () => {
  it("every rule name has a payload entry, and nothing else does", () => {
    expectTypeOf<keyof RulePayloads>().toEqualTypeOf<RuleName>();
  });

  it("narrowing an issue on its rule types its data", () => {
    expectTypeOf<Extract<Issue, { rule: "tau-energy-cut" }>["data"]>().toEqualTypeOf<TauEnergyCutPayload>();
    expectTypeOf<Issue<"seq-text-unpairable">["data"]>().toEqualTypeOf<undefined>();
  });

  it("a rule's fix receives its own rule's issues", () => {
    expectTypeOf<Parameters<NonNullable<Rule<"tau-energy-cut">["fix"]>>[1]>().toEqualTypeOf<Issue<"tau-energy-cut">[]>();
    expectTypeOf<(typeof allRules)[number]>().toEqualTypeOf<Rule>();
  });
});
