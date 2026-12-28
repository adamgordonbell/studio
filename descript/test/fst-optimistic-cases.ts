/**
 * fst-optimistic-cases.ts — the eligibility harness for moving an op from the round-trip
 * path onto the OPTIMISTIC one (0 ms local apply). Each op is its own test file
 * (fst-optimistic-remove-taus / -undo-trim / -undo-cut / -undo-redact.test.ts), so they run in
 * parallel: as one file they were the longest in the exact tier and set its wall time.
 *
 * WHY IT MATTERS. A round-trip edit costs, measured on ep123 (52 min, 24k-word alignment):
 * GET /doc 157 ms + JSON.parse 25 ms + resolveProject ~180 ms + deriveView ~26-60 ms +
 * GET /lint ~120 ms ≈ 550-700 ms, on top of the server's own apply. The optimistic path skips
 * all of it, so which path an op takes is the difference between instant and half a second.
 *
 * Which ops are actually on which path, checked at the dispatch sites rather than assumed:
 *   sliver "remove" row  → doDeleteSel → delete-range → OPTIMISTIC (already fast)
 *   "remove filler"      → cut                        → OPTIMISTIC
 *   "close seam"         → trim                       → OPTIMISTIC
 *   silence / restore    → redact / restore           → OPTIMISTIC
 *   sliver "absorb" row  → absorb                     → round-trip  ← the hot one still slow
 *   "Remove all" batch   → remove-taus                → round-trip  (occasional, not hot)
 *   merge / spread / revert / remove-pool / undo / redo→ round-trip
 *
 * WHY THEY WERE EXCLUDED, and why that doesn't hold. The comment said these ops change tau
 * COUNT and "the optimistic twin's hash tripwire has no lane vocabulary for" it. But the
 * tripwire is a SHA-1 over the whole serialized document (lib/hash-doc.ts) — it has no lane
 * vocabulary for anything, by design — and the thing that actually has to hold is that an
 * independent re-apply of the same edit produces byte-identical bytes. `replaceTau` already
 * guarantees that: piece 0 inherits the original id and later pieces get
 * `deterministicId(originalId + "|piece" + i)`, re-salted until unique, explicitly so "the
 * client's optimistic apply vs the server's authoritative apply mint identical ids".
 *
 * So the real precondition is the same one the FST ops had to meet: the SHARE path (immer,
 * used by the optimistic apply) must produce a doc byte-identical to the clone path, and must
 * not mutate the base. That is what this asserts, per op, over the real fixture: every random edit on
 * the slice, and two of each on the whole episode (the exact tier; the undo of a redact on the slice only).
 */

import { describe, it, expect, beforeAll } from "vitest";
import { tick } from "./tick.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildFstEdits } from "../lib/fst/edits.js";
import { hashDocAsync } from "../lib/hash-doc.js";
import { mulberry32, randomFstEdit, installUuidMock, resetUuid, COMP } from "./fst-commit-fuzz-util.js";
import { EPISODES } from "./ui-edit-slice.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import type { FstEdit } from "../lib/fst/edits.js";

beforeAll(() => installUuidMock());

// Only what is PROVEN gets promoted. absorb and merge stay on the round-trip path:
//   merge  — the fixture is a built comp with no contiguous same-ref run (those appear only
//            once an edit splits a clip), so there is nothing here to merge, and a test that
//            generates nothing proves nothing.
//   absorb — needs a generator that produces a genuinely legal offer (the trim bound is the
//            nearest same-ref clip in COMP order, which is not the neighbour in source order);
//            hand-built geometry keeps tripping the guard. That is a fixture problem, not
//            evidence the op is unsafe — but "not disproven" is not "proven", and a false
//            tripwire latches the op to round-trip for the whole session, which is worse than
//            being slow. Promote it when it has a real offer generator.
type OptimisticOp = "remove-taus" | "space" | "split";

