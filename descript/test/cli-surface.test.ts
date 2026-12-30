import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import { COMMANDS, allInvocableNames } from "../cli/commands.js";
import { CONTRACTS, type ExitCode } from "../lib/command-table.js";
import { ourText } from "./our-files.js";

// Drift guard for the descript CLI command surface. cli/commands.ts is the single
// source of truth for `descript help`; this test proves it stays in lockstep with
// the actual cli.sh dispatch, so no command can be undocumented (the trap that hid
// `delete`/`list`) and help can't drift (the stale `rename` entry). See help.ts.

const TEXT = ourText("cli/*", "scripts/pull-asset.ts", "scripts/live-walk.ts");
const FILES = new Set([...Object.keys(TEXT), "python/tile.py"]);

/** Dispatch case labels from cli.sh, e.g. `restore-alignment|restore)` → ["restore-alignment","restore"]. */
function dispatchCases(): string[] {
  const sh = readFileSync(join(__dirname, "../cli.sh"), "utf-8");
  // Only the case arms: lines like `  name)` or `  a|b)` inside the case block.
  const cases: string[] = [];
  for (const line of sh.split("\n")) {
    const m = /^\s{2}([a-z][a-z0-9-]*(?:\|[a-z0-9-]+)*)\)\s*$/.exec(line);
    if (m) cases.push(...m[1].split("|"));
  }
  // `*` (default) and the meta `help` routing are not real commands.
  return cases.filter((c) => c !== "*" && c !== "help");
}

describe("descript CLI command surface", () => {
  const dispatch = new Set(dispatchCases());
  const manifest = new Set(allInvocableNames());

  it("every dispatch case is documented in the manifest", () => {
    const undocumented = [...dispatch].filter((c) => !manifest.has(c));
    expect(undocumented, `dispatch cases missing from cli/commands.ts: ${undocumented.join(", ")}`).toEqual([]);
  });

  it("every manifest command has a dispatch case", () => {
    const undispatched = [...manifest].filter((c) => !dispatch.has(c));
    expect(undispatched, `manifest entries with no cli.sh dispatch: ${undispatched.join(", ")}`).toEqual([]);
  });

  it("every command's source file exists (or is inline)", () => {
    const missing = COMMANDS.filter((c) => c.file !== "inline" && !FILES.has(c.file)).map((c) => `${c.name} → ${c.file}`);
    expect(missing, `manifest files that don't exist: ${missing.join(", ")}`).toEqual([]);
  });

  it("registers the verbs that write pins (patch-word, beds, music) in both places", () => {
    for (const name of ["patch-word", "beds", "music"]) {
      expect(manifest.has(name), `${name} missing from cli/commands.ts`).toBe(true);
      expect(dispatch.has(name), `${name} missing from cli.sh`).toBe(true);
    }
  });

  it("an exit code a command's own file names is in its row", () => {
    const names: [RegExp, ExitCode][] = [[/EXIT\.refused\b|finish(Live|Words)Edit\(/, 1], [/EXIT\.partial\b/, 3], [/\.\.\.GATE_FLAGS/, 4]];
    const several = new Set(COMMANDS.filter((c) => COMMANDS.some((d) => d !== c && d.file === c.file)).map((c) => c.file)); // whose code it is cannot be read off
    const missing = COMMANDS.filter((c) => TEXT[c.file] && !several.has(c.file)).flatMap((c) => names.flatMap(([says, code]) => (says.test(TEXT[c.file]) && !CONTRACTS[c.name].exits.includes(code) ? [`${c.name}: ${code}`] : [])));
    expect(missing).toEqual([]);
  });

  it("has no duplicate names/aliases", () => {
    const all = allInvocableNames();
    const dupes = all.filter((n, i) => all.indexOf(n) !== i);
    expect(dupes, `duplicate command names/aliases: ${dupes.join(", ")}`).toEqual([]);
  });
});
