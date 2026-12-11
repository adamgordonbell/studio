import { describe, it, expect } from "vitest";
import { validateDraft, formatDraftViolations, DRAFT_RULES } from "../lib/build/validate-draft";

describe("validateDraft", () => {
  describe("clean drafts pass", () => {
    it("accepts a normal draft with headings and speaker turns on their own lines", () => {
      const md = [
        "# Cold Open",
        "",
        "> Adam: So here's the thing about change failure rate.",
        "",
        "> Don: Wait, back up. What is it?",
        "",
        "Narration line with no speaker.",
        "",
        "## Act One",
        "",
        "> Adam: It's the percentage of deploys that fail.",
      ].join("\n");
      expect(validateDraft(md)).toEqual([]);
    });

    it("does not flag a trailing stylistic ellipsis or a single turn per line", () => {
      const md = "> Adam: I trailed off…\n\n> Don: and then I picked it back up.";
      expect(validateDraft(md)).toEqual([]);
    });
  });

  describe("rule: criticmarkup", () => {
    it.each([
      ["deletion", "> Adam: The {--old deleted--} text here."],
      ["insertion", "> Adam: The {++inserted++} text here."],
      ["substitution", "> Adam: The {~~old~>new~~} text here."],
      ["highlight", "> Adam: The {==highlighted==} text here."],
      ["comment", "> Adam: The text {>>is this right?<<} here."],
      ["attribute tail", '> Adam: The text here. {id="s1" by="user" at="2026-07-21"}'],
    ])("flags %s markers", (_label, line) => {
      const violations = validateDraft(line);
      expect(violations).toHaveLength(1);
      expect(violations[0].rule).toBe("criticmarkup");
      expect(violations[0].line).toBe(1);
    });

    it("reports the correct line number in a multi-line draft", () => {
      const md = ["# Title", "", "> Adam: clean line", "> Don: this {--has a deletion--} in it"].join("\n");
      const violations = validateDraft(md).filter((v) => v.rule === "criticmarkup");
      expect(violations).toHaveLength(1);
      expect(violations[0].line).toBe(4);
    });
  });

  describe("rule: collapsed-heading", () => {
    it("flags a heading line that also carries a speaker turn", () => {
      const md = "# Cold Open ## Intro > Adam: hello there";
      const violations = validateDraft(md);
      expect(violations.some((v) => v.rule === "collapsed-heading")).toBe(true);
    });

    it("does not flag a plain heading", () => {
      expect(validateDraft("# Just A Heading")).toEqual([]);
    });
  });

  describe("rule: collapsed-turns", () => {
    it("flags a single line with two or more speaker turns (the ep123 cold open)", () => {
      const collapsed =
        "# Cold Open ## Intro > Adam: line one > Don: line two > Adam: line three > Don: line four";
      const violations = validateDraft(collapsed);
      // The collapsed cold open trips both the heading rule and the multi-turn rule.
      expect(violations.some((v) => v.rule === "collapsed-turns")).toBe(true);
      const turns = violations.find((v) => v.rule === "collapsed-turns");
      expect(turns?.line).toBe(1);
    });

    it("does not flag two turns spread across two lines", () => {
      const md = "> Adam: line one\n> Don: line two";
      expect(validateDraft(md).some((v) => v.rule === "collapsed-turns")).toBe(false);
    });
  });

  describe("output", () => {
    it("sorts violations by line number", () => {
      const md = ["> Don: {--bad--} line", "", "> Adam: a > Don: b > Adam: c"].join("\n");
      const violations = validateDraft(md);
      const linesAsc = violations.map((v) => v.line);
      expect(linesAsc).toEqual([...linesAsc].sort((a, b) => a - b));
    });

    it("formatDraftViolations produces a readable summary naming the draft", () => {
      const violations = validateDraft("> Adam: {--x--} y");
      const out = formatDraftViolations(violations, "/tmp/draft.md");
      expect(out).toContain("Draft validation failed");
      expect(out).toContain("/tmp/draft.md");
      expect(out).toContain("criticmarkup");
      expect(out).toContain("1 problem found");
    });
  });

  it("exposes rules as a named array so future checks slot in", () => {
    expect(DRAFT_RULES.map((r) => r.name)).toEqual([
      "criticmarkup",
      "collapsed-heading",
      "collapsed-turns",
    ]);
  });
});
