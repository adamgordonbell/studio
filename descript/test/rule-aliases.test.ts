/**
 * rule-aliases.test.ts — a finding stored under a rule name that has since gone (an ignore, a
 * resolved row, a question, a remembered row) is still matched to the rule that replaced it
 * (lib/lint/rule-names.ts RETIRED).
 */
import { describe, expect, it } from "vitest";
import { asRef, asComp } from "../lib/clock-types.js";
import { dedupeFindings, type ResolvedEntry } from "../lib/fst/resolved.js";
import { isIgnored, type IgnoreEntry } from "../lib/fst/ignores.js";
import { rowKey } from "../lib/lint/finding-time.js";
import { spanClockOfRule } from "../lib/lint/finding-span.js";
import { currentRule, GONE_RULE_NAMES, RETIRED_RULE_NAMES, RULE_NAMES, type RuleName } from "../lib/lint/rule-names.js";
import { parseActionLog } from "../lib/fst/parse-action-log.js";
import { selectRules } from "../cli/lint-project.js";
import { allRules } from "../lib/lint/index.js";
import { stillThere, type IdRow } from "../lib/problem-loop.js";

const oldCut: IgnoreEntry = { rule: "tau-energy-cut", speaker: "don", s0: asRef(100), s1: asRef(100.4) };
const cut = (at: number) => ({ rule: "tau-cut-sound" as const, speaker: "don", s0: at - 0.02, s1: at + 0.02 });

describe.each(GONE_RULE_NAMES.map((n) => [n]))("%s, gone with nothing in its place", (gone) => {
  const [s0, s1] = [asRef(100), asRef(100.4)];

  it("a dismissal stored under it loads and hides no other rule's finding at that spot", () => {
    for (const rule of RULE_NAMES) expect(isIgnored([{ rule: gone, s0, s1 }], { rule, s0, s1 }), rule).toBe(false);
  });
  it("a History row stored under it is still read, and is its own", () => {
    const row = { rule: gone, s0, s1, op: "trim", at: "2026-01-01T00:00:00Z", message: "x" };
    expect(parseActionLog({ version: 1, resolved: [row] })).toEqual({ rows: [row], skipped: [] });
    expect(currentRule(gone as RuleName)).toBe(gone);
  });
  it("no run can ask for it", () => expect(selectRules(allRules, gone)).toEqual({ unknown: [gone] }));
});

describe("the names of rules that are gone", () => {
  it("each leads to a registered rule, which files on the clock its stored spans are on", () => {
    for (const old of RETIRED_RULE_NAMES) {
      const now = currentRule(old);
      expect(RULE_NAMES).toContain(now);
      expect(spanClockOfRule(old)).toBe(spanClockOfRule(now));
    }
    expect(currentRule("tau-filler")).toBe("tau-filler");
    expect(currentRule("mark-qa")).toBe("mark-qa");
  });

  it("an ignore stored under one still ignores, and Unignore on its History row still finds it", () => {
    expect(isIgnored([oldCut], cut(100.1))).toBe(true);
    expect(isIgnored([oldCut], { rule: "tau-cut-sound", speaker: "don", s0: 100, s1: 100.4 })).toBe(true);
  });

  it("two resolved rows of one finding, one under each name, are drawn once", () => {
    const at = "2026-01-01T00:00:00Z";
    const rows = [
      { ...oldCut, op: "redact", at, message: "loud cut" },
      { rule: "tau-cut-sound", speaker: "don", s0: asRef(100.08), s1: asRef(100.12), op: "trim", at, message: "cut through a sound" },
    ] as ResolvedEntry[];
    expect(dedupeFindings(rows)).toHaveLength(1);
  });

  it("a row remembered by what it said is the same row under the new name", () => {
    expect(rowKey({ rule: "tau-energy-cut", message: "0:10: x" })).toBe(rowKey({ rule: "tau-cut-sound", message: "0:10: x" }));
    const open = { id: "b", rule: "tau-cut-sound", message: "x", compTime: asComp(10) } as IdRow;
    expect(stillThere("tau-energy-cut", asComp(10.1), [open])?.id).toBe("b");
  });
});
