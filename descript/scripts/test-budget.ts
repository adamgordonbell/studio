#!/usr/bin/env tsx
/**
 * test-budget.ts — no default-tier test file may take long, unless scripts/slow-tests.ts says why
 * (`npm run test:budget`). Reads the recorded runs (scripts/test-history.ts); runs no test.
 *
 *   npm run test:budget                     # the whole tier; exit 1 when a file is over
 *   npm run test:budget -- test/a.test.ts   # only these files (the commit hook: the staged ones)
 *
 * A file's time is the median of its last three runs on a quiet machine, or the shortest of
 * its last three runs in this worktree, when that is less: a loaded machine only makes a test slower,
 * so a short time there counts, and a file just made cheap need not wait for a quiet run. A file with no quiet run is never over.
 *
 * It also holds the files whose passes cannot be kept (scripts/test-cached.ts) to the ones listed.
 */
import fs from "node:fs";
import path from "node:path";
import { ALWAYS_RUN, SLOW } from "./slow-tests";
import { history, median, trust } from "./test-history";
import { TestInputs } from "./test-inputs";
import { ROOT, type Run } from "./test-times-record";

export const FILE_MS = 5_000;
export const TEST_MS = 3_000;
/** What the tier should come down to: all its tests' time added up. */
export const TARGET_S = 400;

const s = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

/** The time the budget holds something to; undefined with no quiet run to go by. */
export function budgetMs(runs: (Run & { here?: boolean })[], ms: (r: Run) => number | undefined): number | undefined {
  const times = runs.flatMap((r) => { const t = ms(r); return t === undefined ? [] : [{ t, quiet: trust(r) === " ", here: r.here }]; });
  const quiet = times.filter((x) => x.quiet).slice(-3).map((x) => x.t);
  return quiet.length ? Math.min(median(quiet), ...times.filter((x) => x.here).slice(-3).map((x) => x.t)) : undefined;
}

/** What is over in one file, in words; null when it is within the budget, or not timed. */
export function over(runs: Run[], file: string): string | null {
  const whole = budgetMs(runs, (r) => r.files[file]?.ms);
  if (whole === undefined) return null;
  if (whole > FILE_MS) return `${s(whole)}, limit ${s(FILE_MS)} a file`;
  const last = runs.filter((r) => r.files[file]).at(-1)!;
  const slow = Object.keys(last.files[file].tests)
    .map((t) => ({ t, ms: budgetMs(runs.filter((r) => r.files[file]), (r) => r.files[file].tests[t] ?? 0) ?? 0 }))
    .sort((a, b) => b.ms - a.ms)[0];
  return slow && slow.ms > TEST_MS ? `"${slow.t}" ${s(slow.ms)}, limit ${s(TEST_MS)} a test` : null;
}

/** The files over the budget and not excused, of `files` or of the newest whole run. */
export function overBudget(runs: Run[], files?: string[]): { file: string; why: string }[] {
  const newest = runs.filter((r) => r.whole).at(-1);
  return (files ?? Object.keys(newest?.files ?? {}).filter((f) => fs.existsSync(path.join(ROOT, f))))
    .flatMap((file) => { const why = file in SLOW ? null : over(runs, file); return why ? [{ file, why }] : []; });
}

/** The default-tier files among `files` that run every time, with why. */
export function alwaysRun(files: string[]): { file: string; why: string }[] {
  const inputs = new TestInputs(ROOT, [], "");
  return files.flatMap((file) => { const why = inputs.always(file); return why ? [{ file, why }] : []; });
}

/** One line for other commands to print. */
export function budgetLine(): string {
  const bad = overBudget(history("default"));
  return bad.length ? `test budget: ${bad.length} file(s) over: ${bad.map((b) => b.file).join(", ")} (npm run test:budget)` : "test budget: every file within it or excused (npm run test:budget)";
}

function main(): number {
  const runs = history("default");
  const asked = process.argv.slice(2).map((f) => path.relative(ROOT, path.resolve(f))).filter((f) => f.endsWith(".test.ts"));
  if (process.argv.length > 2 && !asked.length) return 0;
  const bad = overBudget(runs, asked.length ? asked : undefined);
  for (const { file, why } of bad) console.log(`over the test budget: ${file}: ${why}`);
  if (bad.length) console.log(`Make it cheap (descript/CLAUDE.md, "Writing a test") and run it once, so its new time is known; or say in descript/scripts/slow-tests.ts why it cannot be.`);
  const tests = asked.length ? asked.filter((f) => fs.existsSync(path.join(ROOT, f))) : fs.readdirSync(path.join(ROOT, "test"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".test.ts")).map((f) => `test/${f}`);
  const always = alwaysRun(tests);
  const unlisted = always.filter((a) => !(a.file in ALWAYS_RUN));
  for (const { file, why } of unlisted) console.log(`runs every time: ${file}: ${why}`);
  if (unlisted.length) console.log("Reach our source through test/our-files.ts, so its passes can be kept (npm run test:cached); or say in descript/scripts/slow-tests.ts why it cannot.");
  const gone = Object.keys({ ...SLOW, ...ALWAYS_RUN }).filter((f) => !fs.existsSync(path.join(ROOT, f)));
  if (gone.length) console.log(`scripts/slow-tests.ts names files that are gone: ${gone.join(", ")}`);
  const failed = bad.length || gone.length || unlisted.length ? 1 : 0;
  if (asked.length) return failed;

  const done = Object.keys(SLOW).filter((f) => { const t = budgetMs(runs, (r) => r.files[f]?.ms); return t !== undefined && t < FILE_MS / 2 && !over(runs, f); });
  if (done.length) console.log(`cheap now, so they can come off scripts/slow-tests.ts: ${done.join(", ")}`);
  const whole = runs.filter((r) => r.whole && Object.keys(r.files).length);
  const now = (whole.filter((r) => trust(r) === " ").at(-1) ?? whole.at(-1));
  if (now) {
    const total = Object.values(now.files).reduce((n, f) => n + f.ms, 0) / 1000;
    console.log(`\nthe default tier: ${total.toFixed(0)} s of test time, target ${TARGET_S} s (${now.tests} tests, ${now.at.slice(0, 16)}Z${trust(now) === " " ? "" : ", not on a quiet machine"}); ${Object.keys(SLOW).length} files excused`);
    const before = whole.filter((r) => r.at < now.at && trust(r) !== "!").slice(-3);
    const grew = Object.entries(now.files).map(([f, v]) => {
      const was = before.flatMap((r) => r.files[f]?.ms ?? []);
      return { f, ms: v.ms - (was.length ? median(was) : 0), isNew: !was.length };
    }).filter((g) => g.ms > 1000).sort((a, b) => b.ms - a.ms).slice(0, 8);
    if (before.length && grew.length) console.log("grew most since the runs before it:");
    for (const g of before.length ? grew : []) console.log(`  +${s(g.ms)}  ${g.f}${g.isNew ? " (new)" : ""}`);
  }
  console.log(`${always.length} files run every time, ${always.reduce((n, a) => n + (budgetMs(runs, (r) => r.files[a.file]?.ms) ?? 0) / 1000, 0).toFixed(1)} s; the rest are left out by test:cached while nothing they read has changed`);
  return failed;
}

if (require.main === module) process.exit(main());
