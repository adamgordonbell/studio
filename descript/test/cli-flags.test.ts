/**
 * cli-flags.test.ts — a flag a command does not know is refused, before anything is read or
 * written. Each command's file is run for real, with the network, the token and the store shut: once
 * with a flag it does not know, and once, if it reads values, with every one of them malformed. What
 * a rule accepts is checked on the readers themselves, below; add a case there, not another run.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { commandFlags, FlagError, flagAs, GATE_FLAGS, numFlag, parseFlags, speakerPairs } from "../cli/flags.js";
import { ourCommands } from "./our-files.js";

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

const CLI = ourCommands("cli/*");
const source = CLI.text;
const files = CLI.names;

/** Not commands: modules commands are made of. */
const MODULES = new Set(["acting", "any-editor", "music-add", "original-media", "editor-or-direct", "exit", "problem-rows", "say-receipt", "flags", "shared", "commands", "live-edit", "check-rows", "edit-plan", "edit-report", "return-gate", "open-live", "fst-client", "fst-backend", "fst-html", "ensure-labels", "open-episode", "sse", "fst-save-check", "fst-save-check-worker", "fst-save-checker", "plan-build", "edge-sources", "typed-path", "first-arg", "filler-dense", "rough-joins", "ids-file"]);
/** Commands that take no flags of their own, or hand them to another program's parser. All read-only on Descript. */
const NO_SPEC = new Set(["help", "clock-audit", "gen-backup-with-commits", "roundtrip-diff", "pull-take", "questions"]);

/** What writing to Descript looks like in a command's file: a save, a commit, a new project, an API
 *  write, a write through the FST server; or being a front for one that does (add-media). */
