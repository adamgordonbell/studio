/** The legal check (lib/episode/legal-cut.ts) and what `descript pull` does with its verdict. */
import { describe, it, expect } from "vitest";
import { legalCut, pullDecision } from "../lib/episode/legal-cut.js";
import { oneSource, type Sources } from "../lib/episode/sources.js";

const TALK = "> Sam: We bought the machine in March, I think. It ran hot\n\n> Kim: It ran hot all summer\n\n> Sam: Nobody fixed it\n";
const BARE = "He leans, wait. He leaned on her in their one-on-ones. Senior level things\n\nShe waits for him to lose interest, but he doesn't\n";
const two: Sources<string> = [...oneSource(TALK), { transcript: BARE, unlabelled: true }];
const cut = (draft: string, sources = two, said?: number[]) => legalCut(draft, sources, said);

describe("legalCut: one rule for every sequence", () => {
  it.each([
    ["a line of each", "> Sam: We bought the machine\n\nHe leaned on her\n"],
    ["across the file's paragraph break, and across the other speaker's line", "Senior level things She waits for him\n\n> Sam: It ran hot Nobody fixed it\n"],
    ["words left out, and pieces in another order than the recording's", "> Sam: Nobody fixed it ... We bought the machine\n\nbut he doesn't ... He leaned on her\n"],
  ])("%s: legal, as written", (_, draft) => {
    expect(cut(draft)).toMatchObject({ ok: true, bad: [], differs: [] });
  });

  it("punctuation and capitals do not fail a line of either: they are listed", () => {
    const v = cut("> Sam: we bought the machine in March I think\n\nHe leaned on her in their one-on-ones, senior level things.\n");
    expect(v).toMatchObject({ ok: true, bad: [], differs: [expect.stringContaining("line 1"), expect.stringContaining("line 3")] });
  });

  it.each([
    ["words not said", "> Sam: We sold the machine\n", /line 1 "We sold the machine" — not said in a row/],
    ["the same of a bare line", "He leaned heavily on her\n", /line 1 "He leaned heavily on her" — not said in a row/],
    ["another speaker's words", "> Sam: It ran hot all summer\n", /the transcript has it as Kim/],
    ["the unlabelled speaker's", "> Sam: She waits for him\n", /the transcript has it as the unlabelled speaker/],
    ["nobody's label", "> Pat: It ran hot\n", /no sequence has a speaker "Pat"/],
  ])("%s: named with its line and why", (_, draft, why) => {
    const v = cut(draft);
    expect(v.ok).toBe(false);
    expect(v.bad).toEqual([expect.stringMatching(why)]);
  });

  it("a bare line is no cut of anything when no sequence is unlabelled, and a line heard elsewhere is not asked", () => {
    expect(cut("Words of nobody\n", oneSource(TALK))).toMatchObject({ ok: true });
    expect(cut("Words from an AI voice\n", two, [1])).toMatchObject({ ok: true });
  });

  it("a speaker in two sequences: a line may be a cut of either, not of the end of one and the start of the other", () => {
    const both: Sources<string> = [...oneSource(TALK), { transcript: "Read words here\n", speakers: ["Sam"] }];
    expect(cut("> Sam: Nobody fixed it\n\n> Sam: Read words\n", both)).toMatchObject({ ok: true });
    expect(cut("> Sam: fixed it Read words\n", both)).toMatchObject({ ok: false });
  });

  it("a bare transcript that does not say who talks: an error, not a verdict", () => {
    expect(() => cut("Bare words\n", [{ transcript: BARE, sequence: "Read" }])).toThrow(/Read/);
  });
});

describe("pullDecision: the gate sync uses", () => {
  const names = { draft: "draft.md", transcript: "transcript.md" };
  const [clean, not] = [cut("> Sam: Nobody fixed it\n"), cut("> Sam: Somebody fixed it\n")];
  it("writes a clean cut", () => {
    expect(pullDecision(clean, false, names)).toEqual({ write: true, exit: 0, message: "Written. draft.md is a clean cut of transcript.md" });
  });
  it("does not write one that is not; names the lines", () => {
    const d = pullDecision(not, false, names);
    expect(d).toMatchObject({ write: false, exit: 1 });
    expect(d.message).toMatch(/line 1 "Somebody fixed it"/);
  });
  it("--force writes, and does not call the draft a clean cut", () => {
    const d = pullDecision(not, true, names);
    expect(d).toMatchObject({ write: true, exit: 1 });
    expect(d.message).not.toMatch(/is a clean cut/);
  });
});
