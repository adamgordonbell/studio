/**
 * undo-self-check-partial.test.ts — the self-check of a run that an undo leaves partly applied.
 *
 * `descript revert` undoes what it can and refuses the rest (exit 3, the undone rows saved). Its
 * self-check used to drop a run that was not wholly undone without a word, so nothing compared
 * the layers the undo did give back. Now (`selfCheckRun`'s `partial`, lib/fst/runs.ts `selfChecks`)
 * such a run is compared where that is well defined: when every row still applied is on
 * compositions, the tracks, the sequence text and each composition no refused row is on. A
 * mismatch there fails the same way a full check's does. A row still applied on a track or the
 * sequence leaves nothing to compare, and the check says why.
 *
 * The fixture and the two composition cuts are made once for the file (exact-fixtures.ts); each
 * case stamps its own copy of the rows.
 */
import { asRef } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { silence, specs, tick } from "./fix-run-helpers.js";
import { rolledUp as start } from "./exact-fixtures.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { keptPiecesAfterCuts } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { describeSelfCheck, selfCheckRun, stampRun } from "../lib/fst/run-check.js";
import { selfChecks } from "../lib/fst/runs.js";
import type { ActionEntry } from "../lib/fst/resolved.js";
import type { Edit } from "../lib/store/types.js";
import type { ResolvedProject } from "../lib/types.js";

/** A pause inside a clip of composition `ci`, cut out as the silence trim does, as its rows. */
function compCut(p: ResolvedProject, ci: number): { project: ResolvedProject; rows: ActionEntry[] } {
  const comp = p.compositions[ci];
  const seq = p.sequences[0].formattedWords;
  for (const t of comp.composition.timeline.superTau.taus) {
    const a = t.audioSegment;
    if (!a?.mediaRefId) continue;
    const ws = seq.filter((w) => w.startTime >= a.offset && w.endTime <= a.offset + a.duration);
    const k = ws.findIndex((w, i) => i > 0 && w.startTime - ws[i - 1].endTime > 0.4);
    if (k < 0) continue;
    const edits: Edit[] = [{ type: "replaceTau", tauId: t.id, newTaus: keptPiecesAfterCuts(t, [{ s0: asRef(ws[k - 1].endTime + 0.1), s1: asRef(ws[k].startTime - 0.1) }]) }];
    return { project: applyEdits(p, edits, { share: true }), rows: manualEntriesForEdits(p, edits, { op: "silence", comp: comp.composition.name! }) };
  }
  throw new Error("no pause in the composition");
}

let cuts: { a: ReturnType<typeof compCut>; b: ReturnType<typeof compCut> } | undefined;
/** A pause cut in each of the first two compositions, one after the other: made once. */
function twoCuts() {
  if (cuts) return cuts;
  const p0 = start();
  expect(p0.compositions.length).toBeGreaterThan(1);
  const a = compCut(p0, 0);
  return (cuts = { a, b: compCut(a.project, 1) });
}

/** One `silence` run of two rows, one on each composition, undone with the second refused. */
async function halfUndone(tamper?: (p: ResolvedProject) => ResolvedProject) {
  const p0 = start();
  const { a, b } = twoCuts();
  const rows = stampRun(structuredClone([...a.rows, ...b.rows]), p0);
  await tick();
  const kept = rows[a.rows.length];
  const from = tamper ? tamper(b.project) : b.project;
  const u = undoRows(from, rows, { live: new Set(rows.map((x) => x.id)), log: rows, refuse: (row) => (row === kept ? "refused for the test" : null) });
  expect(u.refused.map((x) => x.row)).toEqual([kept]);
  return { p0, rows, u, log: [...rows, ...u.done.map((d) => d.entry)], keptComp: p0.compositions[1].composition.name! };
}

describe("the self-check of a run left partly undone", () => {
  it("compares the tracks, the sequence and each composition no refused row is on, and says it was partial", async () => {
    const { rows, u, log, keptComp } = await halfUndone();
    const runId = rows[0].runStamp!.id;
    // as before, without asking for it: skipped
    expect(selfCheckRun(u.project, log, runId)).toEqual({ status: "skipped", why: "the run is not wholly undone" });
    const check = selfCheckRun(u.project, log, runId, { partial: true });
    expect(check.status).toBe("ok");
    if (check.status !== "ok") return;
    expect(check.checked).toContain("track clips");
    expect(check.checked.some((c) => c.startsWith("sequence "))).toBe(true);
    expect(check.checked.filter((c) => c.startsWith("composition "))).toHaveLength(1);
    expect(check.checked.some((c) => c.includes(`"${keptComp}"`))).toBe(false);
    expect(check.partial).toContain("1 of 2 row(s) still applied");
    expect(describeSelfCheck(check)).toMatch(/^self-check: ok .*\n {2}partial: the run is not wholly undone/);
  }, 180_000);

  it("revert reports it instead of dropping it", async () => {
    const { u, log } = await halfUndone();
    const checks = selfChecks(u.project, log, u.done, "run 1");
    expect(checks).toHaveLength(1);
    expect(checks[0].check.status).toBe("ok");
  }, 180_000);

  it("a layer the undo should have given back and did not is a mismatch, as in a full check", async () => {
    // between the run and its undo, the sequence's stored text gets a break no row records
    const { u, log } = await halfUndone((p) => {
      const tr = (p.doc.transcripts ?? []).find((t) => t.id === p.sequences[0].transcript?.id)!;
      const tau = (tr.timeline?.superTau?.taus ?? []).find((t) => (t.text?.string ?? "").includes(" the "))!;
      return applyEdits(p, [{ type: "setTranscriptTauText", tauId: tau.id, text: tau.text.string.replace(" the ", " the\n") } as Edit]);
    });
    const [c] = selfChecks(u.project, log, u.done, "run 1");
    expect(c.check.status).toBe("mismatch");
    if (c.check.status !== "mismatch") return;
    expect(c.check.differs[0]).toMatch(/^sequence ".*" text: differs from before the run/);
    expect(describeSelfCheck(c.check)).toMatch(/^SELF-CHECK FAILED[\s\S]*partial: the run is not wholly undone/);
  }, 180_000);

  it("a refused row on a track leaves nothing comparable, and says so", async () => {
    const p0 = start();
    const { a } = twoCuts();
    const t = silence(a.project, "silence", specs(a.project, 0, 3, 500));
    const rows = stampRun([...structuredClone(a.rows), ...t.rows], p0);
    await tick();
    const kept = t.rows[0];
    const u = undoRows(t.project, rows, { live: new Set(rows.map((x) => x.id)), log: rows, refuse: (row) => (row === kept ? "refused for the test" : null) });
    const check = selfCheckRun(u.project, [...rows, ...u.done.map((d) => d.entry)], rows[0].runStamp!.id, { partial: true });
    expect(check).toEqual({ status: "skipped", why: expect.stringMatching(/^the run is not wholly undone \(\d+ of \d+ row\(s\) still applied, on the tracks or the sequence\)$/) });
  }, 180_000);
});
