import { describe, it, expect } from "vitest";
import { allRules } from "../lib/lint/index.js";
import { GONE_RULE_NAMES, RULE_NAMES, RETIRED_RULE_NAMES, isRuleName } from "../lib/lint/rule-names.js";

describe("rule names", () => {
  it("the name list is exactly the registered rules", () => {
    expect([...RULE_NAMES].sort()).toEqual(allRules.map((r) => r.name).sort());
  });
  it("a retired name is registered by no rule, and still read from storage", () => {
    for (const n of [...RETIRED_RULE_NAMES, ...GONE_RULE_NAMES]) {
      expect(allRules.map((r) => r.name)).not.toContain(n);
      expect(isRuleName(n)).toBe(true);
    }
  });
  it("names from outside are checked, not trusted", () => {
    expect(isRuleName("tau-filler")).toBe(true);
    expect(isRuleName("tau-fillers")).toBe(false);
    expect(isRuleName(undefined)).toBe(false);
  });
});
