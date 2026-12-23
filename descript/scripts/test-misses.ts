/**
 * test-misses.ts — why kept passes did not hold (scripts/test-cached.ts): which part of a test
 * file's inputs changed since a run it passed in, and the same for a whole tier in a few lines.
 */
import { median, trust } from "./test-history";
import type { Parts } from "./test-inputs";
import type { Run } from "./test-times-record";

/** The inputs of one run, each part by the start of its hash. */
export interface Snapshot { id: string; parts: Record<string, string> }
export interface Miss { file: string; changed: string[]; at?: string; other?: string }

/** Of each file, what changed since the run it passed in that had the most in common with now. */
export function reasons(files: { file: string; parts: Parts }[], passes: { file: string; at: string; inputs?: string }[], snapshots: Map<string, Snapshot>): Miss[] {
  const ids = new Map<string, Map<string, string>>(); // file → snapshot → when it last passed on it
  for (const p of passes) if (p.inputs && snapshots.has(p.inputs)) (ids.get(p.file) ?? ids.set(p.file, new Map()).get(p.file)!).set(p.inputs, p.at);
  const ever = new Set(passes.map((p) => p.file));
  return files.map(({ file, parts }) => {
    let best: Miss | undefined;
    for (const [id, at] of [...(ids.get(file) ?? [])].reverse()) {
      const was = snapshots.get(id)!.parts;
      const changed = [...parts].filter(([n, h]) => was[n] !== h.slice(0, 10)).map(([n]) => n);
      if (!best || changed.length < best.changed.length) best = { file, changed, at };
    }
    if (!best) return { file, changed: [], other: ever.has(file) ? "it passed before inputs were kept part by part" : "it has not passed here yet" };
    return best.changed.length ? best : { ...best, other: "it no longer depends on something it did, or runs in another pool" };
  });
}

/** Most of a tier: what a part must reach to be called an input of every test. */
export const NEARLY_ALL = 0.9;

/** A config's name without which files its options are for: one edit of it reaches every pool. */
const whole = (part: string): string => part.replace(/ \(its options.*$/, "");

/** The changed parts that explain the misses, widest first, each with the files no line before it did. */
export function causes(missed: Miss[]): { part: string; files: number }[] {
  const out: { part: string; files: number }[] = [];
  let left = missed.filter((m) => m.changed.length);
  while (left.length) {
    const count = new Map<string, number>();
    for (const m of left) for (const c of new Set(m.changed.map(whole))) count.set(c, (count.get(c) ?? 0) + 1);
    const [part, files] = [...count].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
    out.push({ part, files });
    left = left.filter((m) => !m.changed.some((c) => whole(c) === part));
  }
  return out;
}

/** The causes in words, at most `most` lines; `of`: the tier's files whose passes can be kept. */
export function said(missed: Miss[], of: number, most = 6): string[] {
  const all = causes(missed);
  const lines = all.slice(0, most).map(({ part, files }) => (files >= of * NEARLY_ALL && of > 1
    ? `  !! ${part} changed, an input of nearly every test: ${files} rerun. Not meant? Undo it and run again`
    : `  ${files} rerun: ${part} changed`));
  if (all.length > most) lines.push(`  ${all.slice(most).reduce((n, c) => n + c.files, 0)} rerun: ${all.length - most} other changes (--list names them)`);
  const others = new Map<string, number>();
  for (const m of missed) if (m.other) others.set(m.other, (others.get(m.other) ?? 0) + 1);
  return [...lines, ...[...others].map(([why, n]) => `  ${n} run: ${why}`)];
}

/** How long so much test time takes, by what whole runs managed side by side. */
export function expected(runs: Run[], seconds: number): string {
  const whole = runs.filter((r) => r.whole && r.wallMs > 0);
  const quiet = whole.filter((r) => trust(r) === " ");
  const at = (quiet.length ? quiet : whole).slice(-5).map((r) => Object.values(r.files).reduce((n, f) => n + f.ms, 0) / r.wallMs);
  const wall = seconds / Math.max(1, at.length ? median(at) : 1) + 5; // and the start
  return wall < 90 ? `${Math.round(wall)} s` : `${(wall / 60).toFixed(wall < 570 ? 1 : 0)} min`;
}

/** Whether a change to `file` can be what changed `part`: the file, a file of its folder, or a setting it holds. */
export const partOf = (part: string, file: string): boolean =>
  part === file || file.startsWith(`${part}/`) || part.startsWith(`${file} (`) || (file === "package-lock.json" && part.startsWith("the package "));

/** Of `staged`, the files nearly every test depends on, with how many tests will run again for each.
 *  A config or lockfile counts for the tests whose own part of it changed; `missed` says which. */
export function wide(staged: string[], files: { file: string; parts: Parts }[], missed: Miss[]): { file: string; tests: string[] }[] {
  const settings = /(^|\/)(package(-lock)?\.json|tsconfig\.json|(vitest|playwright)\.config\.ts)$/;
  return staged.map((file) => ({
    file,
    tests: settings.test(file)
      ? missed.filter((m) => m.changed.some((c) => partOf(c, file))).map((m) => m.file)
      : files.filter((f) => [...f.parts.keys()].some((p) => partOf(p, file))).map((f) => f.file),
  })).filter((w) => files.length > 1 && w.tests.length >= files.length * NEARLY_ALL);
}
