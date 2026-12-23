#!/usr/bin/env tsx
/**
 * test-budget.ts — no test file of the default or the exactness tier may take long, unless
 * scripts/slow-tests.ts says why (`npm run test:budget`). Reads the recorded runs (scripts/test-history.ts); runs no test.
 *
 *   npm run test:budget                     # the whole tier; exit 1 when a file is over
 *   npm run test:budget -- exact            # the same for the exactness tier, whose limits are wider
 *   npm run test:budget -- test/a.test.ts   # only these files, in each tier that has them (the commit hook: the staged ones)
 *
 * A file's time is the median of its last three runs on a quiet machine, or the shortest of
 * its last three runs in this worktree, when that is less: a loaded machine only makes a test slower,
 * so a short time there counts, and a file just made cheap need not wait for a quiet run. A file with no quiet run is never over.
 *
 * It also holds the files whose passes cannot be kept (scripts/test-cached.ts) to the ones listed.
 */
import fs from "node:fs";
import path from "node:path";
import { ALWAYS_RUN, SLOW, SLOW_EXACT } from "./slow-tests";
import { history, median, trust } from "./test-history";
import { TestInputs } from "./test-inputs";
import { EVAL_TESTS, EXACT_TESTS, HEAVY_TESTS, SLICED_TESTS } from "./test-tiers";
import { ROOT, type Run } from "./test-times-record";

type BudgetTier = "default" | "exact";
/** `target`: what the tier should come down to, or stay under: all its tests' time added up, in seconds. */
export interface Budget { file: number; test: number; target: number; slow: Record<string, string> }
export const BUDGET: Record<BudgetTier, Budget> = {
  default: { file: 5_000, test: 3_000, target: 400, slow: SLOW },
  // times are taken from whole-tier runs, where every worker is busy: a file that takes 30 s alone
  // reads 35 to 45 s there, so the limit is set for the tier run, not the file alone
  exact: { file: 50_000, test: 25_000, target: 900, slow: SLOW_EXACT },
};
const has = (tier: BudgetTier, f: string): boolean => (tier === "exact" ? [...EXACT_TESTS, ...SLICED_TESTS] : [...EXACT_TESTS, ...HEAVY_TESTS, ...EVAL_TESTS]).includes(f) === (tier === "exact");

const s = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

/** The time the budget holds something to; undefined with no quiet run to go by. */
export function budgetMs(runs: (Run & { here?: boolean })[], ms: (r: Run) => number | undefined): number | undefined {
  const times = runs.flatMap((r) => { const t = ms(r); return t === undefined ? [] : [{ t, quiet: trust(r) === " ", here: r.here }]; });
  const quiet = times.filter((x) => x.quiet).slice(-3).map((x) => x.t);
  return quiet.length ? Math.min(median(quiet), ...times.filter((x) => x.here).slice(-3).map((x) => x.t)) : undefined;
}

/** What is over in one file, in words; null when it is within the budget, or not timed. */
export function over(runs: Run[], file: string, limit = BUDGET.default): string | null {
  const whole = budgetMs(runs, (r) => r.files[file]?.ms);
  if (whole === undefined) return null;
  if (whole > limit.file) return `${s(whole)}, limit ${s(limit.file)} a file`;
  const last = runs.filter((r) => r.files[file]).at(-1)!;
  const slow = Object.keys(last.files[file].tests)
    .map((t) => ({ t, ms: budgetMs(runs.filter((r) => r.files[file]), (r) => r.files[file].tests[t] ?? 0) ?? 0 }))
    .sort((a, b) => b.ms - a.ms)[0];
  return slow && slow.ms > limit.test ? `"${slow.t}" ${s(slow.ms)}, limit ${s(limit.test)} a test` : null;
}

/** The files over the budget and not excused, of `files` or of the newest whole run. */
export function overBudget(runs: Run[], files?: string[], limit = BUDGET.default): { file: string; why: string }[] {
  const newest = runs.filter((r) => r.whole).at(-1);
  return (files ?? Object.keys(newest?.files ?? {}).filter((f) => fs.existsSync(path.join(ROOT, f))))
    .flatMap((file) => { const why = file in limit.slow ? null : over(runs, file, limit); return why ? [{ file, why }] : []; });
}

/** The default-tier files among `files` that run every time, with why. */
export function alwaysRun(files: string[]): { file: string; why: string }[] {
  const inputs = new TestInputs(ROOT);
  return files.flatMap((file) => { const why = inputs.always(file); return why ? [{ file, why }] : []; });
}

