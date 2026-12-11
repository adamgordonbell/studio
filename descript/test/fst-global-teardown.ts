/**
 * fst-global-teardown.ts — process-level shutdown barrier for the FST UI-edit suite.
 *
 * Each test's afterEach drains what that test wrote, and /edit-state resolves only once the
 * serialized write chain has settled — so the LAST undo's Descript cloud persist is awaited
 * per test. But nothing guarantees the fst-serve process outlives that persist at teardown:
 * Playwright stops the webServer right after the suite, and a kill mid-persist strands the
 * edit on the live fixture, because the pending revert lives only in the in-memory
 * undo stack.
 *
 * This runs once after all tests and BEFORE the server is torn down. It (1) drains any residual
 * edit a failed/aborted test may have left, then (2) does a final /edit-state read that returns
 * only after the last background persist completed — confirming quiescence. It's belt-and-
 * suspenders to fst-serve's own SIGTERM drain (gracefulExit), which is the ordering-independent
 * guarantee; if the server is already gone here, the fetch just fails and we log and move on.
 *
 * The oracle is the DURABLE ACTION LOG, scoped to rows recorded since this server booted — not
 * /edit-state's `undo` depth. That depth is a monotonic write counter: a log-driven undo pushes
 * a snapshot entry like any other write, so it never returns to 0 and a loop gated on it keeps
 * POSTing /undo against PREVIOUS runs' rows (see the same reasoning at `standingRows` in
 * fst-edit-ui.spec.ts). Reversal rows are excluded — reverting one is a redo.
 */

import type { FullConfig } from "@playwright/test";

const PORT = 8913;
const BASE = `http://127.0.0.1:${PORT}`;
const COMP = "ui-edit-fixture";
// Copied, not imported: lib/fst/resolved.ts uses import.meta, which Playwright's loader
// refuses. test/resolved.test.ts pins this literal against the real export.
const REVERSED_IN_LOG = "already undone — redo it, or revert the row that undid it";

type HRow = { at: string; op: string; entryId?: string; revert?: { ok: boolean; reason?: string } };

export default async function globalTeardown(_config: FullConfig): Promise<void> {
  // ?settled=1 is the DURABLE barrier (apply + relint + the background Descript persist) —
  // this resolves only once any pending persist has settled.
  const settle = async (): Promise<void> => {
    await fetch(`${BASE}/edit-state?settled=1`).then((r) => r.json());
  };
  const standing = async (): Promise<HRow[]> => {
    const { bootedAt } = (await (await fetch(`${BASE}/status`)).json()) as { bootedAt: number };
    const bootIso = new Date(bootedAt).toISOString();
    const { entries } = (await (await fetch(`${BASE}/history?comp=${COMP}`)).json()) as { entries: HRow[] };
    return entries.filter((e) => e.entryId && e.at >= bootIso && !e.op.startsWith("revert:") && e.revert?.reason !== REVERSED_IN_LOG);
  };
  try {
    // 1) Reverse anything this run left standing (a test that threw before its afterEach).
    for (let i = 0; i < 20; i++) {
      if ((await standing()).length === 0) break;
      await fetch(`${BASE}/undo`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }).catch(() => {});
      await settle(); // wait for THIS undo's persist to settle before the next
    }
    // 2) Final quiescence read — returns only after the last background persist finished.
    await settle();
    const left = await standing();
    // Cannot expect() in a global teardown (it just throws into Playwright's teardown path);
    // log LOUDLY so a non-pristine handoff is visible in CI output.
    if (left.length > 0) {
      console.warn(
        `[global-teardown] ⚠️ fixture NOT pristine at shutdown (${left.map((r) => `${r.op}@${r.at}`).join(", ")}) — ` +
          `this hands off drift to the next run. Reset it with: npx tsx cli/reset-fixture.ts`,
      );
    } else {
      console.log(`[global-teardown] fixture quiescent (nothing this run wrote is standing); safe to stop server.`);
    }
  } catch (err) {
    console.warn(`[global-teardown] could not confirm quiescence (server may already be stopping): ${(err as Error).message}`);
  }
}
