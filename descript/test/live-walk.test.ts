/** The parts of `descript live-walk` that need no project (lib/episode/live-walk.ts). The stages themselves: live-walk-offline.test.ts. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { GuessedLine } from "../lib/episode/takes.js";
import { guessLine, headingLines, planLine, pulledLine, unplacedLines } from "../cli/comp-roundtrip.js";
import { checkExit, fixFor, formatCheck, labelsRow, row, type CheckRow } from "../cli/check-rows.js";
import { draftModel } from "../lib/build/draft-model.js";
import { whyUnplaced } from "../lib/build/unplaced.js";
import {
  addInterviewLine, addParagraph, appliedPlan, changePin, checkHolds, clipsPulled, commandNamed, createdProject, dataToml, editHeadings, firstToEnd, fixWords,
  headingChanges, interviewEdits, lastLines, lineKinds, notOurs, offeredTakes, pinOn, pinTake, removeEnds, restoreEnds, saidAgain, stagesBetween, STAGES, timesSaid,
  withoutSecrets,
} from "../lib/episode/live-walk.js";
import { loadEpisodePointers } from "../lib/episode/pointers.js";

const fixture = (name: string): string => fs.readFileSync(path.join(import.meta.dirname, "fixtures", "125", name), "utf8");
const ID = "0f0e0d0c-1111-4222-8333-444455556666";

describe("the stages", () => {
  it("all of them, or from one to another; the fuzz steps and the teardown are never asked for by name", () => {
    expect([...stagesBetween(), "fuzz", "teardown"]).toEqual(STAGES.map((s) => s.name));
    expect(stagesBetween("label", "in-step")).toEqual(["label", "build", "in-step"]);
    expect(stagesBetween("build", "build")).toEqual(["build"]);
    for (const [from, until] of [["teardown"], ["fuzz"], ["biuld"], ["build", "dump"]]) expect(() => stagesBetween(from, until)).toThrow(/stage/);
  });
});

describe("the command check names", () => {
  const AT = { episode: "ep", projectId: ID, comp: "d", draft: "/ep/d.md" };
  const broken = (fix: string) => `ok    draft legal   x\nFAIL  composition = draft (d)    "d" \u2194 d.md: 1 line(s) where they differ. ${fix}\n        line 67\n        draft: a\n\n1 link(s) broken.`;
  it("is the first of that row or of the lines under it, not one that only shows; none when that link holds", () => {
    expect(commandNamed(broken(fixFor("draft", false, AT)))).toBe("apply");
    expect(commandNamed(broken(fixFor("composition", false, AT)))).toBe("pull");
    expect(commandNamed(broken(`(\`descript pull ep --dry-run\` shows them). ${fixFor("draft", false, AT)}`))).toBe("apply");
    expect(commandNamed(broken(fixFor("both", false, AT)))).toBe("pull");
    expect(commandNamed(broken("\n        `descript apply ep` puts it in"))).toBe("apply");
    // a transcript that is not its sequence's text comes first, whatever the composition's row says
    expect(commandNamed(`FAIL  sequence = transcript (s)  "s": 1 difference(s). \`descript sync ep\` takes them in\n${broken(fixFor("draft", false, AT))}`)).toBe("sync");
    expect(commandNamed("FAIL  draft legal   `descript pull ep`\nok    composition = draft (d)  same")).toBeUndefined();
  });
});

describe("what is printed", () => {
  it("no line that may hold a credential", () => {
    expect(withoutSecrets("a\n   JWT acquired (expires in 9s)\nAuthorization: Bearer x\napi_token=1\nb")).toBe("a\nb");
  });
  it("the last lines, a blank end left out", () => {
    expect(lastLines("a\nb\nc\n\n", 2)).toBe("b\nc");
  });
});

describe("what create says", () => {
  const start = `3. Creating project...\n   Created: ${ID} — "sandbox"\n`;
  it.each([
    ["made", `${start}   Combined ref: "Adam and Gwyn" (0f0e0d0c)\n\n--- Project created ---\nID: ${ID}\n`, { id: ID, sequence: "Adam and Gwyn" }],
    ["failed after the project was made, and it is kept: still ours to delete", `${start}   Error: x\n   The project is kept\n`, { id: ID }],
    ["failed, and create deleted it", `${start}   Error: x\n   Cleaning up project...\n   Project deleted.\n`, {}],
    ["failed before there was one", `4. Copying 2 recording(s) from "Source" (${ID})...\n`, {}],
  ])("%s", (_, out, expected) => expect(createdProject(out)).toEqual(expected));
});

describe("does check hold", () => {
  const ok = row("ok", "sequence = transcript", "x"), stale = labelsRow(['"Adam": no labels'], 3, ID);
  const said = (rows: CheckRow[]) => checkHolds({ code: checkExit(rows, false), out: formatCheck(rows, ['"draft1": draft-led.']).join("\n") });
  it.each<[string, CheckRow[], boolean, string[]]>([
    ["every link", [ok, labelsRow([], 3, ID)], true, []],
    ["every link, with labels not today's", [ok, stale], true, []],
    ["not a link, with labels not today's", [stale, row("fail", "composition = draft (draft1)", "x")], false, ["composition = draft (draft1)"]],
    ["another link alone", [row("fail", "draft legal", "x", ["  FAIL  labels current"])], false, ["draft legal"]],
    ["a link not checked, with labels not today's", [stale, row("skip", "draft legal", "x")], false, ["draft legal"]],
    ["a link not checked", [ok, row("skip", "draft legal", "x")], false, ["draft legal"]],
  ])("%s", (_, rows, holds, broken) => expect(said(rows)).toMatchObject({ holds, broken }));

  it("says whether the labels are today's", () => {
    expect([said([ok, labelsRow([], 3, ID)]).labels, said([ok, stale]).labels]).toEqual([true, false]);
  });

  it("a check that could not look, or was stopped, does not", () => {
    expect(checkHolds({ code: 2, out: "No data.toml" }).holds).toBe(false);
    expect(checkHolds({ code: null, out: formatCheck([stale], []).join("\n") }).holds).toBe(false);
  });
});

describe("the takes apply offers", () => {
  const warned = (...guessed: GuessedLine[]) => guessed.map(guessLine).join("\n") + "\n";
  it("each line's times, those past an hour and a shortened list too", () => {
    const text = warned({ line: 3, text: "so (this is) it", at: 1127.72, others: [625.14] }, { line: 90, text: "yes", at: 4000.5, others: [1, 2, 3, 4, 5, 6, 7, 8, 9] });
    expect(offeredTakes(text)).toEqual([{ line: 3, at: 1127.72, takes: [625.14, 1127.72] }, { line: 90, at: 4000.5, takes: [1, 2, 3, 4, 5, 6, 7, 8, 4000.5] }]);
  });
  it("a line that is refused has none", () => expect(offeredTakes(unplacedLines([{ line: 3, words: ["so", "it"], why: whyUnplaced({ kind: "not-found" }) }]).join("\n"))).toEqual([]));
  it("any other failure offers none", () => expect(offeredTakes('The draft has 1 stretch(es)\n   Adam: "x"\n')).toEqual([]));
});

describe("what apply and comp-pull say of a plan", () => {
  const nothing = { moves: 0, touched: new Set<string>(), removed: [], created: [] };
  const span = { ln: 1, sp: "Sam", words: ["x"], s: 1, e: 2 } as unknown as Parameters<typeof planLine>[0]["restored"][number];
  it("each of the plan's numbers", () => {
    const line = planLine({ deleted: 1, restored: [span, span] }, { moves: 3, touched: new Set(["a", "b", "c", "d"]), removed: ["a", "b", "c", "d", "e"], created: ["a", "b", "c", "d", "e", "f"] });
    expect(appliedPlan(`3. Planning...\n${line}\n   restore line\n`)).toEqual({ deleted: 1, restored: 2, moves: 3, recut: 4, removed: 5, created: 6 });
    expect(appliedPlan("In step already: nothing\n")).toBeUndefined();
  });
  it("the headings it changes, and none when it lists none", () => {
    const lines = headingLines([{ kind: "reworded", text: "New", line: 3, to: "Old" }, { kind: "not in composition", text: "Added", line: 9 }, { kind: "not in draft", text: "Gone", before: "so it" }]);
    const out = [planLine({ deleted: 0, restored: [] }, nothing), ...lines, "", "4. Verify (in memory)...", '   heading "x"'].join("\n");
    expect(headingChanges(out)).toEqual(['heading "New" (line 3) is "Old" in the composition', 'heading "Added" (line 9) is in the draft only', 'heading "Gone" is in the composition only, before "so it"']);
    expect(headingChanges(planLine({ deleted: 0, restored: [] }, nothing))).toEqual([]);
  });
  it("how many clips there are", () => {
    const map = { words: [], lines: [], taus: ["a", "b"] } as unknown as Parameters<typeof pulledLine>[2];
    expect(clipsPulled(`\n${pulledLine("draft6", "sandbox", map)}\n   base.md\n`)).toBe(2);
    expect(clipsPulled("")).toBeUndefined();
  });
});

describe("the episode's files", () => {
  it("data.toml loads as two sequences, the second one unlabelled, whatever the names hold", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-walk-test-"));
    try {
      const file = path.join(dir, "data.toml");
      fs.writeFileSync(file, dataToml({ projectId: ID, interview: 'Adam "A" and Gwyn', narration: "Narration" }));
      expect(loadEpisodePointers(file)).toMatchObject({
        projectId: ID, compositions: [],
        sources: [{ sequence: 'Adam "A" and Gwyn', transcript: path.join(dir, "transcript.md") }, { sequence: "Narration", unlabelled: true, transcript: path.join(dir, "narration.md") }],
      });
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  });
  it("labelled and bare lines", () => expect(lineKinds("# H\n\n> Sam: One.\n\nTwo.\n\nThree.\n")).toEqual({ labelled: 1, bare: 2 }));
  it("words are fixed where they are there", () => {
    expect(fixWords("The Halft Factory. Halft Factory!", [{ from: "Halft Factory", to: "half the factory" }, { from: "gone", to: "x" }]))
      .toEqual({ text: "The half the factory. half the factory!", made: [{ from: "Halft Factory", to: "half the factory" }] });
  });
  describe("three edits of the interview", () => {
    const long = "> Gwyn: One two three four five six seven eight nine purple monkey dishwasher and then something ten eleven twelve thirteen fourteen fifteen sixteen seventeen.";
    const transcript = `# T\n\n> Sam: Tell me about the bicycle.\n\n> Gwyn: Yeah.\n\n> Sam: Go on.\n\n${long}\n\n${long.replace(/purple monkey dishwasher/, "orange giraffe refrigerator").replace("something", "different")}\n`;
    it("a merge, a split and a word beside a short turn, one to a turn", () => {
      const { text, made } = interviewEdits(transcript, "");
      expect(made).toEqual([
        { kind: "beside", from: "bicycle.", to: "bicyclee." }, { kind: "merge", from: "nine purple", to: "ninepurple" }, { kind: "split", from: "refrigerator", to: "refr igerator" },
      ]);
      expect(text).toBe(transcript.replace("bicycle.", "bicyclee.").replace("nine purple", "ninepurple").replace("refrigerator", "refr igerator"));
    });
    it("not of words the draft has, and none where there is no place", () => {
      expect(interviewEdits(transcript, "> Gwyn: Eight, nine purple.\n").made.find((f) => f.kind === "merge")).toEqual({ kind: "merge", from: "purple monkey", to: "purplemonkey" });
      expect(interviewEdits("> Sam: One.\n", "")).toEqual({ text: "> Sam: One.\n", made: [] });
    });
  });
  it("words said are counted by the words", () => expect(timesSaid("Half the\nfactory, half the factory. Half the factories.", "half the factory")).toBe(2));
});

describe("the first and last narration paragraph, out and back in", () => {
  const draft = "# One\n\nFirst words, and\nmore. <!-- a note\n\nin two -->\n\n> Sam: Tape. Here.\n\n~~Struck whole.~~\n\nMiddle.\n\n> Sam: More tape.\nLast words.   \n\n\n# End\n";
  it("each comes out whole; a struck one is not one", () => {
    const cut = removeEnds(draft);
    expect(cut.draft).toBe("# One\n\n> Sam: Tape. Here.\n\n~~Struck whole.~~\n\nMiddle.\n\n> Sam: More tape.\n# End\n");
    expect(cut.removed.map((r) => r.text)).toEqual(["First words, and\nmore. <!-- a note\n\nin two -->\n\n", "Last words.   \n\n\n"]);
    expect(restoreEnds(cut.draft, cut)).toBe(draft);
  });
  it.each([["side by side", "One.\n\nTwo.\n\n> Sam: Tape.\n"], ["at both ends, no newline", "One.\n\n> Sam: Tape.\n\nTwo."]])("%s", (_, text) => {
    const cut = removeEnds(text);
    expect(lineKinds(cut.draft)).toEqual({ labelled: 1, bare: 0 });
    expect(restoreEnds(cut.draft, cut)).toBe(text);
  });
  it("a draft with one is refused, and so is a cut draft edited since", () => {
    expect(() => removeEnds("One.\n\n> Sam: Tape.\n")).toThrow(/1 narration paragraph/);
    const cut = removeEnds(draft);
    expect(() => restoreEnds(cut.draft.replace("Tape. Here.", "Tape."), cut)).toThrow(/edited since/);
  });
  it("a take is pinned at the end of its paragraph, once", () => {
    const pinned = pinTake("> Sam: Tape.\n\nOne line\nand another.\n\nTwo.\n", 3, 1127.72);
    expect(pinned).toBe("> Sam: Tape.\n\nOne line\nand another. {@1127.72}\n\nTwo.\n");
    expect(draftModel(pinned).lines[1].anchor?.seconds).toBe(1127.72);
    expect(() => pinTake(pinned, 3, 1)).toThrow(/already/);
    expect(() => pinTake(pinned, 4, 1)).toThrow(/no paragraph/);
  });
  it("a pin is read, and changed in its place", () => {
    const draft = "> Sam: Tape. {@17:01.9} <!-- why -->\n\nOne.\n";
    expect([pinOn(draft, 1), pinOn(draft, 3)]).toEqual([1021.9, undefined]);
    expect(changePin(draft, 1, 4265.64)).toBe("> Sam: Tape. {@4265.64} <!-- why -->\n\nOne.\n");
    expect(() => changePin(draft, 3, 1)).toThrow(/no \{@t\}/);
  });
});

const LONG = "one two three four five six seven eight";
describe("the three edits of the headings", () => {
  it("the first reworded, one added near the middle, another taken out; no line changes", () => {
    const draft = `# One\n\n> Sam: ${LONG}.\n\n## Two\n\nA.\n\nB.\n\nC.\n\n# Three\n\nD.\n`;
    const e = editHeadings(draft);
    expect(e).toMatchObject({ reworded: { from: "One", to: "One, reworded" }, added: { before: "B." }, removed: "Two" });
    expect(e.draft).toBe(`# One, reworded\n\n> Sam: ${LONG}.\n\nA.\n\n## ${e.added.text}\n\nB.\n\nC.\n\n# Three\n\nD.\n`);
  });
  it("none goes in or out where a short interview line comes next, or beside another heading", () => {
    const e = editHeadings(`# One\n\n> Sam: ${LONG}.\n\n## Two\n\n> Sam: Yes.\n\n> Kim: ${LONG}\n\n> Sam: No.\n\n> Sam: ${LONG} {@5}\n\n# Three\n\n## Four\n\nA.\n\n# Five\n\nB.\n`);
    expect([e.removed, e.added.before]).toEqual(["Five", "one two three four five six"]);
    expect(e.draft).toContain(`> Sam: No.\n\n## ${e.added.text}\n\n> Sam: ${LONG} {@5}`);
  });
  it.each([["none", "A.\n\nB.\n", /0 heading/], ["one", "# One\n\nA.\n\nB.\n", /1 heading/], ["two on one line", "# One\n\nA.\n\n# Two\n\n## Three\n\nB.\n", /stands alone/], ["one on every line", "# One\n\nA.\n\n# Two\n\nB.\n", /no line without/]])("a draft with %s is refused", (_, draft, why) => expect(() => editHeadings(draft)).toThrow(why));
  it.each(["draft6.md", "live-walk-draft6.md"])("episode 125's %s takes them", (name) => {
    const draft = fixture(name), e = editHeadings(draft);
    expect(draftModel(e.draft).headings).toHaveLength(draftModel(draft).headings.length);
    expect(draftModel(e.draft).lines.map((l) => l.pieces.map((p) => p.text))).toEqual(draftModel(draft).lines.map((l) => l.pieces.map((p) => p.text)));
  });
});

describe("words said more than once", () => {
  /** so many words said once */
  const other = (name: string, n = 60) => Array.from({ length: n }, (_, i) => `${name}${i}`).join(" ");
  const RUN = { least: 6, most: 20 }, SHORT = { least: 3, most: 8 };
  it("the longest run, as it is written the first time", () => {
    const tape = `${other("a")}. She Leaned on him, in the end.\n\n${other("b")}. she leaned on him in the end; ${other("c")}\n`;
    expect(saidAgain(tape, "Else.\n", RUN)).toEqual({ words: "She Leaned on him, in the end.", times: 2, inDraft: false });
    expect(saidAgain(tape, "She leaned on him in the end.\n\nElse.\n", RUN)).toMatchObject({ inDraft: true });
  });
  it.each([
    ["too short a run", `we go up ${other("a")} we go up`],
    ["one passage said over", `now we go up the hill, now we go up the hill ${other("a")}`],
    ["across the end of a sentence", `we go up. The hill is high ${other("a")} we go up. The hill is high`],
    ["with a hesitation in it", `we go up um the hill ${other("a")} we go up um the hill`],
    ["more often than apply names", Array.from({ length: 5 }, (_, i) => `now we go up the hill ${other(`x${i}y`)}`).join(" ")],
  ])("%s is none", (_, tape) => expect(saidAgain(`${tape}\n`, "Else.\n", RUN)).toBeUndefined());
  it("none that is said in the minute after the draft's last line, where the build takes the first it finds", () => {
    const tape = `now we go up the hill ${other("a")} the last line of it ${other("b")} now we go up the hill\n`;
    expect(saidAgain(tape, "The last line of it.\n", RUN)).toBeUndefined();
    expect(saidAgain(tape, "The last line of it.\n\nb58 b59\n", RUN)).toBeUndefined();
    expect(saidAgain(tape, "Else.\n", RUN)?.times).toBe(2);
  });
  it("in an interview, by one speaker, under the name the transcript has", () => {
    const tape = (second: string) => `> Sam: And I was like ${other("a")}\n\n> Kim: ${other("b")}\n\n> ${second}: and I was like, ${other("c")}\n`;
    expect(saidAgain(tape("Sam"), "Else.\n", SHORT)).toEqual({ words: "And I was like", speaker: "Sam", times: 2, inDraft: false });
    expect(saidAgain(tape("Kim"), "Else.\n", SHORT)).toBeUndefined();
  });
});

