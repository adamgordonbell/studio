#!/usr/bin/env tsx
/**
 * test-slow.ts — what is slow, from the runs already made (`npm run test:slow`); runs no test.
 *
 *   npm run test:slow                       # every tier: slowest tests and files, and the wall times
 *   npm run test:slow -- exact              # one tier: default, exact, heavy, browser
 *   npm run test:slow -- default --top 40 --runs 5
 *
 * A time is the median over the last `--runs` runs (10) that ran the file, in any worktree of this
 * repository. The best runs there are count alone: quiet ones, else ones whose load is not known
 * (`?`), else ones on a machine loaded over LOADED (`!`: read those as an order, not as seconds).
 */
import fs from "node:fs";
import path from "node:path";
import { history, LOADED, trust, typical, type Typical } from "./test-history";
import { LISTED_MS, ROOT, type Run, type Tier } from "./test-times-record";

const TIERS: Tier[] = ["default", "exact", "heavy", "browser"];
const args = process.argv.slice(2);
const option = (name: string, or: number): number => {
  const i = args.indexOf(name);
  return i < 0 ? or : Number(args[i + 1]);
};
const top = option("--top", 20), recent = option("--runs", 10);
const tiers = TIERS.some((t) => args.includes(t)) ? TIERS.filter((t) => args.includes(t)) : TIERS;

const secs = (ms: number): string => (ms / 1000).toFixed(1).padStart(7);
function table(title: string, rows: (Typical & { name: string })[]): void {
  console.log(`\n${title}`);
  for (const r of rows.sort((a, b) => b.ms - a.ms).slice(0, top)) console.log(`${secs(r.ms)} s${r.mark} ${r.name}  (${r.n} run${r.n === 1 ? "" : "s"})`);
}

for (const tier of tiers) {
  const runs = history(tier);
  console.log(`\n== ${tier}: ${runs.length ? `${runs.length} runs` : "no runs recorded yet"}`);
  if (!runs.length) continue;
  const last = new Map<string, Run>(); // a file's newest run says which tests it still has
  for (const r of runs) for (const f of Object.keys(r.files)) last.set(f, r);
  // gone, or moved to another tier since: not in the newest run of the whole one
  const newest = runs.filter((r) => r.whole && Object.keys(r.files).length).at(-1);
  const files = [...last.keys()].filter((f) => fs.existsSync(path.join(ROOT, f)) && (!newest || f in newest.files || last.get(f)!.at > newest.at));
  table("slowest files", files.map((f) => ({ name: f, ...typical(runs, (r) => r.files[f]?.ms, recent) })));
  table(`slowest tests (over ${LISTED_MS} ms)`, files.flatMap((f) => Object.keys(last.get(f)!.files[f].tests).map((t) => ({ name: `${f} > ${t}`, ...typical(runs, (r) => r.files[f]?.tests[t], recent) }))));
  const whole = runs.filter((r) => r.whole).slice(-recent);
  console.log(`\nwall time of the whole tier, oldest first (load at start and end; ! over ${LOADED}, ? not known)`);
  for (const r of whole) {
    const sum = Object.values(r.files).reduce((a, f) => a + f.ms, 0);
    console.log(`${secs(r.wallMs)} s${trust(r)} ${r.at.slice(0, 16)}Z ${r.head.padEnd(10)} ${r.load ? `load ${r.load.join(" → ")}` : `from a ${r.source}`}, ${r.tests} tests, ${(sum / 1000).toFixed(0)} s summed${r.failed ? `, ${r.failed} failed` : ""}`);
  }
}
