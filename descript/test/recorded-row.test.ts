/**
 * recorded-row.test.ts — the row a write leaves in the action log (lib/fst/recorded-row.ts), for the
 * reversals: undo, redo and undo again of a spread, whose bands alone cannot be reversed.
 */
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { trackMeta } from "../lib/audio/resolve-energy.js";
import { asSeq } from "../lib/clock-types.js";
import { buildActionRow, liveActions, type ActionEntry } from "../lib/fst/resolved.js";
import { reversingRow } from "../lib/fst/recorded-row.js";
import { computeRevert } from "../lib/fst/revert.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { computeSpreadEdits, findSpreadSpacers } from "../lib/spread-edits.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { ResolvedProject } from "../lib/types.js";
import { backupWithComp } from "./fixture-docs.js";

const NO_LABELS = join(__dirname, "fixtures/120/no-labels"); // the words come from the document, not from a developer's labels
const COMP = "recorded-row-comp";

/** One spread over the fixture's first overlap of the two speakers, with its row. */
async function spreadOnce(): Promise<{ before: ResolvedProject; after: ResolvedProject; row: ActionEntry }> {
  const before = await backupWithComp("120/120-sequence-small.debackup", COMP);
  const [a, b] = before.tracks.map((t, i) => trackMeta(before, t, i)!);
  const over = a.words.flatMap((x) => b.words.filter((y) => Math.min(x.e, y.e) - Math.max(x.t, y.t) > 0.2).map((y) => [Math.max(x.t, y.t), Math.min(x.e, y.e)]))[0];
  const { edits, stats } = computeSpreadEdits(before, { first: a.name, second: b.name, s0: asSeq(over[0]), s1: asSeq(over[1]), labelsDir: NO_LABELS });
  const after = applyEdits(before, edits, { share: true });
  const { first, second, pFirst, pSecond, d } = stats.plan;
  const row = buildActionRow({ op: "spread", at: "2026-01-01", comp: COMP, by: { by: "spread", plan: { first, second, pFirst, pSecond, d, spacerIds: findSpreadSpacers(after, stats.plan)! } } }, null);
  return { before, after, row };
}

const length = (p: ResolvedProject) => p.sequences[0].mediaRef.audio!.duration;
/** Reverse the newest row of `log`, recording the reversal. */
function reverseLast(p: ResolvedProject, log: ActionEntry[]): ResolvedProject {
  const u = undoRows(p, [log.at(-1)!], { live: new Set(liveActions(log).map((r) => r.id)), log });
  expect(u.refused.map((r) => r.why)).toEqual([]);
  log.push(u.done[0].entry);
  return u.project;
}

describe("a spread undone, redone and undone again", () => {
  let s: Awaited<ReturnType<typeof spreadOnce>>;
  beforeAll(async () => { s = await spreadOnce(); }, 60_000);

  it("the redo's row can itself be undone: it names the silences the redo put in", () => {
    const log = [s.row];
    const undone = reverseLast(s.after, log);
    expect(length(undone)).toBeCloseTo(length(s.before), 6);
    const redone = reverseLast(undone, log);
    expect(length(redone)).toBeCloseTo(length(s.after), 6);
    const redo = log.at(-1)!;
    const plan = computeRevert(redone, redo);
    expect(plan.ok ? "" : plan.reason).toBe("");
    expect(length(reverseLast(redone, log))).toBeCloseTo(length(s.before), 6);
  }, 60_000);
});

describe("what a write leaves to undo it by", () => {
  it("a composition added leaves the edit that removes it; one removed says why it cannot come back", async () => {
    const pre = await backupWithComp("120/120-sequence-small.debackup", COMP);
    const drop = [{ type: "deleteComposition" as const, compositionName: COMP }];
    const removed: ActionEntry = buildActionRow({ op: "create-composition", at: "2026-01-01", by: { by: "edits", edits: drop } }, null);
    const row = reversingRow(removed, { pre, edits: drop, after: applyEdits(pre, drop, { share: true }) }, { at: "2026-01-02", via: "undo" });
    expect(row).toMatchObject({ op: "revert:create-composition", reverts: removed.id, via: "undo", uninvertible: expect.stringMatching(/un-deleting a composition/) });
    expect(row).not.toHaveProperty("applied");
  });
});
