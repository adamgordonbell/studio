import { describe, it, expect } from "vitest";
import { validateDraft, formatDraftViolations, DRAFT_RULES, draftWarnings, formatDraftWarnings } from "../lib/build/validate-draft";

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

  describe("rule: unlabelled-quote", () => {
    it("flags a `> text` line with no speaker label, by line", () => {
      const md = [
        "> Adam: The first rule is this:", // 1
        ">", // 2: a bare `>` is a paragraph break
        "> never skip the count.", // 3
        "", // 4
        "> so he said: go away.", // 5: not a label
        "", // 6
        "> One Two Three Four: no.", // 7: four words is not a name
        "", // 8
        "~~> struck, and still no label~~", // 9
      ].join("\n");
      const hits = validateDraft(md).filter((v) => v.rule === "unlabelled-quote");
      expect(hits.map((v) => v.line)).toEqual([3, 5, 7, 9]);
      expect(hits[0].excerpt).toBe("> never skip the count.");
      expect(hits[0].hint).toMatch(/no speaker label/);
    });

    it("accepts every label the parser reads, struck lines, and quotes inside comments", () => {
      const md = [
        "> adam: one",
        ">Adam:two",
        ">> Adam: three",
        "> Adam Bell: four",
        "> Adam and Don: five",
        "> **Adam:** six",
        "~~> Adam: seven~~",
        "<!-- cut: > no label in here",
        "> nor here -->",
        "Narration with a > in it.",
      ].join("\n\n");
      expect(validateDraft(md)).toEqual([]);
    });
  });

  describe("rule: struck-heading", () => {
    it("flags a heading struck out whole, by line", () => {
      const md = ["~~# Intro~~", "", "~~Struck narration.~~", "", "  ~~ ## Part (A)~~", "", "# Kept", "", "> Sam: Hello."].join("\n");
      const hits = validateDraft(md).filter((v) => v.rule === "struck-heading");
      expect(hits.map((v) => v.line)).toEqual([1, 5]);
      expect(hits[0].excerpt).toBe("~~# Intro~~");
      expect(hits[0].hint).toMatch(/delete the line/);
    });

    it("leaves struck text in a heading, struck narration, `#` inside a strike, and comments", () => {
      const md = [
        "# A ~~struck~~ word",
        "~~Narration, all struck.~~",
        "~~#1 on the list~~",
        "> Sam: ~~# not a heading~~",
        "<!-- ~~# Intro~~ -->",
      ].join("\n\n");
      expect(validateDraft(md)).toEqual([]);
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
      "unlabelled-quote",
      "struck-heading",
      "heading-no-space",
      "heading-too-deep",
      "indented-tape",
      "list-line",
      "empty-label",
      "strike-across-lines",
      "strike-unpaired",
      "comment-joins-lines",
    ]);
  });
});

describe("draftWarnings: whole-line-struck", () => {
  const draft = "# Intro\n\n~~> Guest: Read out already.~~\n\n~~Narration read out.~~\n\n> Guest: I went ~~to the store~~ home.\n";

  it("warns on a line struck out whole and does not block the build", () => {
    expect(validateDraft(draft)).toEqual([]);
    expect(draftWarnings(draft).map((w) => [w.line, w.rule])).toEqual([[3, "whole-line-struck"], [5, "whole-line-struck"]]);
  });

  it("points at the unstrike command", () => {
    expect(formatDraftWarnings(draftWarnings(draft), "draft3.md")).toContain("studio draft unstrike draft3.md");
    expect(formatDraftWarnings([], "draft3.md")).toBe("");
  });
});