const WRITES = /finishLiveEdit\(|finishWordsEdit\(|saveLiveEdit\(|\.save\(|editProjectInPlace\(|importProject\(|postCommitsInBatches\(|uploadAsset\(|createPublicApi\(|["'](POST|PUT|PATCH|DELETE)["']|["'`]\/(edit\/|ignore)|from "\.\/fst-ops\.js"|import\("\.\/create-project\.js"\)/;
const DECLARES = /\b(commandFlags|programFlags|parseFlags)\(/;

const commands = files.filter((f) => !MODULES.has(f) && !NO_SPEC.has(f));
const writers = files.filter((f) => !MODULES.has(f) && WRITES.test(source(f)));
/** A file that is several commands, by its first argument. */
const VERBS: Record<string, string[]> = { "comp-roundtrip": ["pull", "push", "apply", "seams", "times"], "fst-ops": ["edge", "mute", "cut", "spread"], "problems": ["list", "resolve", "fix"] };
const RUNS = commands.flatMap((f): [string, string, string[]][] => (VERBS[f] ? VERBS[f].map((v) => [`${f} ${v}`, f, [v]]) : [[f, f, []]]));

const PROJECT = "00000000-0000-4000-8000-000000000000";
/** Every command that reads a number, a time or pairs from a flag, with each such flag typed wrong. */
const BAD: [string, string[], Record<string, string>][] = [
  ["add-narration", ["p"], { limit: "two" }],
  ["build-project", ["p", "--draft", "d.md"], { speakers: "host:Adam,guest", limit: "abc", "refine-loud": "loud", "refine-gain": "x", "refine-reach-scale": "x", "refine-loud-cuts": "-1" }],
  ["carry-transcript", ["p", "--from", "x.json"], { "tolerance-ms": "abc" }],
  ["chapters", ["p"], { offset: "2s", duration: "long" }],
  ["clean-projects", [], { "": "many" }], // a plain word, under the rule of a --limit
  ["create-project", ["p", "a.wav"], { timeout: "soon" }],
  ["dump", ["p", "--publish"], { speakers: "host:" }],
  ["edit-project", ["silence", "p"], { speed: "fast", "max-spread": "0", range: "5", pool: "x" }],
  ["export", ["p"], { timeout: "soon" }],
  ["export-wav", ["p"], { range: "9-3" }],
  ["export-wav", ["p"], { range: "word:tea#1" }],
  ["fst-serve", [], { port: "http" }],
  ["fix-dup-tau-ids", ["p"], { port: "http" }],
  ["goto", ["--comp", "c"], { at: "noon", seq: "1:75" }],
  ["level", [], { from: "noon", to: "1:75", step: "0" }],
  ["list-projects", [], { limit: "ten" }],
  ["patch-word", ["p"], { at: "noon", donor: "2-1", mute: "1", gain: "-1", fade: "12ms" }],
  ["pin", ["d.md", "1", "--takes"], { speakers: "host:Adam,guest" }],
  ["music", ["level", PROJECT], { by: "3dB", to: "loud", ramp: "abc" }],
  ["plays", [], { from: "noon", to: "1:75" }],
  ["project-history", ["p"], { replay: "last" }],
  ["prune-audio", [], { days: "abc", "max-gb": "abc" }],
  ["prune-cache", [], { days: "-1" }],
  ["questions", ["add", PROJECT, "set"], { first: "abc" }],
  ["replace-media", ["p", "t", "new.wav"], { "tolerance-ms": "abc" }],
  ["replace-sequence-transcript", ["p", "clean.md"], { "min-anchor": "90" }],
  ["revert", ["p"], { run: "1.5" }],
  ["seams", ["p"], { min: "abc", max: "abc", from: "abc", to: "1:75", kind: "abc" }],
  ["set-video", ["p"], { fps: "30/0", width: "wide", height: "10.5" }],
  ["swap", ["p", "c", "1", "--draft", "d.md"], { "refine-loud-cuts": "abc", "refine-loud": "abc", "refine-gain": "abc", "refine-reach-scale": "abc", speakers: "host=Adam" }],
];

describe("a command's flags", () => {
  const argv = process.argv;
  let printed: string[];
  let exits: unknown[];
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
    process.argv = ["node", CLI.path(file), ...args];
    await CLI.load(file).catch(() => {});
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

describe("the other way of saving", () => {
  let printed: string[];
  beforeEach(() => {
    printed = [];
    vi.spyOn(console, "error").mockImplementation((...a) => void printed.push(a.join(" ")));
    vi.spyOn(process, "exit").mockImplementation(((code: unknown) => { throw new Error(`exit ${String(code)}`); }) as never);
  });
  afterEach(() => vi.restoreAllMocks());
  const said = (typed: () => unknown): string => {
    expect(typed).toThrow("exit 2");
    return printed.join("\n");
  };

  it("--apply on a command that saves without it", () => {
    expect(said(() => commandFlags("pull", { values: ["composition"], booleans: ["dry-run"] }, ["122", "--apply", "--composition", "draft 2"])))
      .toBe('pull saves unless --dry-run. Leave out --apply: descript pull 122 --composition "draft 2"');
  });
  it("--apply on an operation that saves without it, of a command that takes it for another", () => {
    const edit = (...argv: string[]) => said(() => commandFlags("edit", { booleans: ["dry-run", "apply", ...GATE_FLAGS] }, argv));
    expect(edit("silence", "p1", "--apply")).toMatch(/^edit saves unless --dry-run, but for adopt-rollup, .* Leave out --apply: descript edit silence p1$/);
    expect(commandFlags("edit", { booleans: ["dry-run", "apply", ...GATE_FLAGS] }, ["adopt-rollup", "p1", "--apply"]).options).toEqual({ apply: "true" });
  });
  it("--dry-run on a command that is one; and with --apply too, the line does not save", () => {
    const says = "apply is already a dry run: nothing is saved until --apply. Leave out --dry-run: descript apply 122";
    expect(said(() => commandFlags("apply", { booleans: ["apply", ...GATE_FLAGS] }, ["122", "--dry-run"]))).toBe(says);
    printed = [];
    expect(said(() => commandFlags("apply", { booleans: ["apply", ...GATE_FLAGS] }, ["122", "--apply", "--dry-run"]))).toBe(says);
  });
  it("--dry-run on one that has none gets no line that would save", () => {
    expect(said(() => commandFlags("delete", {}, ["x", "--dry-run"]))).toBe("delete saves at once: it has no --dry-run. Nothing was done");
    printed = [];
    expect(said(() => commandFlags("prune-audio", { booleans: ["prune"] }, ["--prune", "--dry-run"]))).not.toMatch(/descript prune-audio/);
  });
  it("either, on one that only reads", () => {
    expect(said(() => commandFlags("check", {}, ["122", "--apply"]))).toBe("check only reads: it saves nothing. Leave out --apply: descript check 122");
  });
  it("a project typed first at one that takes it as --project is refused, with the line that names it", () => {
    expect(said(() => commandFlags("cut", { values: ["project", "from"] }, [PROJECT, "--from", "1"]))).toBe(`cut takes its project as --project. Nothing was done: descript cut --from 1 --project ${PROJECT}`);
  });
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
    expect(parse("p", "--replay", "5").options).toEqual({ replay: "5" });
    expect(() => parse("--replay", "my project")).toThrow(/--replay took "my project" as its value.*put --replay last/);
    expect(parse("--replay=5").options).toEqual({ replay: "5" }); // the command says what it lacks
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

it("--speakers: pairs, the name in the text without case; a piece that is no pair is refused, never dropped", () => {
  expect(speakerPairs({ speakers: "Host: Adam B, guest:Don," })).toEqual(new Map([["host", "Adam B"], ["guest", "Don"]]));
  expect(speakerPairs({})).toEqual(new Map());
  for (const bad of ["host", "host:", ":Adam", "a:b:c", "host:Adam,guest"]) expect(() => speakerPairs({ speakers: bad })).toThrow(FlagError);
});
