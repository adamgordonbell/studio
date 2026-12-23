#!/usr/bin/env tsx
/**
 * test-cached.ts — run a tier, leaving out every test file that has already passed on exactly the
 * same inputs, in any worktree of this repository.
 *
 *   npm run test:cached                      # the default tier
 *   npm run test:cached -- exact             # the exactness tier; also: browser
 *   npm run test:cached -- --no-cache        # run everything (and keep the passes)
 *   npm run test:cached -- --list            # what would run, and why; runs nothing
 *   npm run test:cached -- --why test/a.test.ts   # what changed under that file since it last passed
 *   npm run test:cached -- --warn <files>    # the commit hook: say which of them nearly every test depends on
 *   npm run test:changed -- --cached         # only the files a change reaches, less those
 *
 * What counts as the same inputs, and which files always run, is in scripts/test-inputs.ts. Passes
 * are kept in `<git common dir>/test-results/<tier>.jsonl`: one line per file and hash. Delete that
 * folder to forget them. Beside them `<tier>.inputs.jsonl` has each run's inputs, one hash a part, so
 * a run says which file makes the tests run again before it starts. A failure is never kept, nor a pass from a run with an error outside any
 * test, nor one whose inputs changed while the tests ran.
 *
 * In the default tier files share a worker, so a pass could owe something to the file before it.
 * The leak checks (test/setup/globals-as-found.ts, test/shared-docs.ts) fail a file that leaves
 * anything behind, which is what makes a pass its own.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RunnerTask as Task } from "vitest";
import { runnerOf } from "./runner-options";
import { expected, reasons, said, wide, type Snapshot } from "./test-misses";
import { history, typical } from "./test-history";
import { needs, notRunLine } from "./test-skipped";
import { hashOfParts, TestInputs, type Parts } from "./test-inputs";

const ROOT = path.join(__dirname, "..");
type CachedTier = "default" | "exact" | "browser";
/** `inputs`: the id of its run's line in `<tier>.inputs.jsonl`. */
interface Pass { hash: string; file: string; ms: number; at: string; head: string; inputs?: string; /** what its skipped tests need (scripts/test-skipped.ts) */ needs?: string[] }
/** Lines kept per tier: some thirty whole runs' worth of changed files. */
const KEEP = 10_000;
/** Runs whose inputs are kept: some 40 KB each. */
const KEEP_INPUTS = 60;

const git = (...a: string[]): string => execFileSync("git", a, { cwd: ROOT, encoding: "utf8" }).trim();
const storeFile = (tier: CachedTier, what = ""): string => path.join(path.resolve(ROOT, git("rev-parse", "--git-common-dir")), "test-results", `${tier}${what}.jsonl`);

function readLines<T>(f: string): T[] {
  return (fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n") : []).flatMap((line) => {
    try {
      return line ? [JSON.parse(line) as T] : [];
    } catch {
      return []; // a line cut short by a stopped run
    }
  });
}

function addLines(f: string, add: object[], keep: number): void {
  if (!add.length) return;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  // one append, so runs in two worktrees do not mix their lines; it starts on a line of its own
  fs.appendFileSync(f, `\n${add.map((p) => JSON.stringify(p)).join("\n")}\n`);
  const lines = fs.readFileSync(f, "utf8").split("\n").filter(Boolean);
  if (lines.length <= keep * 1.5) return;
  fs.writeFileSync(`${f}.${process.pid}`, `${lines.slice(-keep).join("\n")}\n`);
  fs.renameSync(`${f}.${process.pid}`, f);
}

const readPasses = (tier: CachedTier): Pass[] => readLines<Pass>(storeFile(tier)).filter((p) => p.hash);
const readSnapshots = (tier: CachedTier): Map<string, Snapshot> => new Map(readLines<Snapshot>(storeFile(tier, ".inputs")).map((s) => [s.id, s]));

/** The parts of every file of a run in one map: they are of one tree, so the files agree on them. */
function snapshotOf(parts: Iterable<Parts | null>): Snapshot {
  const all = new Map([...parts].flatMap((p) => [...(p ?? [])]));
  return { id: hashOfParts(all).slice(0, 12), parts: Object.fromEntries([...all].map(([n, h]) => [n, h.slice(0, 10)])) };
}

/** What the skipped tests of a file need. */
function skippedNeeds(t: Task, above = ""): string[] {
  const name = `${above} ${t.name}`;
  if ("tasks" in t && t.tasks.length > 0) return [...new Set(t.tasks.flatMap((x) => skippedNeeds(x, name)))];
  return t.mode === "skip" ? needs(name) : [];
}

