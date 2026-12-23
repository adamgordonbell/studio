/** The parts of `descript live-walk` that need no project (lib/episode/live-walk.ts). The walk itself runs against Descript, on demand. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { checkExit, formatCheck, labelsRow, row, type CheckRow } from "../cli/check-rows.js";
import { draftModel } from "../lib/build/draft-model.js";
import { whyUnplaced } from "../lib/build/unplaced.js";
import {
  checkHolds, createdProject, dataToml, fixWords, lastLines, lineKinds, notOurs, offeredTakes, pinTake, removeEnds, restoreEnds,
  stagesBetween, STAGES, timesSaid, withoutSecrets,
} from "../lib/episode/live-walk.js";
import { loadEpisodePointers } from "../lib/episode/pointers.js";

const ID = "0f0e0d0c-1111-4222-8333-444455556666";

describe("the stages", () => {
  it("all of them, or from one to another; the teardown is never asked for by name", () => {
    expect([...stagesBetween(), "teardown"]).toEqual(STAGES.map((s) => s.name));
    expect(stagesBetween("label", "in-step")).toEqual(["label", "build", "in-step"]);
    expect(stagesBetween("build", "build")).toEqual(["build"]);
    for (const [from, until] of [["teardown"], ["biuld"], ["build", "dump"]]) expect(() => stagesBetween(from, until)).toThrow(/stage/);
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
  const ok = row("ok", "sequence = transcript", "x"), stale = labelsRow(["Adam"], 3, ID);
  const said = (rows: CheckRow[]) => checkHolds({ code: checkExit(rows, false), out: formatCheck(rows, ['"draft1": draft-led.']).join("\n") });
  it.each<[string, CheckRow[], boolean, string[]]>([
    ["every link", [ok, labelsRow([], 3, ID)], true, []],
    ["all but the labels", [ok, stale], true, ["labels current"]],
    ["the labels and a link", [stale, row("fail", "composition = draft (draft1)", "x")], false, ["labels current", "composition = draft (draft1)"]],
    ["another link alone", [row("fail", "draft legal", "x", ["  FAIL  labels current"])], false, ["draft legal"]],
    ["the labels, with a link not checked", [stale, row("skip", "draft legal", "x")], false, ["labels current", "draft legal"]],
    ["a link not checked", [ok, row("skip", "draft legal", "x")], false, ["draft legal"]],
  ])("%s", (_, rows, holds, broken) => expect(said(rows)).toMatchObject({ holds, broken }));

  it("a check that could not look, or was stopped, does not", () => {
    expect(checkHolds({ code: 2, out: "No data.toml" }).holds).toBe(false);
    expect(checkHolds({ code: null, out: formatCheck([stale], []).join("\n") }).holds).toBe(false);
  });
});

describe("the takes apply offers", () => {
  const refused = (...lines: [number, string][]) =>
    `${lines.length} narration paragraph(s) with no one take on the narration's tape:\n${lines.map(([n, why]) => `   line ${n}: "so (this is) it"\n      ${why}`).join("\n")}\nNothing written. Fix the words, or end the line in the {@t} of the take you want.\n`;
  it("each line's times, those past an hour and a shortened list too", () => {
    const text = refused([3, whyUnplaced({ kind: "ambiguous", at: [625.14, 1127.72] })], [90, whyUnplaced({ kind: "ambiguous", at: [1, 2, 3, 4000.5, 5] })]);
    expect(offeredTakes(text)).toEqual({ offers: [{ line: 3, takes: [625.14, 1127.72] }, { line: 90, takes: [1, 2, 3, 4000.5] }], others: [] });
  });
  it("a line refused for another reason is not one to pin", () => {
    const { offers, others } = offeredTakes(refused([3, whyUnplaced({ kind: "not-found" })]));
    expect(offers).toEqual([]);
    expect(others).toEqual([expect.stringMatching(/^line 3: its words are not/)]);
  });
  it("any other failure offers none", () => expect(offeredTakes('The draft has 1 stretch(es)\n   Adam: "x"\n')).toEqual({ offers: [], others: [] }));
});

describe("the episode's files", () => {
  it("data.toml loads as one interview and the narration, whatever the names hold", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-walk-test-"));
    try {
      const file = path.join(dir, "data.toml");
      fs.writeFileSync(file, dataToml({ projectId: ID, interview: 'Adam "A" and Gwyn', narration: "Narration" }));
      expect(loadEpisodePointers(file)).toMatchObject({
        projectId: ID, compositions: [],
        sources: { interviews: [{ sequence: 'Adam "A" and Gwyn', transcript: path.join(dir, "transcript.md") }], narration: { sequence: "Narration", transcript: path.join(dir, "narration.md") } },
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
});

it("only a sandbox that is not the source may be deleted", () => {
  const source = ID.replace("0f", "aa");
  expect(notOurs({ id: ID, title: "sandbox - live walk", source })).toBeUndefined();
  expect(notOurs({ id: ID, title: "Episode 125", source })).toMatch(/sandbox/);
  expect(notOurs({ id: source.toUpperCase(), title: "sandbox", source })).toMatch(/source/);
});
