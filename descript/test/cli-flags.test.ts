/**
 * cli-flags.test.ts — a flag a command does not know is refused, before anything is read or
 * written. Each command's file is run for real, with the network, the token and the store shut: once
 * with a flag it does not know, and once, if it reads values, with every one of them malformed. What
 * a rule accepts is checked on the readers themselves, below; add a case there, not another run.
 */
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FlagError, flagAs, numFlag, parseFlags, speakerPairs } from "../cli/flags.js";

const touched = vi.hoisted(() => [] as string[]);
vi.mock("../lib/transport/transport.js", async (orig) => ({
  ...(await orig<typeof import("../lib/transport/transport.js")>()),
  getDescriptJWT: () => { touched.push("asked for a token"); throw new Error("no token in this test"); },
  api: async (method: string, path: string) => { touched.push(`${method} ${path}`); throw new Error("no network in this test"); },
}));
/** In one run, every value a command refuses in one `orFlagExit`, not only the first: a refused value
 *  reads as "not given" until the end of the block, which then refuses them all. */
vi.mock("../cli/flags.js", async (orig) => {
  const real = await orig<typeof import("../cli/flags.js")>();
  let refused: string[] | null = null;
  const collect = <A extends unknown[], T>(read: (...a: A) => T) => (...a: A): T | undefined => {
    try {
      return read(...a);
    } catch (e) {
      if (!refused || !(e instanceof real.FlagError)) throw e;
      refused.push(e.message);
      return undefined;
    }
  };
  const orFlagExit = (read: () => unknown) => real.orFlagExit(() => {
    const mine: string[] = (refused = []);
    try {
      return read();
    } finally {
      refused = null;
      if (mine.length) throw new real.FlagError(mine.join("\n"));
    }
  });
  return { ...real, orFlagExit, flagAs: collect(real.flagAs), numFlag: collect(real.numFlag), speakerPairs: collect(real.speakerPairs) };
});
vi.stubEnv("FST_CHAIN_DIR", ""); // no real episode's data.toml is read
vi.stubGlobal("fetch", async (url: unknown) => { touched.push(`fetch ${String(url)}`); throw new Error("no network in this test"); });

const CLI = new URL("../cli/", import.meta.url);
const source = (file: string) => fs.readFileSync(new URL(file, CLI), "utf8");
const files = fs.readdirSync(CLI).filter((f) => f.endsWith(".ts"));

/** Not commands: modules commands are made of. The FST server has its own parser and is a service. */
const MODULES = new Set(["flags.ts", "shared.ts", "commands.ts", "live-edit.ts", "check-rows.ts", "edit-plan.ts", "edit-report.ts", "return-gate.ts", "fst-client.ts", "fst-backend.ts", "fst-html.ts", "ensure-labels.ts", "open-episode.ts", "sse.ts", "fst-serve.ts", "fst-save-check.ts", "fst-save-check-worker.ts", "fst-save-checker.ts", "plan-build.ts", "edge-sources.ts"]);
/** Commands that take no flags of their own, or hand them to another program's parser. All read-only on Descript. */
const NO_SPEC = new Set(["help.ts", "clock-audit.ts", "gen-backup-with-commits.ts", "roundtrip-diff.ts", "pull-take.ts", "questions.ts"]);

/** What writing to Descript looks like in a command's file: a save, a commit, a new project, an API
 *  write, a write through the FST server; or being a front for one that does (add-media). */
