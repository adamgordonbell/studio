/**
 * test-times-record.ts — every test run leaves its durations behind, so what is slow is read, not
 * measured again (`npm run test:slow`, scripts/test-slow.ts).
 *
 * One line of JSON per run is added to `.test-times/<tier>.jsonl` (not committed; each worktree has
 * its own, and test:slow reads them all). The vitest tiers write through the plugin below, whatever
 * `--reporter` a run is given; the browser specs through the Playwright reporter
 * (scripts/playwright-times.ts), which a `--reporter` on the command line replaces.
 * Failing to write never fails a run.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Plugin } from "vitest/config";
import type { Reporter } from "vitest/node";

export const ROOT = path.join(__dirname, "..");
export type Tier = "default" | "exact" | "heavy" | "browser";
/** Runs kept per tier. */
const KEEP = 60;
/** Tests under this are counted, not listed: a run is ~3,300 tests, most of them a millisecond or two. */
export const LISTED_MS = 20;

export interface FileTimes { ms: number; n: number; tests: Record<string, number> }
export interface Run {
  at: string;
  head: string;
  /** 1-minute load when the run began and ended; null when nobody wrote it down */
  load: [number, number] | null;
  /** where the times come from, when not from a run recorded as it happened ("transcript", "log") */
  source?: string;
  wallMs: number;
  /** the whole tier, no file or name picked out */
  whole: boolean;
  tests: number;
  failed: number;
  files: Record<string, FileTimes>;
}

const head = (): string => {
  try {
    const git = (...a: string[]) => execFileSync("git", a, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return git("rev-parse", "--short", "HEAD") + (git("status", "--porcelain", "--untracked-files=no", ".") ? "+" : "");
  } catch {
    return "?";
  }
};

/** Collects one run: made when it starts, `add` per finished test, `save` at the end. */
export class RunRecord {
  private readonly at = new Date();
  private readonly load = os.loadavg()[0];
  private readonly files: Record<string, FileTimes> = {};
  private failed = 0;
  private count = 0;

  add(file: string, test: string, ms: number, ok: boolean): void {
    const f = (this.files[path.relative(ROOT, file)] ??= { ms: 0, n: 0, tests: {} });
    f.ms = Math.round(f.ms + ms);
    f.n++;
    this.count++;
    if (!ok) this.failed++;
    if (ms >= LISTED_MS) f.tests[test] = Math.round(ms);
  }

  save(tier: Tier, whole: boolean): void {
    if (this.count === 0) return;
    const run: Run = {
      at: this.at.toISOString(), head: head(), load: [this.load, os.loadavg()[0]].map((l) => Math.round(l * 10) / 10) as [number, number],
      wallMs: Date.now() - this.at.getTime(), whole, tests: this.count, failed: this.failed, files: this.files,
    };
    try {
      append(tier, run);
    } catch (e) {
      console.warn(`test times not recorded: ${(e as Error).message}`);
    }
  }
}

export function append(tier: Tier, run: Run): void {
  const file = path.join(ROOT, ".test-times", `${tier}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(run)}\n`);
  const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
  if (lines.length <= KEEP * 1.5) return;
  fs.writeFileSync(`${file}.${process.pid}.tmp`, `${lines.slice(-KEEP).join("\n")}\n`);
  fs.renameSync(`${file}.${process.pid}.tmp`, file);
}

/** The vitest half, a plugin because reporters named in the config give way to `--reporter`. */
export function recordTimes(tier: Tier): Plugin {
  return {
    name: "record-test-times",
    configureVitest({ vitest }) {
      const reporters = vitest.config.reporters as unknown[];
      // asked for each project, and each has loaded this config, and this module, for itself
      if (reporters.some((r) => r && typeof r === "object" && "recordsTimes" in r)) return;
      let run = new RunRecord();
      const reporter: Reporter & { recordsTimes: true } = {
        recordsTimes: true,
        onTestRunStart: () => void (run = new RunRecord()),
        onTestRunEnd(modules) {
          for (const m of modules) {
            for (const t of m.children.allTests()) {
              const { state } = t.result();
              if (state === "passed" || state === "failed") run.add(m.moduleId, t.fullName, t.diagnostic()?.duration ?? 0, state === "passed");
            }
          }
          const { related, testNamePattern, project } = vitest.config;
          const { filenamePattern } = vitest as unknown as { filenamePattern?: string[] }; // not in its types
          run.save(tier, process.env.TEST_TIMES_WHOLE === "1" || !filenamePattern?.length && !related?.length && !testNamePattern && !project?.length);
        },
      };
      reporters.push(reporter);
    },
  };
}