/** Run a tier less its known passes; the exit code. */
export async function runCached(tier: CachedTier, { only, noCache = false, list = false, why }: { only?: string[]; noCache?: boolean; list?: boolean; why?: string } = {}): Promise<number> {
  if (tier === "exact") process.env.RUN_EXACT = "1";
  const browser = tier === "browser";
  const env = { ...process.env }; // as it was before the runner added its own
  const runner = await runnerOf(ROOT, browser);
  const inputs = new TestInputs(ROOT, runner, tier, env);
  const partsOf = (i: TestInputs, f: string): Parts | null => (browser ? i.specParts(f) : i.parts(f));

  const { createVitest } = await import("vitest/node");
  const vitest = browser ? undefined : await createVitest("test", { root: ROOT, watch: false });
  const files = vitest
    ? [...new Set((await vitest.globTestSpecifications()).map((s) => path.relative(ROOT, s.moduleId)))].filter((f) => !only || only.includes(f)).sort()
    : [...new Set(execFileSync("npx", ["playwright", "test", "--list"], { cwd: ROOT, encoding: "utf8" }).match(/[\w-]+\.spec\.ts/g) ?? [])].map((f) => `test/${f}`).sort();

  const passes = readPasses(tier);
  const parts = new Map(files.map((f) => [f, partsOf(inputs, f)]));
  const hashes = new Map([...parts].map(([f, p]) => [f, p && hashOfParts(p)]));
  const byHash = new Map(passes.map((p) => [p.hash, p]));
  const reused = noCache ? [] : files.flatMap((f) => byHash.get(hashes.get(f) ?? "") ?? []);
  const known = new Set(reused.map((p) => p.file));
  const run = files.filter((f) => !known.has(f));
  const always = run.filter((f) => hashes.get(f) === null);
  const runs = history(tier);
  const took = (f: string): number => typical(runs, (r) => r.files[f]?.ms).ms / 1000 || 0;
  const snapshots = readSnapshots(tier);
  const missed = noCache ? [] : reasons(run.flatMap((f) => { const p = parts.get(f); return p ? [{ file: f, parts: p }] : []; }), passes, snapshots);
  const seconds = (fs: string[]): number => fs.reduce((n, f) => n + took(f), 0);
  console.log(`${reused.length} of ${files.length} test files reused, ${run.length} to run${always.length ? ` (${always.length} of them always run)` : ""}: about ${expected(runs, seconds(run))}${missed.length ? ` instead of ${expected(runs, seconds(always))}` : ""}`);
  const lacking = notRunLine(new Map(reused.flatMap((p) => (p.needs ? [[p.file, new Set(p.needs)]] : []))), []);
  if (lacking) console.log(`of those reused: ${lacking}`);
  for (const line of said(missed, files.length - always.length)) console.log(line);
  if (why) {
    const m = missed.find((x) => x.file === why);
    console.log(!files.includes(why) ? `${why} is not in the ${tier} tier` : known.has(why) ? `${why}: passed on these inputs` : always.includes(why) ? `${why}: always runs: ${inputs.always(why)}` : m?.changed.length ? `${why}: changed since it passed${m.at ? ` at ${m.at.slice(0, 16)}Z` : ""}:\n  ${m.changed.join("\n  ")}` : `${why}: ${m?.other ?? "not asked (--no-cache)"}`);
  } else if (list) {
    // the ones that always run first, dearest first, with the reason
    const because = new Map(missed.map((m) => [m.file, m.changed.length ? `${m.changed.slice(0, 3).join(", ")}${m.changed.length > 3 ? ` and ${m.changed.length - 3} more` : ""} changed` : m.other]));
    const rows = run.map((f) => ({ f, s: took(f), why: browser ? null : inputs.always(f) })).sort((x, y) => Number(!x.why) - Number(!y.why) || y.s - x.s);
    for (const r of rows) console.log(`${r.s.toFixed(1).padStart(7)} s  ${r.f}  ${r.why ? `always runs: ${r.why}` : because.get(r.f) ?? ""}`);
  }
  if (list || why || !run.length) {
    await vitest?.close();
    return 0;
  }

  let ok: boolean;
  let passed: { file: string; ms: number; needs?: string[] }[];
  if (vitest) {
    if (!only && run.length === files.length) process.env.TEST_TIMES_WHOLE = "1";
    await vitest.start(run.map((f) => path.join(ROOT, f)));
    const done = vitest.state.getFiles();
    const stray = vitest.state.getUnhandledErrors().length > 0;
    ok = !stray && done.length >= run.length && done.every((f) => f.result?.state !== "fail");
    passed = stray ? [] : done.filter((f) => f.result?.state === "pass" || f.mode === "skip").map((f) => ({ file: path.relative(ROOT, f.filepath), ms: Math.round(f.result?.duration ?? 0), needs: skippedNeeds(f) }));
    await vitest.close();
  } else {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "test-cached-")), "passed.json");
    const t0 = Date.now();
    const withOut: NodeJS.ProcessEnv = { ...process.env, TEST_CACHE_PASSED: out };
    delete withOut.NODE_OPTIONS;
    ok = spawnSync("npx", ["playwright", "test", ...run.map((f) => path.basename(f))], { cwd: ROOT, stdio: "inherit", env: withOut }).status === 0;
    const names = fs.existsSync(out) ? (JSON.parse(fs.readFileSync(out, "utf8")) as string[]) : [];
    passed = names.map((file) => ({ file, ms: Math.round((Date.now() - t0) / run.length) }));
  }

  const after = new TestInputs(ROOT, runner, tier, env); // read again: an edit made meanwhile is not what passed
  const at = new Date().toISOString();
  const head = git("rev-parse", "--short", "HEAD");
  const snapshot = snapshotOf(parts.values());
  const keep = passed.flatMap(({ file, ms, needs }): Pass[] => {
    const hash = hashes.get(file);
    const now = hash && partsOf(after, file);
    return now && hashOfParts(now) === hash ? [{ hash, file, ms, at, head, inputs: snapshot.id, ...(needs?.length ? { needs } : {}) }] : [];
  });
  if (keep.length && !snapshots.has(snapshot.id)) addLines(storeFile(tier, ".inputs"), [snapshot], KEEP_INPUTS);
  addLines(storeFile(tier), keep, KEEP);
  return ok ? 0 : 1;
}

