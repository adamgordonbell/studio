/**
 * test-skipped.ts — what a test run did not prove, in one line at its end: the groups that were skipped
 * because this machine lacks something, and the tiers that were not asked for.
 *
 * A group that can be skipped says in its name what it needs: `describe.skipIf(!hasFfmpeg)("… [needs ffmpeg]")`
 * (the lint rule studio/skip-says-why). A plugin, like the times (scripts/test-times-record.ts), because
 * reporters named in the config give way to `--reporter`.
 */
import path from "node:path";
import type { Plugin } from "vitest/config";
import type { Reporter } from "vitest/node";
import { ROOT } from "./test-times-record";

/** What a test's full name says it needs. */
export const needs = (fullName: string): string[] => [...fullName.matchAll(/\[needs ([^\]]+)\]/g)].map((m) => m[1]);

/** One line, or none when nothing was left out. `skipped`: file → what its skipped tests need. */
export function notRunLine(skipped: ReadonlyMap<string, ReadonlySet<string>>, tiers: readonly string[]): string | null {
  const files = new Map<string, string[]>();
  for (const [file, what] of skipped) for (const w of what) files.set(w, [...(files.get(w) ?? []), path.basename(file).replace(/\.test\.ts$/, "")]);
  const groups = [...files].sort(([a], [b]) => a.localeCompare(b)).map(([what, names]) => `needs ${what} (${names.sort().join(", ")})`);
  const all = [...groups, ...tiers];
  return all.length ? `Not run: ${all.join(" · ")}` : null;
}

/** `tiers`: the tiers a whole run of this one leaves out, each with how to run it. */
export function sayNotRun(tiers: string[]): Plugin {
  return {
    name: "say-what-was-not-run",
    configureVitest({ vitest }) {
      const reporters = vitest.config.reporters as unknown[];
      // asked for each project, and each has loaded this module for itself
      if (reporters.some((r) => r && typeof r === "object" && "saysNotRun" in r)) return;
      const reporter: Reporter & { saysNotRun: true } = {
        saysNotRun: true,
        onTestRunEnd(modules) {
          const skipped = new Map<string, Set<string>>();
          for (const m of modules)
            for (const t of m.children.allTests("skipped"))
              for (const w of needs(t.fullName)) skipped.set(path.relative(ROOT, m.moduleId), (skipped.get(path.relative(ROOT, m.moduleId)) ?? new Set()).add(w));
          const line = notRunLine(skipped, tiers);
          if (line) console.log(line);
        },
      };
      reporters.push(reporter);
    },
  };
}
