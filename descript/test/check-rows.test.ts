/** What `descript check` says of each link, and its exit code (cli/check-rows.ts). */
import { wordsOff } from "../lib/episode/live-walk.js";
import type { WordPlace } from "../lib/episode/step-words.js";
import { describe, expect, it } from "vitest";
import type { Missing } from "../lib/lint/inputs.js";
import type { HeadingDiff } from "../lib/comp-roundtrip/headings.js";
import { checkExit, compositionRow, fixFor, formatCheck, gateRow, guessRows, labelsRow, repeatsRows, row, sequenceRow, type CompositionFacts, type Verdict } from "../cli/check-rows.js";

it.each([
  ["proceed", "", true, "ok", "the stored sequence text is our roll-up"],
  ["proceed", "", false, "ok", "no app or server change to the tracks or sequence since our last commit (not compared; --full compares)"],
  ["notice", "head\nmore", true, "warn", "head"],
  ["reset", "head", true, "warn", "head The next command that applies changes does this first."],
  ["stop", "head\nmore", true, "fail", "head"],
  ["alarm", "head", true, "fail", "head"],
] as const)("gate %s %j compared %s: %s", (action, message, compared, verdict, detail) => {
  expect(gateRow({ action, message }, compared)).toEqual(row(verdict, "return gate", detail, message.split("\n").slice(1)));
});

it("labels and the sequence", () => {
  expect(labelsRow([], 2, "p")).toMatchObject({ verdict: "ok", detail: "2 track(s)" });
  expect(labelsRow(['"Don": no labels'], 2, "0123456789")).toMatchObject({ verdict: "warn", detail: '"Don": no labels. A build makes them again; so does `descript label 01234567`' });
  expect(sequenceRow("n", []).verdict).toBe("ok");
  expect(sequenceRow("n", ["a", "b"])).toMatchObject({ verdict: "fail", detail: "n: 2 difference(s)", lines: ["  a", "  b"] });
  expect(sequenceRow("n", [], [{ layer: "transcripts", all: true, of: [] }])).toMatchObject({ verdict: "skip", detail: "n: not compared, no recorded transcript" });
});

it("lines said again with no {@t}: a warning that names each, its takes and the command; no row for none", () => {
  const takes = [{ start: 10, end: 12, confidence: 1 }, { start: 14.5, end: 16, confidence: 1 }];
  const [r] = repeatsRows("d1.md", "ep", [{ line: 7, text: "we bought a second one", takes }]);
  expect(r).toEqual(row("warn", "takes pinned", "d1.md: 1 line(s) said again on the tape with no {@t}. `descript pins ep` pins each to its last take", ['  line 7: "we bought a second one" (said at 0:10.00, 0:14.50)']));
  expect(checkExit([r], false)).toBe(0);
  expect(repeatsRows("d1.md", "ep", [])).toEqual([]);
});

it("a line whose place is a guess: the place, the others, and how to choose; a warning", () => {
  const [r] = guessRows("d1.md", [{ line: 7, text: "and I was like", at: 1226.13, others: [4265.64] }]);
  expect(checkExit([r], false)).toBe(0);
  expect(formatCheck([r], []).join("\n")).toMatch(/line 7: "and I was like" is played from 20:26\.13, one of 2 places .*\(also at 71:05\.64\)\. A \{@t\} chooses another/);
  expect(guessRows("d1.md", [])).toEqual([]);
});

