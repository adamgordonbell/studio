/**
 * fst-differ — jsondiffpatch tuned for the incremental commit diff.
 *
 * The commit path diffs the whole ~28k-word document (lib/transport/projects.ts,
 * split-doc-for-commits.ts). jsondiffpatch's array differ (0.7.x) begins by
 * auto-detecting `matchByPosition`: when no `objectHash` is configured it calls
 * `arraysHaveMatchByRef`, an O(n·m) double loop over the array to decide whether any
 * item recurs at a different index. On the combined-alignment array (length ~28k) a
 * length-preserving redact has no cross-position reference match, so that scan runs to
 * completion — ~28k² comparisons, ~0.8–1.6s of synchronous CPU that froze the event loop
 * mid-audition (docs/edit-latency.md).
 *
 * This module replaces ONLY that per-array `matchByPosition` decision with an O(n+m)
 * reference scan, for arrays large enough that the quadratic scan hurts. The boolean it
 * feeds the stock filter is exactly what `arraysHaveMatchByRef` would have returned, so the
 * emitted delta is byte-identical to the untuned differ — verified by the equivalence and
 * bench suites. Everything else (text diffs, object/trivial filters, patch/reverse) is the
 * unmodified `jsondiffpatch/with-text-diffs` behaviour.
 */
import * as jsondiffpatch from "jsondiffpatch/with-text-diffs";

export type Delta = jsondiffpatch.Delta;

// Only intercept arrays where the stock O(n·m) scan is actually expensive. Below this the
// scan is trivial and the stock early-exit is cheaper than building the reference maps.
const QUADRATIC_SCAN_GATE = 1 << 20; // len1 * len2 threshold (~1024×1024)

/**
 * True iff some item recurs at a *different* index across the two arrays — i.e. exactly
 * what jsondiffpatch's private `arraysHaveMatchByRef` returns, but in O(n+m) via reference
 * maps instead of the O(n·m) double loop. NaN is treated as never-matching to mirror the
 * stock `===` comparison (Map keying would otherwise collapse NaN to a single key).
 */
function hasCrossPositionRefMatch(a: unknown[], b: unknown[]): boolean {
  const firstIndex = new Map<unknown, number>();
  const seenMultiple = new Set<unknown>();
  for (let i = 0; i < a.length; i++) {
    const v = a[i];
    if (typeof v === "number" && v !== v) continue; // NaN: never === anything
    if (firstIndex.has(v)) seenMultiple.add(v);
    else firstIndex.set(v, i);
  }
  for (let j = 0; j < b.length; j++) {
    const v = b[j];
    if (typeof v === "number" && v !== v) continue;
    if (!firstIndex.has(v)) continue;
    if (seenMultiple.has(v) || firstIndex.get(v) !== j) return true;
  }
  return false;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Ctx = any;

function makeFstDiffPatcher() {
  const dp = jsondiffpatch.create({});
  const diffPipe = dp.processor.pipe("diff");
  const idx = diffPipe.indexOf("arrays");
  const stockArraysFilter = diffPipe.filters[idx];

  const fastArraysFilter = function fastArraysDiffFilter(context: Ctx) {
    const left = context.left as unknown[] | undefined;
    const right = context.right as unknown[] | undefined;
    if (
      context.leftIsArray &&
      left &&
      right &&
      !context.options?.objectHash &&
      typeof context.options?.matchByPosition !== "boolean" &&
      left.length * right.length > QUADRATIC_SCAN_GATE
    ) {
      // Pre-decide matchByPosition for THIS array only. Options inherit through the
      // prototype so no shared state is mutated; children captured this override at push
      // time, so reset them to the shared options afterward (they must auto-detect their
      // own).
      const shared = context.options;
      const scoped = Object.create(shared);
      scoped.matchByPosition = !hasCrossPositionRefMatch(left, right);
      context.options = scoped;
      stockArraysFilter(context);
      context.options = shared;
      if (context.children) for (const child of context.children) child.options = shared;
      return;
    }
    return stockArraysFilter(context);
  };
  fastArraysFilter.filterName = "arrays";
  diffPipe.filters[idx] = fastArraysFilter;
  return dp;
}

const fstDiffPatcher = makeFstDiffPatcher();

/** Drop-in for `jsondiffpatch.diff` — byte-identical delta, O(n+m) array match detection. */
export function diff(left: unknown, right: unknown): jsondiffpatch.Delta {
  return fstDiffPatcher.diff(left, right);
}

/** The stock `with-text-diffs` patch, exposed so callers use one differ instance. */
export function patch(left: unknown, delta: jsondiffpatch.Delta): unknown {
  return fstDiffPatcher.patch(left, delta);
}
