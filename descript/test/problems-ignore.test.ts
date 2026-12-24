/**
 * problems-ignore.test.ts — `descript problems resolve <id> --ignore` sends the row's word run
 * (cli/problems.ts), as the panel's Ignore button does. The run is what keeps a filler's ignore
 * matching once a rescore moves where its cut starts (lib/fst/finding-id.ts).
 *
 * And which composition a write goes to when none is named: the project's only one, never the one
 * the server happens to have open.
 *
 * The commands run in this process against a stand-in for the FST server (test/fst-stand-in.ts).
 */
import { describe, it, expect } from "vitest";
import { sameFinding, type FindingProbe } from "../lib/fst/finding-id.js";
import { standIn } from "./fst-stand-in.js";
import { ourCommands } from "./our-files.js";

const COMMANDS = ourCommands("cli/problems.ts", "cli/fst-ops.ts");
const fst = standIn(COMMANDS);
/** A filler whose cut starts 0.12 s into its word run (a rescore moved it there). */
const filler = { rule: "tau-filler", message: "0:12 adam: um", speaker: "adam", text: "um", compTime: 12, srcStart: 12.42, srcEnd: 12.9, spanClock: "track", runStart: 12.3, runEnd: 12.6 };

const project = (comps: string[]) => ({ "/lint": { comp: comps[0], issues: [filler], notRun: [] }, "/doc": { doc: { compositions: comps.map((name) => ({ name })) } }, "/ignore": { ok: true, ignored: 1 } });

describe("a write with no composition named", () => {
  it.each([
    ["problems", ["resolve", "next", "--ignore"]],
    ["problems", ["fix"]],
    ["fst-ops", ["mute", "--at", "12", "--span", "1", "--speaker", "adam"]],
    ["fst-ops", ["spread", "--at", "12", "--first", "adam"]],
  ])("%s %j: with several, sends nothing and lists them", async (cli, args) => {
    const r = await fst.run(cli, args, project(["draft6", "draft7"]));
    expect(r).toMatchObject({ code: 2, sent: [] });
    expect(r.out).toMatch(/--comp is required: .*has 2 compositions:\n {2}draft6\n {2}draft7/);
  });
  it("mute, as a program: the same refusal is exit 2", async () => {
    fst.answer(project(["draft6", "draft7"]));
    const r = await COMMANDS.start("fst-ops", ["mute", "--at", "12", "--span", "1", "--speaker", "adam"], fst.env());
    expect(r).toMatchObject({ code: 2, stderr: expect.stringMatching(/--comp is required/) as string });
  }, 60_000);
  it("with one, takes it", async () => {
    const r = await fst.run("problems", ["resolve", "next", "--ignore"], project(["draft6"]));
    expect(r.code).toBe(0);
    expect(r.sent.map((x) => x.route)).toEqual(["/ignore"]);
  });
});

describe("problems resolve --ignore", () => {
  it("records the row's word run", async () => {
    const { sent, code } = await fst.run("problems", ["resolve", "next", "--ignore", "--comp", "c"], project(["c"]));
    expect(code).toBe(0);
    // the same filler once another rescore has moved the cut back
    expect(sameFinding(sent[0].body as FindingProbe, { rule: "tau-filler", speaker: "adam", s0: 12.3, s1: 13.1, run: [12.3, 12.6] })).toBe(true);
  });
});