/** A line for each staged file that nearly every test of the tier depends on. Never a failure. */
async function warn(tier: CachedTier, staged: string[]): Promise<void> {
  const runs = history(tier);
  const newest = Object.keys(runs.filter((r) => r.whole).at(-1)?.files ?? {}).filter((f) => fs.existsSync(path.join(ROOT, f)));
  const inputs = new TestInputs(ROOT, await runnerOf(ROOT, tier === "browser"), tier);
  const files = newest.flatMap((file) => { const parts = tier === "browser" ? inputs.specParts(file) : inputs.parts(file); return parts ? [{ file, parts }] : []; });
  const took = (fs: string[]): number => fs.reduce((n, f) => n + (typical(runs, (r) => r.files[f]?.ms).ms / 1000 || 0), 0);
  for (const w of wide(staged, files, reasons(files, readPasses(tier), readSnapshots(tier)))) {
    console.log(`!! ${w.file} is an input of ${w.tests.length} of ${files.length} ${tier}-tier test files: they all run again, about ${expected(runs, took(w.tests))} the next time (npm run test:cached${tier === "default" ? "" : ` -- ${tier}`})`);
  }
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === "--warn") {
    // the exact tier's config is another one, and a process loads it once
    const tier: CachedTier = process.env.RUN_EXACT ? "exact" : "default";
    const staged = args.slice(1).map((f) => path.relative(ROOT, path.resolve(ROOT, f)));
    void warn(tier, staged).then(() => (tier === "exact" ? undefined : warn("browser", staged))).then(() => {
      if (tier === "default") spawnSync("npx", ["tsx", __filename, ...args], { cwd: ROOT, stdio: "inherit", env: { ...process.env, RUN_EXACT: "1" } });
    }).catch((e: Error) => console.log(`which tests run again is not known: ${e.message}`)).then(() => process.exit(0));
  } else main(args);
}

function main(args: string[]): void {
  const w = args.indexOf("--why");
  const why = w < 0 ? undefined : path.relative(ROOT, path.resolve(ROOT, args.splice(w, 2)[1] ?? ""));
  const unknown = args.filter((a) => !["default", "exact", "browser", "--no-cache", "--list"].includes(a));
  if (unknown.length || why === "") throw new Error(`test-cached: ${unknown.join(" ")}? npm run test:cached [-- default|exact|browser] [--no-cache] [--list] [--why <test file>]`);
  const tier = (["exact", "browser"] as const).find((t) => args.includes(t)) ?? (process.env.RUN_EXACT ? "exact" : "default");
  void runCached(tier, { noCache: args.includes("--no-cache"), list: args.includes("--list"), why }).then((code) => process.exit(code));
}