describe("a line put in, and one moved", () => {
  const draft = "# One\n\n> Sam: Tape. {@5}\n\nA.\n\n> Kim: More.\n\n# End\n\nB.\n";
  it("a paragraph at the end, whatever the draft ends in", () => {
    expect(addParagraph(draft, "New words")).toEqual({ draft: `${draft}\nNew words\n`, line: 13 });
    expect(addParagraph("A.", "New words")).toEqual({ draft: "A.\n\nNew words\n", line: 3 });
  });
  it("an interview line after the last one", () => {
    const added = addInterviewLine(draft, "Sam", "New words");
    expect(added).toEqual({ draft: draft.replace("More.\n", "More.\n\n> Sam: New words\n"), line: 9 });
    expect(pinOn(pinTake(added.draft, added.line, 7), 9)).toBe(7);
    expect(() => addInterviewLine("A.\n", "Sam", "x")).toThrow(/no interview line/);
  });
  it("the first interview line to the end, its {@t} with it", () => {
    expect(firstToEnd(draft)).toEqual({ draft: "# One\n\nA.\n\n> Kim: More.\n\n# End\n\nB.\n\n> Sam: Tape. {@5}\n", words: "Tape." });
    expect(() => firstToEnd("A.\n")).toThrow(/no interview line/);
  });
});

it("only a sandbox that is not the source may be deleted", () => {
  const source = ID.replace("0f", "aa");
  expect(notOurs({ id: ID, title: "sandbox - live walk", source })).toBeUndefined();
  expect(notOurs({ id: ID, title: "Episode 125", source })).toMatch(/sandbox/);
  expect(notOurs({ id: source.toUpperCase(), title: "sandbox", source })).toMatch(/source/);
});
