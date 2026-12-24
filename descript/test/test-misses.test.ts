/** Why kept passes did not hold (scripts/test-misses.ts), and which of the runner's options count (scripts/runner-options.ts). */
import { describe, expect, it } from "vitest";
import { vitestRunner, type VitestConfig } from "../scripts/runner-options.js";
import { distinct } from "../scripts/test-history.js";
import { reasons, said, wide, type Snapshot } from "../scripts/test-misses.js";

/** Put together, or this test would seem to read the config itself (scripts/test-inputs.ts). */
const CONFIG = ["vitest", "config", "ts"].join(".");
const h = (s: string) => s.padEnd(40, "0");
const snapshots = new Map<string, Snapshot>([
  ["old", { id: "old", parts: { "a.test.ts": "a1".padEnd(10, "0"), "lib/x.ts": "x1".padEnd(10, "0"), [CONFIG]: "v1".padEnd(10, "0") } }],
  ["new", { id: "new", parts: { "a.test.ts": "a1".padEnd(10, "0"), "lib/x.ts": "x2".padEnd(10, "0"), [CONFIG]: "v1".padEnd(10, "0") } }],
]);
const file = (name: string, parts: Record<string, string>) => ({ file: name, parts: new Map(Object.entries(parts).map(([k, v]) => [k, h(v)])) });

describe("why a pass did not hold", () => {
  const passes = [{ file: "a.test.ts", at: "1", inputs: "old" }, { file: "a.test.ts", at: "2", inputs: "new" }, { file: "b.test.ts", at: "1" }];
  it("names what changed since the run most like this one", () => {
    const [m] = reasons([file("a.test.ts", { "a.test.ts": "a1", "lib/x.ts": "x2", [CONFIG]: "v2" })], passes, snapshots);
    expect(m).toEqual({ file: "a.test.ts", changed: [CONFIG], at: "2" });
  });
  it("says so when there is no run to compare with", () => {
    const why = reasons([file("b.test.ts", {}), file("c.test.ts", {})], passes, snapshots).map((m) => m.other);
    expect(why).toEqual(["it passed before inputs were kept part by part", "it has not passed here yet"]);
  });
  it("is loud about an input of nearly every test, and counts each file once", () => {
    const missed = [["config"], ["config", "lib/x.ts"], ["config"]].map((changed, i) => ({ file: `${i}`, changed }));
    expect(said(missed, 3)).toEqual(["  !! config changed, an input of nearly every test: 3 rerun. Not meant? Undo it and run again"]);
    // one edit of the config, whichever pool's options it is in
    expect(said([1, 2].map((n) => ({ file: `${n}`, changed: [`config (its options for "${n}" files)`] })), 2)).toHaveLength(1);
    expect(said([...missed, { file: "3", changed: ["lib/y.ts"] }], 40)).toEqual(["  3 rerun: config changed", "  1 rerun: lib/y.ts changed"]);
  });
});

it("the commit hook's files: those nearly every test has, a config only when what counts of it changed", () => {
  const files = ["a", "b"].map((f) => file(f, { [f]: "1", "test/setup/s.ts": "1", [`${CONFIG} (its options)`]: "1", "test/fixtures/116": "1" }));
  const staged = ["a", "test/setup/s.ts", CONFIG, "test/fixtures/116/x.json"];
  const named = (changed: string[]) => wide(staged, files, files.map((f) => ({ file: f.file, changed }))).map((w) => w.file);
  expect(named([])).toEqual(["test/setup/s.ts", "test/fixtures/116/x.json"]);
  expect(named([`${CONFIG} (its options)`])).toContain(CONFIG);
});

describe("the runner's options for a file", () => {
  const base: VitestConfig = {
    plugins: [{ name: "record-test-times" }],
    test: {
      testTimeout: 1, setupFiles: ["s.ts"], maxWorkers: "50%", exclude: ["x"], poolOptions: { threads: { isolate: false, maxThreads: 6 } },
      projects: [{ test: { name: "shared", pool: "threads", include: ["test/**/*.test.ts"], exclude: ["test/alone.test.ts"], setupFiles: ["g.ts"] } }, { test: { name: "alone", pool: "forks", include: ["test/alone.test.ts"] } }],
    },
  };
  const of = (test: Partial<NonNullable<VitestConfig["test"]>> = {}, more: Partial<VitestConfig> = {}, f = "test/a.test.ts") => vitestRunner("/r", { ...base, ...more, test: { ...base.test, ...test } }, ["p.ts"]).of(f);
  it("are its own project's", () => {
    expect(of()).toMatchObject({ name: `${CONFIG} (its options for "shared" files)`, files: ["s.ts", "g.ts"] });
    expect(of({}, {}, "test/alone.test.ts").files).toEqual(["s.ts"]);
  });
  it.each<[string, Partial<NonNullable<VitestConfig["test"]>>]>([
    ["another worker count", { maxWorkers: 2, poolOptions: { threads: { isolate: false, maxThreads: 2 } } }],
    ["a file left out", { exclude: ["x", "y"] }],
    ["the other pool's options", { poolOptions: { ...base.test!.poolOptions, forks: { isolate: true } } }],
  ])("do not change with %s", (_, over) => expect(of(over)).toEqual(of()));
  it.each<[string, Partial<NonNullable<VitestConfig["test"]>>, Partial<VitestConfig>]>([
    ["a time limit", { testTimeout: 2 }, {}],
    ["its pool's isolation", { poolOptions: { threads: { isolate: true } } }, {}],
    ["an option nobody has thought of here", { sequence: "x" }, {}],
    ["a plugin that changes code", {}, { plugins: [{ name: "t", transform: () => 1 }] }],
  ])("change with %s", (_, over, more) => expect(of(over, more)).not.toEqual(of()));
});

it("a run that a new worktree has a copy of is counted once, and stays the asking worktree's", () => {
  const run = (at: string, here: boolean, wallMs = 5) => ({ at, head: "abc", wallMs, here });
  expect(distinct([run("1", true), run("2", true), run("1", false), run("2", false), run("3", false), run("1", false, 6)])).toEqual([run("1", true), run("2", true), run("3", false), run("1", false, 6)]);
});
