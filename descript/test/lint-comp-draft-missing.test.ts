/**
 * comp-draft-missing — a composition held to the draft it was built from.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runLint, runRule } from "../lib/lint/index.js";
import { compDraftMissingRule, compareWords } from "../lib/lint/rules/comp-draft-missing.js";
import { diffWords } from "../lib/text/word-diff.js";
import { draftPathFor, pairedWith, registerDraft } from "../lib/build/draft-registry.js";
import type { DescriptDocument } from "../lib/types.js";

let dir: string;
let draft: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "draft-missing-"));
  draft = path.join(dir, "d1.md");
  fs.writeFileSync(
    draft,
    [
      "## A heading",
      "",
      "> adam: So it's like, hey, play a whole bunch of tic-tac-toe games and see where you won.",
      "",
      "<!-- a comment that is not spoken -->",
      "> don: Um, yeah, 'cause they train it on Shogi, which is a chess-like game.",
      "",
    ].join("\n"),
  );
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

/** A composition whose clips carry these texts, two seconds each. */
const docOf = (texts: string[]): DescriptDocument =>
  ({
    projectId: "p",
    compositions: [
      {
        name: "d1",
        timeline: { superTau: { taus: texts.map((t, i) => ({ id: `t${i}`, text: { string: t }, audioSegment: { mediaRefId: "r", offset: i * 10, duration: 2 } })) } },
      },
    ],
  }) as unknown as DescriptDocument;
const check = (texts: string[]) => runRule(compDraftMissingRule, docOf(texts), { drafts: { d1: draft } });

describe("comp-draft-missing", () => {
  it("does not count a script clip or a blocked clip as the words being there", () => {
    const d = docOf(["So it's like, hey, play a whole bunch of tic-tac-toe games ", "and see where you won.\n", "Um, yeah, 'cause they train it on Shogi, which is a chess-like game.\n"]);
    const taus = (d.compositions![0] as unknown as { timeline: { superTau: { taus: { isScriptClip?: boolean; isBlocked?: boolean; audioSegment?: unknown }[] } } }).timeline.superTau.taus;
    taus[1].isScriptClip = true;
    delete taus[1].audioSegment;
    const issues = runRule(compDraftMissingRule, d, { drafts: { d1: draft } });
    expect(issues.flatMap((i) => i.data.places.map((p) => p.draftWords))).toEqual(["and see where you won"]);
  });

  it("is silent when the composition says what the draft says", () => {
    expect(check(["So it's like, hey, play a whole bunch of tic-tac-toe games ", "and see where you won.\n", "Um, yeah, 'cause they train it on Shogi, which is a chess-like game.\n"])).toEqual([]);
  });

  it("is one row however much was cut, the same one after the next cut, with each place at its seam", () => {
    const issues = check(["So it's like, hey, play a whole bunch ", "games and see where you won.\n", "Um, yeah, 'cause they train ", "which is a chess-like game.\n"]);
    expect(issues).toHaveLength(1);
    expect(issues[0].at).toBeUndefined();
    expect(issues[0].message).toBe("the draft is behind this composition: 7 words it has, in 2 places, no longer play. `descript pull` brings it up to date. The longest: “of tic tac toe”");
    const { places } = issues[0].data;
    expect(places.map((p) => p.draftWords)).toEqual(["of tic tac toe", "it on shogi"]);
    expect(places[0].said).toBe("0:02: the draft has “of tic tac toe” here (4 words) and the composition does not — “…hey play a whole bunch [of tic tac toe] games and see where you…”");
    const less = check(["So it's like, hey, play a whole bunch ", "games.\n", "Um, yeah, 'cause they train ", "which is a chess-like game.\n"]);
    expect([less.length, less[0].which]).toEqual([1, issues[0].which]);
    expect(places[0]).toMatchObject({ compTime: 2, tauId: "t1", wordCount: 4, draftBefore: "hey play a whole bunch", draftAfter: "games and see where you" });
    expect(places[1].compTime).toBe(6);
  });

  it("does not report spelling, fillers, or words only the composition has", () => {
    expect(check(["So it's like, hey, play a whole bunch of tic tac toe games and see where you won.\n", "yeah, cause they train it on Shogi, which is, like, a chess-like game, right.\n"])).toEqual([]);
  });

  it("says so when the draft is not this composition's", () => {
    const issues = check(["Something else entirely, with none of the same words in any order at all.\n"]);
    expect(issues).toHaveLength(1);
    expect(issues[0].message).toMatch(/is it the draft this was built from/);
  });

  it("a composition with no recorded draft gives no row, and the run says it was not looked at", () => {
    const res = runLint(docOf(["anything"]), [compDraftMissingRule], { drafts: {} });
    expect(res.total).toBe(0);
    expect(res.notRun.get("comp-draft-missing")).toMatchObject([{ layer: "drafts", all: true }]);
  });
});

describe("draft registry", () => {
  it("records and returns a composition's draft; a vanished file reads as none", () => {
    const reg = path.join(dir, "reg");
    expect(draftPathFor("proj", "d1", reg)).toBeNull();
    registerDraft("proj", "d1", draft, reg);
    registerDraft("proj", "d2", path.join(dir, "gone.md"), reg);
    expect(draftPathFor("proj", "d1", reg)).toBe(draft);
    expect(draftPathFor("proj", "d2", reg)).toBeNull();
  });
});

describe("word diff", () => {
  const w = compareWords;
  it("finds deletions, insertions and replacements", () => {
    const a = w("the quick brown fox jumps over the lazy dog");
    const b = w("the brown fox leaps over the the lazy dog today");
    expect(diffWords(a, b)!.map((h) => [a.slice(h.a0, h.a1).join(" "), b.slice(h.b0, h.b1).join(" ")])).toEqual([
      ["quick", ""],
      ["jumps", "leaps"],
      ["", "the"],
      ["", "today"],
    ]);
    expect(diffWords(a, a)).toEqual([]);
  });
  it("gives up past the edit bound", () => {
    expect(diffWords(w("a b c d"), w("w x y z"), 3)).toBeNull();
  });
});

it("a dry run holds a composition to the draft it was given, and records no pairing", () => {
  const records = fs.mkdtempSync(path.join(dir, "records-"));
  registerDraft("p", "d1", draft, records);
  const before = fs.readFileSync(path.join(records, fs.readdirSync(records)[0]), "utf8");
  const drafts = pairedWith("p", ["d1", "d2", "d3"], { name: "d2", file: "/x/d2.md" }, draftPathFor, records);
  expect(drafts).toEqual({ d1: draft, d2: "/x/d2.md" });
  expect(fs.readdirSync(records).map((f) => fs.readFileSync(path.join(records, f), "utf8"))).toEqual([before]);
});
