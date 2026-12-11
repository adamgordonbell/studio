import { describe, it, expect } from "vitest";
import { allRules } from "../lib/lint/index.js";
import { RULE_NAMES, isRuleName } from "../lib/lint/rule-names.js";

describe("rule names", () => {
  it("the name list is exactly the registered rules", () => {
    expect([...RULE_NAMES].sort()).toEqual(allRules.map((r) => r.name).sort());
  });
  it("names from outside are checked, not trusted", () => {
    expect(isRuleName("tau-filler")).toBe(true);
    expect(isRuleName("tau-fillers")).toBe(false);
    expect(isRuleName(undefined)).toBe(false);
  });
});