describe("compositionRow", () => {
  const NO_DRAFT = { layer: "drafts", all: false, of: [{ name: "d1" }] } satisfies Missing;
  const facts: CompositionFacts = { comp: "d1", draft: "d1.md", inProject: ["d1"], missing: [], fix: "FIX" };
  const pulled = { changes: [], asText: [], bareIsText: false, unpinned: [], playsOnce: [], apart: [], headings: [] };
  const changes = [{ line: 4, before: "old", after: ["new", "er"] }];
  it.each<[string, Verdict, Partial<CompositionFacts>, string]>([
    ["agrees", "ok", { pull: pulled }, '"d1" ↔ d1.md'],
    ["not in the project", "fail", { inProject: ["d2"], notRun: [NO_DRAFT] }, 'no composition "d1" in the project (it has: "d2")'],
    ["could not look", "skip", { notRun: [NO_DRAFT] }, "no recorded draft for d1"],
    ["draft words not played", "fail", { missing: ["m"], pull: pulled }, "1 place(s) where the draft has words the composition does not play. FIX"],
    ["the pull's lines say both ways", "fail", { missing: ["m"], pull: { ...pulled, changes } }, "1 line(s) where the draft and the composition differ"],
    ["a line still text", "fail", { pull: { ...pulled, asText: [9] } }, "1 line(s) the composition does not play as the draft has them"],
    ["a clip of no source, said", "ok", { pull: { ...pulled, apart: [{ why: "no source", tau: "t", text: "patched words", lines: [3] }] } }, '"d1" ↔ d1.md'],
    ["cut from another file", "skip", { pull: { cutFrom: "a.md", notFrom: "b.md" } }, "cut from a.md, not the sequence's transcript (b.md)"],
    ["transcript is not the sequence's", "skip", { pull: "transcript differs" }, "extra words not checked until sequence = transcript holds"],
    ["the same, with draft words missing", "fail", { missing: ["m"], pull: "transcript differs" }, "1 place(s)"],
  ])("%s: %s", (_, verdict, more, says) => {
    const r = compositionRow({ ...facts, ...more });
    expect(r.verdict).toBe(verdict);
    expect(r.detail).toContain(says);
  });
  it("lists every clip of no source with its words, whether or not the row holds", () => {
    const apart = [{ why: "no source" as const, tau: "t", text: "patched words", lines: [3] }, { why: "recording" as const, tau: "u", text: "stray", lines: [] }, { why: "struck" as const, tau: "v", text: "cut", lines: [] }];
    const said = ['  clip plays no sequence data.toml names: "patched words" (line 3 of the draft says it)', '  clip plays a recording directly, not through its sequence: "stray" (not in the draft)'];
    expect(compositionRow({ ...facts, pull: { ...pulled, apart } }).lines).toEqual(said);
    expect(compositionRow({ ...facts, pull: { ...pulled, apart, changes } }).lines.slice(-2)).toEqual(said);
  });
  it("says once that bare paragraphs are not compared, when no sequence is unlabelled", () => {
    const r = compositionRow({ ...facts, pull: { ...pulled, bareIsText: true } });
    expect([r.verdict, r.lines]).toEqual(["ok", [expect.stringMatching(/bare paragraphs of the draft are text only .* not noticed here/)]]);
  });
  it("a heading that differs fails the row, named, with the command that puts it right", () => {
    const headings: HeadingDiff[] = [
      { kind: "not in draft", text: "New", before: "so then" }, { kind: "not in composition", text: "Old", line: 3 },
      { kind: "moved", text: "Outro", line: 9, before: "" }, { kind: "reworded", text: "Jobs", line: 5, to: "The Job" },
    ];
    const named = ['  heading "New" is in the composition only, before "so then"', '  heading "Old" (line 3) is in the draft only', '  heading "Outro" (line 9) stands somewhere else in the composition, at the end', '  heading "Jobs" (line 5) is "The Job" in the composition'];
    const r = compositionRow({ ...facts, pull: { ...pulled, headings } });
    expect([r.verdict, r.detail, r.lines]).toEqual(["fail", '"d1" ↔ d1.md: 4 heading(s) differ. FIX', named]);
    const both = compositionRow({ ...facts, pull: { ...pulled, headings, asText: [9] } });
    expect([both.detail, both.lines.slice(0, 4)]).toEqual(['"d1" ↔ d1.md: 1 line(s) the composition does not play as the draft has them, and 4 heading(s) that differ', named]);
    expect(compositionRow({ ...facts, missing: ["m"], pull: { ...pulled, headings } }).lines).toEqual(["  m", ...named]);
  });
  it("shows a differing line both ways", () => {
    expect(compositionRow({ ...facts, pull: { ...pulled, changes } }).lines).toEqual(["  line 4", "    draft: old", "    plays: new", "    plays: er"]);
  });
  it("counts the words that differ, by what they are, as the live walk reads them", () => {
    const places: WordPlace[] = [{ line: 4, kind: "other speaker", draft: "", plays: "yeah no", words: 2 }, { line: 4, kind: "not played", draft: "i", plays: "", words: 1 }];
    const r = compositionRow({ ...facts, pull: { ...pulled, changes, places } });
    expect(r.detail).toBe('"d1" ↔ d1.md: 1 line(s) where the draft and the composition differ, 3 word(s): 2 said by the other speaker inside a line, 1 in the draft and not played (`descript pull --dry-run` shows them). FIX');
    expect(wordsOff(formatCheck([row("ok", "draft legal", "x"), r], []).join("\n"))).toBe(3);
    expect(wordsOff(formatCheck([compositionRow({ ...facts, pull: pulled })], []).join("\n"))).toBe(0);
  });
});

it("formatCheck: twelve lines a link, then how many more; counts; stages last", () => {
  const lines = Array.from({ length: 14 }, (_, i) => `  l${i}`);
  const out = formatCheck([row("fail", "a", "x", lines), row("skip", "b", "y")], ["d1 is rebuildable"]);
  expect(out.slice(0, 3)).toEqual(["", `FAIL  ${"a".padEnd(30)}  x`, "        l0"]);
  expect(out.slice(-4)).toEqual(["        … and 2 more", `skip  ${"b".padEnd(30)}  y`, "\n1 link(s) broken; 1 not checked.", "state  d1 is rebuildable"]);
  expect(formatCheck([row("warn", "a", "x")], []).at(-1)).toBe("\nEvery link checked holds.");
});

it.each<[Verdict[], boolean, number]>([
  [["ok", "warn"], false, 0], [["ok", "skip"], false, 3], [["ok", "skip"], true, 0], [["skip", "fail"], false, 1], [["skip", "fail"], true, 1],
])("checkExit %j offline %s: %i", (verdicts, offline, code) => {
  expect(checkExit(verdicts.map((v) => row(v, "l", "")), offline)).toBe(code);
});

describe("fixFor: which command, and why", () => {
  it("a composition that differs straight after its build is the build's doing, not an edit", () => {
    expect(fixFor("composition", true)).toMatch(/^Neither was edited since the build.*`descript pull` makes the draft follow it$/);
    expect(fixFor("composition", false)).toMatch(/^The composition was edited.*`descript pull` makes the draft follow it$/);
  });
});