export function optimisticOpSuite(op: OptimisticOp): void {
  describe.each(EPISODES)("optimistic-eligible ops on %s — share path === clone path", (_, on) => {
    const turns = on.whole ? 2 : Infinity; // each on another random edit
    // The base each iteration edits is the fixture loaded once for the file (`uiEdit`): the base
    // is never changed (that is one of the claims). A document that must be independent of it
    // (the server's copy) is loaded fresh. 60s: several whole-document applies per iteration.
    it(`${op}: share doc is byte-identical to clone doc, base untouched`, { timeout: 60_000 }, async () => {
      const rng = mulberry32(0xC0FFEE + op.length);
      let ran = 0;
      for (let i = 0; i < 12 && ran < turns; i++) {
        await tick();
        const project = on.edit();
        const e = randomFstEdit(project, rng, op) as FstEdit | null;
        if (!e) continue;
        const edits = buildFstEdits(project, e);
        if (!edits.length) continue;
        ran++;

        const before = JSON.stringify(project.doc);
        resetUuid();
        const clone = applyEdits(project, edits).doc;
        resetUuid();
        const share = applyEdits(project, edits, { share: true }).doc;

        expect(JSON.stringify(share), `${op}: share differs from clone`).toBe(JSON.stringify(clone));
        expect(JSON.stringify(project.doc), `${op}: base was mutated`).toBe(before);
      }
      expect(ran, `${op}: generated at least one real edit`).toBeGreaterThan(0);
    });

    it(`${op}: two independent applies agree on the document hash`, { timeout: 60_000 }, async () => {
      // The tripwire itself: the client applies locally and the server applies authoritatively,
      // and the two hashes must match or the op is dropped to round-trip for the session.
      const rng = mulberry32(0xBEEF + op.length);
      let ran = 0;
      for (let i = 0; i < 8 && ran < turns; i++) {
        await tick();
        const a = on.edit();
        const e = randomFstEdit(a, rng, op) as FstEdit | null;
        if (!e) continue;
        const edits = buildFstEdits(a, e);
        if (!edits.length) continue;
        ran++;

        // Two INDEPENDENT documents (as client and server hold), same edit, built separately.
        const b = resolveProject(on.freshDoc());
        const editsB = buildFstEdits(b, e);
        resetUuid();
        const docA = applyEdits(a, edits, { share: true }).doc;
        resetUuid();
        const docB = applyEdits(b, editsB).doc;

        expect(await hashDocAsync(docA), `${op}: hashes diverge → false tripwire`).toBe(await hashDocAsync(docB));
      }
      expect(ran).toBeGreaterThan(0);
    });
  });
}

/**
 * UNDO / REDO. ⌘Z is a forward compensating edit (`computeRevert`), not a snapshot pop, so it
 * is optimistic-eligible on the same terms as everything above — with one asymmetry: the
 * client cannot BUILD the batch (`computeEditorRevert`). computeRevert reaches resolved.ts, labels.ts and
 * audio-energy.ts (three node:fs subtrees), so esbuild refuses it for the browser outright.
 * The server therefore ships the computed plan alongside `avail`, stamped with the head it was
 * computed against, and the client applies that.
 *
 * Which moves the question this file has to answer. For the ops above it is "does the client's
 * builder agree with the server's"; here there is only ONE builder, so it becomes: does
 * applying that batch through the optimistic SHARE path land on the same bytes as the server's
 * clone-path apply of the same batch? That is what the tripwire compares, and a mismatch would
 * latch ⌘Z to the round-trip for the session.
 */
export function optimisticUndoSuite(op: "trim" | "cut" | "redact", episodes = EPISODES): void {
  describe.each(episodes)("undo on %s — the shipped revert plan applies identically on both paths", (_, on) => {
    const turns = on.whole ? 2 : Infinity; // each on another random edit
    // 150s: the redact's plan applies the revert once more in memory to find the clips to join
    it(`revert of ${op}: share doc is byte-identical to clone doc, base untouched`, { timeout: 150_000 }, async () => {
      const rng = mulberry32(0x5EED + op.length);
      let ran = 0;
      let joined = 0;
      for (let i = 0; i < 8 && ran < turns; i++) {
        await tick();
        const p0 = on.edit();
        const e = randomFstEdit(p0, rng, op) as FstEdit | null;
        if (!e) continue;
        const fwd = buildFstEdits(p0, e);
        if (!fwd.length) continue;
        resetUuid();
        const applied = applyEdits(p0, fwd);
        // The action-log row the server would have written for that edit — the input undo
        // picks up. The plan is the one fst-serve ships: computeRevert plus, for a track
        // silence, the re-join of the clips it split (lib/fst/editor-revert.ts).
        const rows = manualEntriesForEdits(p0, fwd, { op, comp: COMP });
        if (rows.length !== 1) continue; // multi-lane rows are the batch ops' shape, tested above
        const plan = computeEditorRevert(applied, rows[0], rows);
        if (!plan.ok) continue; // a refused plan is never shipped — undo round-trips and says why
        ran++;
        if (plan.edits.length !== plan.laneEdits.length) joined++;

        // Two INDEPENDENT documents at the same head, as client and server hold them, applying
        // the SAME shipped batch: the client optimistically (share/immer), the server normally.
        const before = JSON.stringify(applied.doc);
        resetUuid();
        const share = applyEdits(applied, plan.edits, { share: true }).doc;
        const serverSide = (() => {
          const q0 = resolveProject(on.freshDoc());
          resetUuid();
          return applyEdits(q0, buildFstEdits(q0, e));
        })();
        resetUuid();
        const clone = applyEdits(serverSide, plan.edits).doc;

        expect(JSON.stringify(share), `revert of ${op}: share differs from clone`).toBe(JSON.stringify(clone));
        expect(await hashDocAsync(share), `revert of ${op}: hashes diverge → false tripwire`).toBe(
          await hashDocAsync(clone),
        );
        expect(JSON.stringify(applied.doc), `revert of ${op}: base was mutated`).toBe(before);
      }
      expect(ran, `revert of ${op}: generated at least one real plan`).toBeGreaterThan(0);
      // a redact's undo carries the re-join, so the batch with it is the one proven here
      if (op === "redact") expect(joined, "revert of redact: at least one plan re-joins").toBeGreaterThan(0);
    });
  });
}
