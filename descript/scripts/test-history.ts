/**
 * test-history.ts — reading the runs that scripts/test-times-record.ts wrote, from every worktree
 * of this repository. A new worktree starts with a copy of another's records, so a run is counted once
 * however many of them have it.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ROOT, type Run, type Tier } from "./test-times-record";

/** 1-minute load over which durations say as much about the machine as about the test. */
export const LOADED = 20;

const worktrees = (): string[] => execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: ROOT, encoding: "utf8" })
  .split("\n").filter((l) => l.startsWith("worktree ")).map((l) => path.join(l.slice("worktree ".length), "descript"));

/** Each run once: a run is known by when it began, on what commit, and how long it took. */
export function distinct<R extends Pick<Run, "at" | "head" | "wallMs">>(runs: readonly R[]): R[] {
  return [...new Map([...runs].reverse().map((r) => [`${r.at} ${r.head} ${r.wallMs}`, r])).values()].reverse();
}

/** `here`: of this worktree, whose files are the ones being asked about. */
export function history(tier: Tier): (Run & { here?: boolean })[] {
  const runs: (Run & { here?: boolean })[] = [];
  for (const dir of new Set([ROOT, ...worktrees()])) {
    const file = path.join(dir, ".test-times", `${tier}.jsonl`);
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      try {
        if (line) runs.push({ ...(JSON.parse(line) as Run), here: dir === ROOT });
      } catch {
        // a line cut short by a stopped run
      }
    }
  }
  return distinct(runs).sort((a, b) => a.at.localeCompare(b.at));
}

/** " " a quiet machine, "?" load not known, "!" loaded */
export type Trust = " " | "?" | "!";
export const trust = (r: Run): Trust => (!r.load ? "?" : Math.max(...r.load) > LOADED ? "!" : " ");
export interface Typical { ms: number; mark: Trust; n: number }
export const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
/** The median of a time over the most trustworthy of the runs that have it. */
export function typical(runs: Run[], ms: (r: Run) => number | undefined, recent = 10): Typical {
  const has = runs.filter((r) => ms(r) !== undefined);
  const mark = ([" ", "?", "!"] as const).find((t) => has.some((r) => trust(r) === t)) ?? "!";
  const used = has.filter((r) => trust(r) === mark).slice(-recent);
  return { ms: median(used.map((r) => ms(r)!)), mark, n: used.length };
}
