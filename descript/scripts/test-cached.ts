#!/usr/bin/env tsx
/**
 * test-cached.ts — run a tier, leaving out every test file that has already passed on exactly the
 * same inputs, in any worktree of this repository.
 *
 *   npm run test:cached                      # the default tier
 *   npm run test:cached -- exact             # the exactness tier; also: browser
 *   npm run test:cached -- --no-cache        # run everything (and keep the passes)
 *   npm run test:cached -- --list            # what would run, and why; runs nothing
 *   npm run test:changed -- --cached         # only the files a change reaches, less those
 *
 * What counts as the same inputs, and which files always run, is in scripts/test-inputs.ts. Passes
 * are kept in `<git common dir>/test-results/<tier>.jsonl`: one line per file and hash. Delete that
 * folder to forget them. A failure is never kept, nor a pass from a run with an error outside any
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
import { history, typical } from "./test-history";
import { TestInputs } from "./test-inputs";

const ROOT = path.join(__dirname, "..");
type CachedTier = "default" | "exact" | "browser";
interface Pass { hash: string; file: string; ms: number; at: string; head: string }
/** Lines kept per tier: some thirty whole runs' worth of changed files. */
const KEEP = 10_000;

const git = (...a: string[]): string => execFileSync("git", a, { cwd: ROOT, encoding: "utf8" }).trim();
const storeFile = (tier: CachedTier): string => path.join(path.resolve(ROOT, git("rev-parse", "--git-common-dir")), "test-results", `${tier}.jsonl`);

function readPasses(tier: CachedTier): Map<string, Pass> {
  const out = new Map<string, Pass>();
  const f = storeFile(tier);
  for (const line of fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n") : []) {
    try {
      const p = JSON.parse(line) as Pass;
      if (p.hash) out.set(p.hash, p);
    } catch {
      // a line cut short by a stopped run: not a pass
    }
  }
  return out;
}

function keepPasses(tier: CachedTier, passes: Pass[]): void {
  if (!passes.length) return;
  const f = storeFile(tier);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  // one append, so runs in two worktrees do not mix their lines; it starts on a line of its own
  fs.appendFileSync(f, `\n${passes.map((p) => JSON.stringify(p)).join("\n")}\n`);
  const lines = fs.readFileSync(f, "utf8").split("\n").filter(Boolean);
  if (lines.length <= KEEP * 1.5) return;
  fs.writeFileSync(`${f}.${process.pid}`, `${lines.slice(-KEEP).join("\n")}\n`);
  fs.renameSync(`${f}.${process.pid}`, f);
}

const CONFIG: Record<CachedTier, string[]> = {
  default: ["vitest.config.ts", "test/setup/yield-between-tests.ts", "test/setup/shared-docs-unchanged.ts", "test/setup/globals-as-found.ts"],
  exact: ["vitest.config.ts", "test/setup/yield-between-tests.ts", "test/setup/shared-docs-unchanged.ts", "test/setup/app-accepts-edits.ts"],
  browser: ["playwright.config.ts"],
};

/** Run a tier less its known passes; the exit code. */
export async function runCached(tier: CachedTier, { only, noCache = false, list = false }: { only?: string[]; noCache?: boolean; list?: boolean } = {}): Promise<number> {
  if (tier === "exact") process.env.RUN_EXACT = "1";
  const setups = CONFIG[tier].filter((f) => !fs.existsSync(path.join(ROOT, f)));
  if (setups.length) throw new Error(`test-cached: gone: ${setups.join(", ")}`);
  const browser = tier === "browser";
  const env = { ...process.env }; // as it was before the runner added its own
  const inputs = new TestInputs(ROOT, CONFIG[tier], tier, env);
  const hashOf = (i: TestInputs, f: string): string | null => (browser ? i.specHash(f) : i.hash(f));

  const { createVitest } = await import("vitest/node");
  const vitest = browser ? undefined : await createVitest("test", { root: ROOT, watch: false });
  const files = vitest
    ? [...new Set((await vitest.globTestSpecifications()).map((s) => path.relative(ROOT, s.moduleId)))].filter((f) => !only || only.includes(f)).sort()
    : [...new Set(execFileSync("npx", ["playwright", "test", "--list"], { cwd: ROOT, encoding: "utf8" }).match(/[\w-]+\.spec\.ts/g) ?? [])].map((f) => `test/${f}`).sort();

  const passes = readPasses(tier);
  const hashes = new Map(files.map((f) => [f, hashOf(inputs, f)]));
  const reused = noCache ? [] : files.flatMap((f) => passes.get(hashes.get(f) ?? "") ?? []);
  const known = new Set(reused.map((p) => p.file));
  const run = files.filter((f) => !known.has(f));
  const always = run.filter((f) => hashes.get(f) === null).length;
  console.log(`${reused.length} test files reused, ${run.length} to run${always ? ` (${always} of them always run)` : ""}; reusing saves ${Math.round(reused.reduce((n, p) => n + p.ms, 0) / 1000)} s of test time`);
  if (list) {
    // the ones that always run first, dearest first, with the reason
    const runs = history(tier);
    const s = (f: string): number => typical(runs, (r) => r.files[f]?.ms).ms / 1000 || 0;
    const rows = run.map((f) => ({ f, s: s(f), why: browser ? null : inputs.always(f) })).sort((x, y) => Number(!x.why) - Number(!y.why) || y.s - x.s);
    for (const r of rows) console.log(`${r.s.toFixed(1).padStart(7)} s  ${r.f}  ${r.why ? `always runs: ${r.why}` : "no pass on these inputs"}`);
  }
  if (list || !run.length) {
    await vitest?.close();
    return 0;
  }

  let ok: boolean;
  let passed: { file: string; ms: number }[];
  if (vitest) {
    if (!only && run.length === files.length) process.env.TEST_TIMES_WHOLE = "1";
    await vitest.start(run.map((f) => path.join(ROOT, f)));
    const done = vitest.state.getFiles();
    const stray = vitest.state.getUnhandledErrors().length > 0;
    ok = !stray && done.length >= run.length && done.every((f) => f.result?.state !== "fail");
    passed = stray ? [] : done.filter((f) => f.result?.state === "pass" || f.mode === "skip").map((f) => ({ file: path.relative(ROOT, f.filepath), ms: Math.round(f.result?.duration ?? 0) }));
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

  const after = new TestInputs(ROOT, CONFIG[tier], tier, env); // read again: an edit made meanwhile is not what passed
  const at = new Date().toISOString();
  const head = git("rev-parse", "--short", "HEAD");
  keepPasses(tier, passed.flatMap(({ file, ms }) => {
    const hash = hashes.get(file);
    return hash && hashOf(after, file) === hash ? [{ hash, file, ms, at, head }] : [];
  }));
  return ok ? 0 : 1;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => !["default", "exact", "browser", "--no-cache", "--list"].includes(a));
  if (unknown.length) throw new Error(`test-cached: ${unknown.join(" ")}? npm run test:cached [-- default|exact|browser] [--no-cache] [--list]`);
  const tier = (["exact", "browser"] as const).find((t) => args.includes(t)) ?? (process.env.RUN_EXACT ? "exact" : "default");
  void runCached(tier, { noCache: args.includes("--no-cache"), list: args.includes("--list") }).then((code) => process.exit(code));
}
