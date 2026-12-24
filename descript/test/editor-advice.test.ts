/** What the commands that work through the editor print names their project and composition: the lines to run
 *  next, and which project a read was of. */
import { editorCommands } from "./editor-commands.js";
import { describe, expect, it } from "vitest";
import { COMP } from "./fst-e2e-helpers.js";
import { COMMANDS } from "../cli/commands.js";
import { CONTRACTS, needsProject, type CommandName } from "../lib/command-table.js";
import { commandLine } from "../lib/command-line.js";
import { ourText } from "./our-files.js";

const { app, run, ON } = await editorCommands();
const [, FIRST] = ON;

describe("the commands", () => {
  it("one that only reads says first which project it read, and refuses another", async () => {
    // the server, in this process, logs on the same stream
    const first = (await run("problems", ["list", "--comp", COMP])).out.find((l) => /^\S/.test(l));
    expect(first).toBe(`project "${app.app.pipeline.session.name}" ${FIRST}`);
    expect((await run("problems", ["list", "--comp", COMP, "--project", "a-second-project"])).code).toBe(1);
  });

  it("every edit it prints for a row, a plan or a receipt is one of these commands with all it needs", async () => {
    const printed = [(await run("problems", ["fix", "--list", "--comp", COMP])).out];
    for (const rule of ["cut-sound", "filler"]) printed.push((await run("problems", ["show", "next", "--rule", rule, "--comp", COMP])).out);
    printed.push((await run("fst-ops", ["cut", "--from", "1", "--to", "1.5", ...ON])).out);
    const lines = printed.flat().join("\n").match(/descript (?:problems|edge|mute|cut|spread|revert) [^`\n]*/g) ?? [];
    expect(new Set(lines.map((l) => l.split(" ")[1]))).toEqual(new Set(["problems", "edge", "revert"]));
    const source = ourText("cli/*");
    for (const l of lines) {
      const name = l.split(" ")[1];
      expect(l).toContain(` --project ${FIRST}`);
      expect(l).toContain(name === "revert" ? " --open" : ` --comp "${COMP}"`);
      const text = source[COMMANDS.find((c) => c.name === name)?.file ?? ""];
      for (const [, f] of l.matchAll(/ --([a-z-]+)/g)) if (f !== "apply" || name === "revert") expect(text, l).toContain(`"${f}"`);
    }
  });
});

describe("the rule, in the table", () => {
  const rows = (Object.keys(CONTRACTS) as CommandName[]).filter((n) => CONTRACTS[n].project !== undefined);
  it("every command that writes in the editor needs its project; one that only reads has it checked", () => {
    expect(rows.filter((n) => CONTRACTS[n].project === "required").sort()).toEqual(["cut", "edge", "mute", "problems", "revert", "spread"]);
    expect(rows.filter((n) => CONTRACTS[n].project === "checked-if-given").sort()).toEqual(["goto", "level", "open", "plays"]);
    expect([needsProject("problems", "resolve"), needsProject("problems", "fix"), needsProject("problems", "fix --list"), needsProject("problems", "list")]).toEqual([true, true, false, false]);
  });
  it("a line for one of them names the project as its flag, whichever file makes it", () => {
    expect(commandLine("mute", "p", { flags: { comp: "d 1" } })).toBe('descript mute --project p --comp "d 1"');
    expect(commandLine("revert", "p", { flags: { run: "r", open: true } })).toBe("descript revert --project p --run r --open --apply");
    expect(commandLine("revert", "p", { flags: { run: "r" } })).toBe("descript revert p --run r --apply");
  });
  // a line written out by hand would leave the project out: these are made by lib/command-line.ts
  it("no file of ours writes one out", () => {
    const editor = COMMANDS.map((c) => c.name).filter((n) => rows.includes(n as CommandName) && n !== "open" && n !== "revert").join("|");
    const byHand = Object.entries({ ...ourText("cli/*"), ...ourText("cli/fst/*"), ...ourText("lib/**") }).flatMap(([f, text]) =>
      text.split("\n").filter((l) => !/^\s*(\*|\/\/|\/\*)/.test(l) && !/Usage: /.test(l) && new RegExp(`descript (${editor}) `).test(l.replace(/\/\*.*?\*\/|\/\/ .*$/g, ""))).map((l) => `${f}: ${l.trim()}`));
    expect(byHand).toEqual([]);
  });
});
