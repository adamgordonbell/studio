/**
 * cli-flags.test.ts — a flag a command does not know is refused, before anything is read or
 * written. Each command's file is run for real, with the network, the token and the store shut.
 */
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FlagError, parseFlags } from "../cli/flags.js";

const touched = vi.hoisted(() => [] as string[]);
vi.mock("../lib/transport/transport.js", async (orig) => ({
  ...(await orig<typeof import("../lib/transport/transport.js")>()),
  getDescriptJWT: () => { touched.push("asked for a token"); throw new Error("no token in this test"); },
  api: async (method: string, path: string) => { touched.push(`${method} ${path}`); throw new Error("no network in this test"); },
}));
vi.stubEnv("FST_CHAIN_DIR", ""); // no real episode's data.toml is read
vi.stubGlobal("fetch", async (url: unknown) => { touched.push(`fetch ${String(url)}`); throw new Error("no network in this test"); });

const CLI = new URL("../cli/", import.meta.url);
const source = (file: string) => fs.readFileSync(new URL(file, CLI), "utf8");
const files = fs.readdirSync(CLI).filter((f) => f.endsWith(".ts"));

/** Not commands: modules commands are made of. The FST server has its own parser and is a service. */
const MODULES = new Set(["flags.ts", "shared.ts", "commands.ts", "live-edit.ts", "return-gate.ts", "fst-client.ts", "fst-backend.ts", "fst-save-check.ts", "fst-save-check-worker.ts", "fst-save-checker.ts", "fst-html.ts", "ensure-labels.ts", "open-episode.ts", "sse.ts", "fst-serve.ts", "plan-build.ts", "edge-sources.ts"]);
/** Commands that take no flags of their own, or hand them to another program's parser. All read-only on Descript. */
const NO_SPEC = new Set(["help.ts", "clock-audit.ts", "gen-backup-with-commits.ts", "roundtrip-diff.ts", "pull-take.ts", "questions.ts"]);

/** What writing to Descript looks like in a command's file: a save, a commit, a new project, an API
 *  write, a write through the FST server; or being a front for one that does (add-media). */
