/**
 * undo-is-not-durable.test.ts — undo stays in the tree but is not the durable record (docs/edit-history-design.md).
 *
 * Undo is DEMOTED, not deleted. It stays in the tree on purpose, as the in-session escape
 * hatch for the one case the log cannot describe: a row predating slice 0, which carries no
 * `applied` bands to invert. So this is not a no-legacy-remnants sweep — `/undo`, `/redo` and
 * the undo STACK must all still exist. (The redo stack does not: redo is "reverse the newest
 * live undo row", a log question with no snapshot behind it — deleted 2026-07-30 along with
 * `/clear-redo`.)
 *
 * What must NOT come back is the claim that undo is DURABLE. A previous version handed the
 * stacks to the next server run as chains of deltas in `.fst-session/<project>.undo.json.gz`.
 * It looked like durability and wasn't: 10 levels, discarded whenever the head or the doc
 * fingerprint moved, and on ep123 it held 1–3 levels across ~8 restarts and was empty at the
 * moment it was needed. Worse, it competed for effort with the mechanism that *can* be
 * durable — the action log, whose reverts are recomputed against the live document.
 *
 * A restart is now an honest boundary: stacks are gone, History is not.
 */

import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const server = path.join(root, "cli/fst");
const raw = fs.readdirSync(server).map((f) => fs.readFileSync(path.join(server, f), "utf8")).join("\n");
/** Code only. The comment ABOVE the stacks deliberately names the handoff to explain why it
 *  is gone; a scan that counted that as a resurrection would punish documenting the decision. */
const serve = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("undo is demoted, not deleted (plan criterion 3)", () => {
  it("keeps undo as the in-session escape hatch", () => {
    expect(serve).toContain("undoStacks");
    expect(serve, "/undo must still be routable").toMatch(/["'`]\/undo["'`]/);
    expect(serve, "/redo must still be routable — it just runs off the log").toMatch(/["'`]\/redo["'`]/);
  });

  it("keeps no redo stack — redo is derived from the action log", () => {
    // The stack gated ⌘⇧Z on "is there a doc in memory", which a log-driven undo cleared out
    // from under itself (applyBatchEdits). Its last two consumers were the fallback applyRedo
    // and the /clear-redo drain endpoint; all three are gone together.
    for (const symbol of ["redoStacks", "applyRedo", "clear-redo"]) expect(serve).not.toContain(symbol);
  });

  for (const symbol of ["saveUndoHandoff", "restoreUndoHandoff", "handoffFile", "HANDOFF_DEPTH", "undo.json.gz"]) {
    it(`does not resurrect the shutdown handoff (${symbol})`, () => {
      expect(serve).not.toContain(symbol);
    });
  }

  it("stores stacks as plain docs — no cross-run delta chain to materialize", () => {
    // The delta representation existed ONLY so a stack could be written to disk; whole-doc
    // entries share structure in memory. Its return would mean the handoff came back with it.
    expect(serve).not.toContain("deltaFromAbove");
    expect(serve).toContain("const undoStacks = new Map<string, DescriptDocument[]>()");
  });
});
