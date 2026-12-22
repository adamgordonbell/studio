#!/usr/bin/env tsx
/**
 * test-changed.ts — run the tests that a change can reach (`npm run test:changed`).
 *
 *   npm run test:changed                    # against main: the branch's commits and the working tree
 *   npm run test:changed -- HEAD            # only what is not committed yet
 *   npm run test:changed -- HEAD~1 --list   # name the files, run nothing
 *   npm run test:changed -- --cached        # leave out those that passed before on the same inputs (scripts/test-cached.ts)
 *   RUN_EXACT=1 npm run test:changed        # the same for the exact tier
 *
 * `vitest related` follows imports from the changed files to the tests. That misses a test that
 * reads source as text or imports it by a computed path, so those are added here: ALWAYS (scripts/test-inputs.ts), and any
 * test whose code names a changed file. For the loop while working on one change; the full tiers
 * still run once per batch (CLAUDE.md, "Tests").
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { runCached } from "./test-cached";
import { budgetLine } from "./test-budget";
import { ALWAYS } from "./test-inputs";

const ROOT = path.join(__dirname, "..");
const args = process.argv.slice(2);
const list = args.includes("--list");
const base = args.find((a) => !a.startsWith("-")) ?? "main";

const git = (...a: string[]): string[] => execFileSync("git", a, { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);

const from = git("merge-base", base, "HEAD")[0];
const changed = [...new Set([...git("diff", "--name-only", "--relative", from), ...git("ls-files", "--others", "--exclude-standard")])].sort();
if (changed.length === 0) {
  console.log(`nothing under descript/ changed since ${base}`);
  process.exit(0);
}

const missing = ALWAYS.filter((f) => !fs.existsSync(path.join(ROOT, f)));
if (missing.length) throw new Error(`test-changed: ALWAYS names tests that are gone: ${missing.join(", ")}`);

const code = (file: string): string => fs.readFileSync(path.join(ROOT, file), "utf8").replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
const tests = git("ls-files", "--cached", "--others", "--exclude-standard", "test").filter((f) => f.endsWith(".test.ts") && fs.existsSync(path.join(ROOT, f)));
const names = changed.map((f) => path.basename(f));
const naming = tests.filter((t) => {
  const c = code(t);
  return names.some((n) => c.includes(`/${n}"`) || c.includes(`"${n}"`));
});

const isSource = (f: string): boolean => /\.tsx?$/.test(f);
const untraced = changed.filter((f) => /^(test\/fixtures\/|vitest\.config|package(-lock)?\.json|tsconfig)|\.(json|yaml)$/.test(f));
if (untraced.length) console.log(`no imports lead from these to the tests that use them; run the full tier for them: ${untraced.join(", ")}`);

const inputs = [...new Set([...changed.filter((f) => isSource(f) && fs.existsSync(path.join(ROOT, f))), ...naming, ...ALWAYS])];
console.log(`${changed.length} file(s) changed since ${base}; ${budgetLine()}`);
if (!list && !args.includes("--cached")) process.exit(spawnSync("npx", ["vitest", "related", "--run", ...inputs], { cwd: ROOT, stdio: "inherit" }).status ?? 1);

void (async () => {
  const { createVitest } = await import("vitest/node");
  const vitest = await createVitest("test", { root: ROOT, watch: false, related: inputs.map((f) => path.join(ROOT, f)) });
  const files = (await vitest.getRelevantTestSpecifications()).map((s) => path.relative(ROOT, s.moduleId)).sort();
  await vitest.close();
  if (list) console.log(`${files.length} test file(s):\n${files.join("\n")}`);
  else process.exit(await runCached(process.env.RUN_EXACT ? "exact" : "default", { only: files }));
})();