const WRITES = /finishLiveEdit\(|saveLiveEdit\(|\.save\(|editProjectInPlace\(|importProject\(|postCommitsInBatches\(|uploadAsset\(|createPublicApi\(|["'](POST|PUT|PATCH|DELETE)["']|["'`]\/(edit\/|ignore)|from "\.\/fst-ops\.js"|import\("\.\/create-project\.js"\)/;
const DECLARES = /\b(commandFlags|parseFlags)\(/;

const commands = files.filter((f) => !MODULES.has(f) && !NO_SPEC.has(f));
const writers = files.filter((f) => !MODULES.has(f) && WRITES.test(source(f)));
/** A file that is several commands, by its first argument. */
const VERBS: Record<string, string[]> = { "comp-roundtrip.ts": ["pull", "push", "apply", "seams", "times"], "fst-ops.ts": ["edge", "mute", "cut", "spread"], "problems.ts": ["list", "resolve", "fix"] };
const RUNS = commands.flatMap((f): [string, string, string[]][] => (VERBS[f] ? VERBS[f].map((v) => [`${f} ${v}`, f, [v]]) : [[f, f, []]]));

describe("a command's flags", () => {
  const argv = process.argv;
  let printed: string[];
  let exits: unknown[];
  let runs = 0;
  beforeEach(() => {
    printed = [];
    exits = [];
    touched.length = 0;
    for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => void printed.push(a.join(" ")));
    // the first exit ends the command; what its own catch then does is not the command's answer
    vi.spyOn(process, "exit").mockImplementation(((code: unknown) => {
      exits.push(code);
      if (exits.length === 1) throw new Error("ended");
    }) as never);
  });
  afterEach(() => {
    process.argv = argv;
    vi.restoreAllMocks();
  });

  it.each(RUNS)("%s refuses one it does not know, with nothing read or written", async (_, file, verb) => {
    const path = fileURLToPath(new URL(file, CLI));
    process.argv = ["node", path, ...verb, "someproject", "a", "b", "--no-such-flag"];
    // a fresh copy of the command's own file; what it imports stays loaded
    await import(/* @vite-ignore */ `${path}?run=${++runs}`).catch(() => {});
    await vi.waitFor(() => expect(exits.length).toBeGreaterThan(0), { timeout: 20_000 });
    expect(printed.join("\n")).toMatch(/unknown flag --no-such-flag/);
    expect(exits[0]).toBe(2);
    expect(touched).toEqual([]);
  }, 60_000);
});

describe("a new command cannot forget", () => {
  it("every command that can write to Descript declares its flags", () => {
    expect(writers.length).toBeGreaterThan(30); // the pattern still finds them
    expect(writers.filter((f) => !DECLARES.test(source(f)))).toEqual([]);
  });
  it("and so does every other command, unless it is listed as taking none", () => {
    expect(commands.filter((f) => !DECLARES.test(source(f)))).toEqual([]);
    expect([...MODULES, ...NO_SPEC].filter((f) => !files.includes(f))).toEqual([]);
  });
});

describe("parseFlags", () => {
  const spec = { values: ["comp", "to"], booleans: ["apply", "dry-run"], optional: ["replay"], aliases: { composition: "comp" } } as const;
  const parse = (...argv: string[]) => parseFlags(argv, spec);

  it("reads values, booleans, aliases and names", () => {
    expect(parse("p", "--comp", "draft 2", "--apply", "x")).toEqual({ positional: ["p", "x"], options: { comp: "draft 2", apply: "true" } });
    expect(parse("--composition=a=b").options).toEqual({ comp: "a=b" });
    expect(parse("--to", "-0.3").options).toEqual({ to: "-0.3" }); // a negative number is a value
    expect(parse("p", "-", "-0.3").positional).toEqual(["p", "-", "-0.3"]);
  });
  it.each([["seq", "sequence"], ["comp", "composition"]])("--%s and --%s are one flag, whichever a command declares", (a, b) => {
    for (const [declared, typed] of [[a, b], [b, a], [a, a], [b, b]]) expect(parseFlags([`--${typed}`, "x"], { values: [declared] }).options).toEqual({ [declared]: "x" });
    expect(() => parseFlags([`--${b}`, "x"], { values: ["out"] })).toThrow(/unknown flag/); // a command that takes neither
  });
  it("an optional value may be left out", () => {
    expect(parse("--replay", "--apply").options).toEqual({ replay: "", apply: "true" });
    expect(parse("--replay", "5").options).toEqual({ replay: "5" });
  });
  it.each([
    ["--dry-rnu", /unknown flag --dry-rnu: did you mean --dry-run\?/],
    ["--aply", /unknown flag --aply: did you mean --apply\?/],
    ["--dryrun", /did you mean --dry-run\?/],
    ["--dry", /did you mean --dry-run\?/],
    ["-dry-run", /unknown flag -dry-run: did you mean --dry-run\?/],
    ["\u2014apply", /unknown flag \u2014apply: did you mean --apply\?/], // the dash an editor makes of two
    ["--zzzzzz", /unknown flag --zzzzzz\nFlags: --comp --to/], // near nothing: no guess
    ["--dry-run=false", /--dry-run takes no value/],
    ["--comp", /--comp needs a value/],
    ["--comp=", /--comp needs a value/],
  ])("refuses %s", (word, says) => {
    expect(() => parse("p", word)).toThrow(FlagError);
    expect(() => parse("p", word)).toThrow(says);
  });
  it("a value flag does not swallow the flag after it", () => {
    expect(() => parse("--comp", "--apply")).toThrow(/--comp needs a value/);
  });
});

it("full-pipeline refuses a flag where its draft goes: it would be lost, and the edit run live", () => {
  const cli = fileURLToPath(new URL("../cli.sh", import.meta.url));
  expect(() => execFileSync("bash", [cli, "full-pipeline", "--dry-run", "someproject"], { stdio: "pipe", env: { PATH: "/usr/bin:/bin", HOME: "/nonexistent" } })).toThrow(/the draft comes first/);
});
