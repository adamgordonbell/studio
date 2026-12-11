/**
 * clean-into-descript-gate.test.ts — the pre-flight reject gate (preflightGate).
 *
 * Pure over a LiftResult: the pre-write decision the replace-sequence-transcript CLI makes
 * before touching Descript. Refuse on any insert (0:N, no audio) or a deletion flood
 * (discourse-repair leaked in); warn on redistribute (timing fallback fired). Synthetic lifts —
 * no real diff needed; we're testing the gate's classification, not the lift.
 */
import { describe, it, expect } from "vitest";
import { preflightGate, type LiftResult, type LiftedWord } from "../lib/clean-into-descript.js";
import type { FormattedWord } from "../lib/types.js";

const w = (bare: string): FormattedWord => ({ bare, formatted: bare, trailing: " ", startTime: 0, endTime: 0.3 });
const cell = (kind: LiftedWord["kind"]): LiftedWord => ({ kind, sources: [w("x")], word: w("x") });
const lift = (over: Partial<LiftResult> = {}): LiftResult => ({
  lifted: [], words: [], deletions: [], unsupported: [], skipped: [], ...over,
});

describe("preflightGate", () => {
  it("passes a clean in-scope lift (equal + corrections, no inserts, no flood)", () => {
    const v = preflightGate(lift({ lifted: [cell("equal"), cell("equal"), cell("correction")] }));
    expect(v.ok).toBe(true);
    expect(v.errors).toEqual([]);
    expect(v.warnings).toEqual([]);
    expect(v.stats.correction).toBe(1);
  });

  it("rejects any unsupported insert (0:N — a word with no audio)", () => {
    const v = preflightGate(lift({
      lifted: [cell("equal")],
      unsupported: [{ before: [], after: ["brand", "new"], reason: "insert (no audio)" }],
    }));
    expect(v.ok).toBe(false);
    expect(v.errors.join(" ")).toMatch(/unsupported/i);
    expect(v.errors.join(" ")).toMatch(/brand new/);
  });

  it("rejects a deletion flood (discourse-repair) but accepts a handful in-scope", () => {
    const flood = lift({ deletions: Array.from({ length: 40 }, () => ({ sources: [w("um")] })) });
    expect(preflightGate(flood).ok).toBe(false);
    expect(preflightGate(flood).errors.join(" ")).toMatch(/discourse-repair/);

    const handful = lift({ deletions: Array.from({ length: 3 }, () => ({ sources: [w("a")] })) });
    expect(preflightGate(handful).ok).toBe(true);
  });

  it("--allow-discourse bypasses the deletion flood", () => {
    const flood = lift({ deletions: Array.from({ length: 40 }, () => ({ sources: [w("um")] })) });
    expect(preflightGate(flood, { allowDiscourse: true }).ok).toBe(true);
  });

  it("respects a custom maxDeletions threshold", () => {
    const l = lift({ deletions: Array.from({ length: 10 }, () => ({ sources: [w("a")] })) });
    expect(preflightGate(l, { maxDeletions: 5 }).ok).toBe(false);
    expect(preflightGate(l, { maxDeletions: 20 }).ok).toBe(true);
  });

  it("warns (does not reject) on redistribute — the timing fallback fired", () => {
    const v = preflightGate(lift({ lifted: [cell("equal"), cell("redistribute"), cell("redistribute")] }));
    expect(v.ok).toBe(true);
    expect(v.warnings.join(" ")).toMatch(/redistribute/);
    expect(v.stats.redistribute).toBe(2);
  });

  // ── anchor-density floor: reject inputs Myers can't safely align (rewrites) ──
  const cells = (n: number, kind: LiftedWord["kind"]) => Array.from({ length: n }, () => cell(kind));

  it("rejects a low-anchor transform (a rewrite Myers can't align)", () => {
    // 40 cells, only 10 anchored (25%) — well below the 50% floor
    const v = preflightGate(lift({ lifted: [...cells(10, "equal"), ...cells(30, "redistribute")] }));
    expect(v.ok).toBe(false);
    expect(v.errors.join(" ")).toMatch(/rewrite, not a clean/);
    expect(v.stats.anchorRatio).toBeCloseTo(0.25);
  });

  it("passes a high-anchor clean (mostly equal, a few corrections)", () => {
    const v = preflightGate(lift({ lifted: [...cells(38, "equal"), ...cells(2, "correction")] }));
    expect(v.ok).toBe(true);
    expect(v.stats.anchorRatio).toBeCloseTo(0.95);
  });

  it("skips the anchor floor on tiny inputs (too small to judge)", () => {
    // 20% anchored but only 5 cells (< MIN_CELLS_FOR_ANCHOR_CHECK) — not judged a rewrite
    const v = preflightGate(lift({ lifted: [cell("equal"), ...cells(4, "correction")] }));
    expect(v.ok).toBe(true);
  });

  it("respects a custom minAnchorRatio", () => {
    const l = lift({ lifted: [...cells(25, "equal"), ...cells(15, "correction")] }); // 62.5% anchored
    expect(preflightGate(l).ok).toBe(true); // default 0.5 → passes
    expect(preflightGate(l, { minAnchorRatio: 0.7 }).ok).toBe(false); // stricter → rejects
  });
});
