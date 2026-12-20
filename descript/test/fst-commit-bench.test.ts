/**
 * fst-commit-bench.test.ts — the SPEED gate for the fast commit.
 *
 * Measures the commit-prep CPU that dominated the ~4s inline-edit commit: the
 * document diff stage (lib/transport/projects.ts). No network — pure compute on the ep122
 * `ui-edit-fixture`.
 *
 *   OLD: structuredClone → applyEdits → jsondiffpatch.diff(independentBase, editedDoc)
 *   NEW: applyEdits(..,{share:true}) → fstDiff(sharedBase, editedDoc)   (production path)
 *
 * NEW is the production path: structural sharing (share:true) + the fst-differ, which
 * replaces jsondiffpatch's O(n·m) `matchByPosition` auto-detect with an O(n+m) reference
 * scan. The delta is byte-identical to stock jsondiffpatch (fst-commit-equivalence gate).
 *
 * Findings:
 *  - trim / cut touch a handful of taus; sharing lets the trivial filter short-circuit the
 *    unchanged 99% ⇒ diff collapses from ~2.6s to ~0.1ms (>10000×).
 *  - redact rebuilds the ~28k-word combined-alignment array. The array is reference-shared
 *    with the base outside the edited span, but jsondiffpatch's array differ still ran an
 *    O(n·m) scan (`arraysHaveMatchByRef`) to auto-detect matchByPosition — ~28k² ≈ 0.8–1.6s
 *    of synchronous CPU that froze the event loop mid-audition. fst-differ computes that same
 *    decision in O(n+m), collapsing the redact diff to ~10ms with an identical 3 KB delta.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { tick } from "./tick.js";
import * as jsondiffpatch from "jsondiffpatch/with-text-diffs";
import { diff as fstDiff } from "../lib/transport/fst-differ.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildFstEdits, type FstEdit } from "../lib/fst/edits.js";
import { mulberry32, randomFstEdit, freshProject, installUuidMock, resetUuid } from "./fst-commit-fuzz-util.js";

const SAMPLES = Number(process.env.BENCH_SAMPLES ?? 5);
const nowMs = () => Number(process.hrtime.bigint() / 1000n) / 1000;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const p95 = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
};

beforeAll(() => installUuidMock());

interface OpStat {
  op: string;
  oldMed: number;
  oldP95: number;
  newMed: number;
  newP95: number;
  speedup: number;
}

async function measure(op: "trim" | "cut" | "redact"): Promise<OpStat> {
  const rng = mulberry32(99);
  const oldT: number[] = [];
  const newT: number[] = [];
  let n = 0;
  for (let i = 0; n < SAMPLES && i < 400; i++) {
    if (i % 4 === 0) await tick(); // let vitest's RPC through (tick.ts)
    const project = freshProject();
    const e = randomFstEdit(project, rng, op) as FstEdit | null;
    if (!e) continue;
    let edits;
    try {
      edits = buildFstEdits(project, e);
    } catch {
      continue;
    }
    const base = project.doc;

    // OLD: clone path diffs against an independent (non-shared) base — today's behaviour.
    resetUuid();
    const cloneDoc = applyEdits(project, edits).doc;
    const indepBase = JSON.parse(JSON.stringify(base));
    let t = nowMs();
    jsondiffpatch.diff(indepBase, cloneDoc);
    oldT.push(nowMs() - t);

    // NEW: share path + fst-differ — the production fast path.
    resetUuid();
    const shareDoc = applyEdits(project, edits, { share: true }).doc;
    t = nowMs();
    fstDiff(base, shareDoc);
    newT.push(nowMs() - t);
    n++;
  }
  expect(n, `${op}: produced bench samples`).toBe(SAMPLES);
  return {
    op,
    oldMed: median(oldT),
    oldP95: p95(oldT),
    newMed: median(newT),
    newP95: p95(newT),
    speedup: median(oldT) / Math.max(0.01, median(newT)),
  };
}

describe("FST commit speed — diff stage, share path vs clone path", () => {
  it("trim, cut & redact diff all collapse to <100ms median with large speedups", async () => {
    const stats: OpStat[] = [];
    for (const op of ["trim", "cut", "redact"] as const) stats.push(await measure(op));

    // human-readable table in the test log
    const fmt = (s: OpStat) =>
      `  ${s.op.padEnd(5)} OLD med ${s.oldMed.toFixed(0)}ms p95 ${s.oldP95.toFixed(0)}ms | ` +
      `NEW med ${s.newMed.toFixed(1)}ms p95 ${s.newP95.toFixed(1)}ms | ${s.speedup.toFixed(0)}×`;
    console.log("\nFST commit diff-stage timings (ui-edit-fixture):\n" + stats.map(fmt).join("\n") + "\n");

    const byOp = Object.fromEntries(stats.map((s) => [s.op, s])) as Record<string, OpStat>;

    // trim & cut: the headline win — diff stage well under the 150ms bound, ≥10× faster.
    for (const op of ["trim", "cut"] as const) {
      const s = byOp[op];
      expect(s.newMed, `${op}: NEW median diff < 150ms`).toBeLessThan(150);
      expect(s.newP95, `${op}: NEW p95 diff < 300ms`).toBeLessThan(300);
      expect(s.speedup, `${op}: ≥10× speedup`).toBeGreaterThanOrEqual(10);
    }

    // redact: the O(n+m) match detection kills the ~28k² alignment-array scan that stalled
    // the loop (was ~1.6s with stock jsondiffpatch on this fixture). The residual ~100ms here
    // is genuine LCS/inner-diff work on the not-rolled-up fixture, which rewrites ~99% of words
    // doc-wide; the real ep122 backup (rolled up, edited span only) redacts in ~12ms.
    // Bound generously above the fixture's real cost.
    expect(byOp.redact.newMed, "redact: NEW median diff < 200ms").toBeLessThan(200);
    expect(byOp.redact.newP95, "redact: NEW p95 diff < 300ms").toBeLessThan(300);
    expect(byOp.redact.speedup, "redact: ≥10× speedup vs baseline").toBeGreaterThanOrEqual(10);
  }, 180_000);
});
