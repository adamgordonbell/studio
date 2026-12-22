/**
 * fix-ops.test.ts — the fix-type table (lib/fst/fix-ops.ts) is held to the code.
 *
 *   - every edit op and every lint rule with a fix has a row, and nothing else does: a new op
 *     cannot be added without saying what is known about undoing it;
 *   - only a row whose undo is proven may run automatically, and its proof is a test file
 *     that exists;
 *   - the table's order is the edit pipeline's order (the order a run applies them in).
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { FIX_OPS, fixOp } from "../lib/fst/fix-ops.js";
import { OPERATIONS } from "../cli/edit-project.js";
import { PIPELINE_ORDER } from "../cli/edit-plan.js";
import { allRules } from "../lib/lint/index.js";

const ROOT = path.join(__dirname, "..");

describe("the fix-type table", () => {
  it("has one row per edit op and per lint rule with a fix, and no others", () => {
    const want = [...Object.keys(OPERATIONS), ...allRules.filter((r) => r.fix || r.fixViaSave).map((r) => `lint:${r.name}`)].sort();
    const have = FIX_OPS.map((o) => o.name);
    expect(new Set(have).size).toBe(have.length);
    expect([...have].sort()).toEqual(want);
  });

  it("every rule's fix can run: `lint --fix` leaves out suspicions and rules with autoFix off", () => {
    expect(allRules.filter((r) => r.fix && (r.class === "suspicion" || r.autoFix === false)).map((r) => r.name)).toEqual([]);
  });

  it("only proven ops are auto, and each names an exactness test that exists", () => {
    for (const op of FIX_OPS) {
      if (op.auto) expect(op.undoExact, op.name).toBe("proven");
      if (op.undoExact === "proven") expect(op.proof?.length, op.name).toBeGreaterThan(0);
      for (const f of op.proof ?? []) expect(fs.existsSync(path.join(ROOT, f)), `${op.name}: ${f}`).toBe(true);
      if (op.history === "none") expect(op.undoExact, `${op.name}: nothing recorded, nothing to undo`).toBe("none");
    }
  });

  it("every row says whether it shifts time; only the spreads do (the timing check holds the rest to no word moving)", () => {
    for (const op of FIX_OPS) expect(typeof op.shiftsTime, op.name).toBe("boolean");
    expect(FIX_OPS.filter((o) => o.shiftsTime).map((o) => o.name)).toEqual(["spread-crosstalk", "spread-tight-seam"]);
  });

  it("a fix that rewrites stored sequence text outside its own spans is never auto", () => {
    for (const op of FIX_OPS) if (op.rebuild === "full" || op.rebuild === "spans") expect(op.auto, op.name).toBe(false);
  });

  it("edit ops come in the pipeline's order", () => {
    expect(FIX_OPS.filter((o) => o.source === "edit").map((o) => o.name)).toEqual(PIPELINE_ORDER);
    expect(fixOp("track-speaker-change-break")).toBeUndefined();
    expect(fixOp("lint:track-speaker-change-break")?.undoExact).toBe("proven");
    expect(fixOp("lint:track-speaker-change-break")?.auto).toBe(false);
  });
});