/** One line for other commands to print. */
export function budgetLine(): string {
  const bad = overBudget(history("default")).filter((b) => has("default", b.file));
  return bad.length ? `test budget: ${bad.length} file(s) over: ${bad.map((b) => b.file).join(", ")} (npm run test:budget)` : "test budget: every file within it or excused (npm run test:budget)";
}

/** Says what is over in one tier; whether anything is. */
function checkTier(tier: BudgetTier, asked: string[]): boolean {
  const limit = BUDGET[tier];
  const runs = history(tier);
  const newest = Object.keys(runs.filter((r) => r.whole).at(-1)?.files ?? {});
  const bad = overBudget(runs, (asked.length ? asked : newest).filter((f) => has(tier, f) && fs.existsSync(path.join(ROOT, f))), limit);
  const named = tier === "exact" ? "exactness " : "";
  for (const { file, why } of bad) console.log(`over the ${named}test budget: ${file}: ${why}`);
  if (bad.length) console.log(`Make it cheap (descript/CLAUDE.md, "Writing a test") and run it once, so its new time is known; or say in descript/scripts/slow-tests.ts why it cannot be.`);
  if (asked.length) return bad.length > 0;

  const done = Object.keys(limit.slow).filter((f) => { const t = budgetMs(runs, (r) => r.files[f]?.ms); return t !== undefined && t < limit.file / 2 && !over(runs, f, limit); });
  if (done.length) console.log(`cheap now, so they can come off scripts/slow-tests.ts: ${done.join(", ")}`);
  const whole = runs.filter((r) => r.whole && Object.keys(r.files).length);
  const now = (whole.filter((r) => trust(r) === " ").at(-1) ?? whole.at(-1));
  if (now) {
    const total = Object.values(now.files).reduce((n, f) => n + f.ms, 0) / 1000;
    console.log(`\nthe ${tier === "exact" ? "exactness" : tier} tier: ${total.toFixed(0)} s of test time, target ${limit.target} s (${now.tests} tests, ${now.at.slice(0, 16)}Z${trust(now) === " " ? "" : ", not on a quiet machine"}); ${Object.keys(limit.slow).length} files excused`);
    const before = whole.filter((r) => r.at < now.at && trust(r) !== "!").slice(-3);
    const grew = Object.entries(now.files).map(([f, v]) => {
      const was = before.flatMap((r) => r.files[f]?.ms ?? []);
      return { f, ms: v.ms - (was.length ? median(was) : 0), isNew: !was.length };
    }).filter((g) => g.ms > 1000).sort((a, b) => b.ms - a.ms).slice(0, 8);
    if (before.length && grew.length) console.log("grew most since the runs before it:");
    for (const g of before.length ? grew : []) console.log(`  +${s(g.ms)}  ${g.f}${g.isNew ? " (new)" : ""}`);
  }
  return bad.length > 0;
}

function main(): number {
  const args = process.argv.slice(2);
  const tier = (["default", "exact"] as const).find((t) => args.includes(t));
  const asked = args.map((f) => path.relative(ROOT, path.resolve(f))).filter((f) => f.endsWith(".test.ts"));
  if (args.length && !tier && !asked.length) return 0;
  // files are held to every tier that has them; the whole check is of one tier
  const tiers: BudgetTier[] = tier ? [tier] : asked.length ? ["default", "exact"] : ["default"];
  const bad = tiers.filter((t) => checkTier(t, asked)).length > 0;
  const gone = Object.keys({ ...SLOW, ...SLOW_EXACT, ...ALWAYS_RUN }).filter((f) => !fs.existsSync(path.join(ROOT, f)));
  if (gone.length) console.log(`scripts/slow-tests.ts names files that are gone: ${gone.join(", ")}`);

  const tests = asked.length ? asked.filter((f) => fs.existsSync(path.join(ROOT, f))) : fs.readdirSync(path.join(ROOT, "test"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".test.ts")).map((f) => `test/${f}`);
  const always = alwaysRun(tests);
  const unlisted = always.filter((a) => !(a.file in ALWAYS_RUN));
  for (const { file, why } of unlisted) console.log(`runs every time: ${file}: ${why}`);
  if (unlisted.length) console.log("Reach our source through test/our-files.ts, so its passes can be kept (npm run test:cached); or say in descript/scripts/slow-tests.ts why it cannot.");
  if (!asked.length) {
    const runs = history("default");
    console.log(`${always.length} files run every time, ${always.reduce((n, a) => n + (budgetMs(runs, (r) => r.files[a.file]?.ms) ?? 0) / 1000, 0).toFixed(1)} s; the rest are left out by test:cached while nothing they read has changed`);
  }
  return bad || gone.length || unlisted.length ? 1 : 0;
}

if (require.main === module) process.exit(main());