const WRITES = /finishLiveEdit\(|finishWordsEdit\(|saveLiveEdit\(|\.save\(|editProjectInPlace\(|importProject\(|postCommitsInBatches\(|uploadAsset\(|createPublicApi\(|["'](POST|PUT|PATCH|DELETE)["']|["'`]\/(edit\/|ignore)|from "\.\/fst-ops\.js"|import\("\.\/create-project\.js"\)/;
const DECLARES = /\b(commandFlags|parseFlags)\(/;

const commands = files.filter((f) => !MODULES.has(f) && !NO_SPEC.has(f));
const writers = files.filter((f) => !MODULES.has(f) && WRITES.test(source(f)));
/** A file that is several commands, by its first argument. */
const VERBS: Record<string, string[]> = { "comp-roundtrip.ts": ["pull", "push", "apply", "seams", "times"], "fst-ops.ts": ["edge", "mute", "cut", "spread"], "problems.ts": ["list", "resolve", "fix"] };
const RUNS = commands.flatMap((f): [string, string, string[]][] => (VERBS[f] ? VERBS[f].map((v) => [`${f} ${v}`, f, [v]]) : [[f, f, []]]));

const PROJECT = "00000000-0000-4000-8000-000000000000";
/** Every command that reads a number, a time or pairs from a flag, with each such flag typed wrong. */
const BAD: [string, string[], Record<string, string>][] = [
  ["add-narration.ts", ["p"], { limit: "two" }],
  ["carry-transcript.ts", ["p", "--from", "x.json"], { "tolerance-ms": "abc" }],
  ["chapters.ts", ["p"], { offset: "2s", duration: "long" }],
  ["clean-projects.ts", [], { "": "many" }], // a plain word, under the rule of a --limit
  ["create-project.ts", ["p", "a.wav"], { timeout: "soon" }],
  ["dump.ts", ["p", "--publish"], { speakers: "host:" }],
  ["edit-project.ts", ["silence", "p"], { speed: "fast", "max-spread": "0", range: "5", pool: "x" }],
  ["export.ts", ["p"], { timeout: "soon" }],
  ["export-wav.ts", ["p"], { range: "9-3" }],
  ["fix-dup-tau-ids.ts", ["p"], { port: "http" }],
  ["list-projects.ts", [], { limit: "ten" }],
  ["patch-word.ts", ["p"], { at: "noon", donor: "2-1", mute: "1", gain: "-1", fade: "12ms" }],
  ["pin.ts", ["d.md", "1", "--takes"], { speakers: "host:Adam,guest" }],
  ["project-history.ts", ["p"], { replay: "last" }],
  ["prune-audio.ts", [], { days: "abc", "max-gb": "abc" }],
  ["prune-cache.ts", [], { days: "-1" }],
  ["questions.ts", ["add", PROJECT, "set"], { first: "abc" }],
  ["replace-media.ts", ["p", "t", "new.wav"], { "tolerance-ms": "abc" }],
  ["replace-sequence-transcript.ts", ["p", "clean.md"], { "max-deletions": "abc", "min-anchor": "90" }],
  ["revert.ts", ["p"], { run: "1.5" }],
  ["seams.ts", ["p"], { min: "abc", max: "abc", from: "abc", to: "1:75", kind: "abc" }],
  ["set-video.ts", ["p"], { fps: "30/0", width: "wide", height: "10.5" }],
  ["swap.ts", ["p", "c", "1", "--draft", "d.md"], { "refine-loud-cuts": "abc", "refine-loud": "abc", "refine-gain": "abc", "refine-reach-scale": "abc", speakers: "host=Adam" }],
];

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

  /** Run a command's file with these words, up to its first exit. */
  async function run(file: string, args: string[]): Promise<void> {
    const path = fileURLToPath(new URL(file, CLI));
    process.argv = ["node", path, ...args];
    // a fresh copy of the command's own file, which runs it; what it imports stays loaded
    await import(/* @vite-ignore */ `${path}?run=${++runs}`).catch(() => {});
    await vi.waitFor(() => expect(exits.length).toBeGreaterThan(0), { timeout: 20_000, interval: 5 });
    expect(exits[0]).toBe(2);
    expect(touched).toEqual([]);
  }

  it.each(RUNS)("%s refuses one it does not know, with nothing read or written", async (_, file, verb) => {
    await run(file, [...verb, "someproject", "a", "b", "--no-such-flag"]);
    expect(printed.join("\n")).toMatch(/unknown flag --no-such-flag/);
  }, 60_000);

  it.each(BAD)("%s %j refuses the malformed values of %j, each named, with nothing read or written", async (file, args, flags) => {
    await run(file, [...args, ...Object.entries(flags).flatMap(([f, v]) => (f === "" ? [v] : [`--${f}`, v]))]);
    const lines = printed[0].split("\n");
    expect(lines.map((l) => /^--([\w-]+): /.exec(l)?.[1]).sort()).toEqual(Object.keys(flags).map((f) => f || "limit").sort());
    for (const [f, v] of Object.entries(flags)) expect(lines.find((l) => l.startsWith(`--${f || "limit"}: `))).toContain(v);
  }, 60_000);
});

describe("numFlag", () => {
  const n = (v: string | undefined, rule?: Parameters<typeof numFlag>[2]) => numFlag({ n: v }, "n", rule);
  it("reads a number, and undefined for a flag not given", () => {
    expect([n("2"), n("-0.3"), n(".5"), n("0"), n(undefined), n("")]).toEqual([2, -0.3, 0.5, 0, undefined, undefined]);
  });
  it.each<[string, Parameters<typeof numFlag>[2], string]>([
    ["abc", undefined, "wants a number; got"],
    ["5ms", undefined, "wants a number; got"],
    ["NaN", undefined, "wants a number; got"],
    ["Infinity", undefined, "wants a number; got"],
    ["1.5", { int: true, min: 1 }, "wants a whole number, 1 or more; got"],
    ["0", { above: 0 }, "wants a number, above 0; got"],
    ["90", { min: 0, max: 1 }, "wants a number, 0 or more and 1 or less; got"],
  ])("refuses %s under %j", (text, rule, says) => {
    expect(() => n(text, rule)).toThrow(FlagError);
    expect(() => n(text, rule)).toThrow(`--n: ${says} "${text}"`);
  });
  it("flagAs names the flag in whatever its reader throws", () => {
    expect(() => flagAs({ at: "x" }, "at", () => { throw new Error("not a time"); })).toThrow(new FlagError('--at: not a time (in "x")'));
  });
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
  it("one that reads values from its flags has a row of malformed ones", () => {
    const reads = files.filter((f) => !MODULES.has(f) && /\b(numFlag|flagAs|speakerPairs)\(/.test(source(f)));
    expect(reads.filter((f) => !BAD.some(([file]) => file === f))).toEqual([]);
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

it("--speakers: pairs, the name in the text without case; a piece that is no pair is refused, never dropped", () => {
  expect(speakerPairs({ speakers: "Host: Adam B, guest:Don," })).toEqual(new Map([["host", "Adam B"], ["guest", "Don"]]));
  expect(speakerPairs({})).toEqual(new Map());
  for (const bad of ["host", "host:", ":Adam", "a:b:c", "host:Adam,guest"]) expect(() => speakerPairs({ speakers: bad })).toThrow(FlagError);
});
