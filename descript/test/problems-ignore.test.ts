/**
 * problems-ignore.test.ts — `descript problems resolve <id> --ignore` sends the row's word run
 * (cli/problems.ts), as the panel's Ignore button does. The run is what keeps a filler's ignore
 * matching once a rescore moves where its cut starts (lib/fst/finding-id.ts).
 *
 * And what a command says that is not told which project and composition it works on.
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

describe("a command that is not told what it works on", () => {
  const TWO = { ...project(["draft6", "draft7"]), "/status": { projectId: "p1", project: "Ep 9", compositions: ["draft6", "draft7"] } };
  it.each([
    ["problems", ["resolve", "next", "--ignore"], "problems resolve next --ignore"],
    ["problems", ["fix"], "problems fix"],
    ["fst-ops", ["mute", "--at", "12", "--span", "1", "--speaker", "adam"], "mute --at 12 --span 1 --speaker adam"],
    ["fst-ops", ["spread", "--at", "12", "--first", "adam"], "spread --at 12 --first adam"],
    ["fst-ops", ["cut", "--from", "1", "--to", "2"], "cut --from 1 --to 2"],
    ["fst-ops", ["edge", "--at", "1", "--to", "+1"], "edge --at 1 --to +1"],
  ])("%s %j writes: it needs both, sends nothing, and prints the line with them", async (cli, args, line) => {
    const r = await fst.run(cli, args, TWO);
    expect(r).toMatchObject({ code: 2, sent: [] });
    expect(r.out).toBe(
      `${line.split(" ")[0]} needs --project and --comp: nothing was done. The editor has "Ep 9" p1 loaded, with 2 compositions:\n  draft6\n  draft7\n` +
      `If that is the project you mean: descript ${line} --project p1 --comp <composition>\nRun \`descript open\` first: it says what is loaded`);
  });
  it("one that only reads needs the composition alone; the project's only one is filled in", async () => {
    const one = { ...TWO, "/status": { projectId: "p1", compositions: ["draft 6"] } };
    const r = await fst.run("problems", ["list"], one);
    expect(r).toMatchObject({ code: 2, out: 'problems needs --comp: nothing was done. The editor has p1 loaded, with 1 composition:\n  draft 6\nThe command: descript problems list --comp "draft 6"' });
    expect((await fst.run("problems", ["fix", "--list"], one)).out).toMatch(/^problems needs --comp:/);
  });
  it("mute, as a program: exit 2", async () => {
    fst.answer(TWO);
    const r = await COMMANDS.start("fst-ops", ["mute", "--at", "12", "--span", "1", "--speaker", "adam"], fst.env());
    expect(r).toMatchObject({ code: 2, stderr: expect.stringMatching(/needs --project and --comp/) as string });
  }, 60_000);
  it("a server that is older than the check itself: the command compares, and does nothing", async () => {
    const r = await fst.run("fst-ops", ["mute", "--at", "12", "--span", "1", "--speaker", "adam", "--comp", "draft6", "--project", "p2"], TWO);
    expect(r).toMatchObject({ code: 1, sent: [] });
  });
});

describe("problems resolve --ignore", () => {
  it("records the row's word run", async () => {
    const { sent, code } = await fst.run("problems", ["resolve", "next", "--ignore", "--comp", "c", "--project", "p1"], project(["c"]));
    expect(code).toBe(0);
    // the same filler once another rescore has moved the cut back
    expect(sameFinding(sent[0].body as FindingProbe, { rule: "tau-filler", speaker: "adam", s0: 12.3, s1: 13.1, run: [12.3, 12.6] })).toBe(true);
  });
});
