/**
 * undo-comp-cut-overlap.test.ts — undoing composition cuts in a composition that plays the same
 * stretch of the recording twice.
 *
 * Two clips of one composition can cover the same source time (a line used twice, a take laid
 * over itself). A `silence` run that trims the same pause out of both records one row per clip,
 * and the rows are undone newest first. Undoing the first put the pause back in its clip; the
 * second row's "is any of the span audible again?" guard then looked at every clip on the
 * recording, found the first clip covering the band, and refused: "part of the span is audible
 * again (a later edit restored it)". On a live trial that left one of 202 rows applied.
 *
 * A row that recorded the clip it cut (`AppliedLane.clip`, `.host`) is judged against that
 * clip's own pieces (lib/fst/revert.ts, `ownPieces`). The guard still does its job there: a
 * later edit that really did restore the band in the row's own clip still refuses the undo.
 */
import { describe, it, expect } from "vitest";
import { scenario } from "./stored-breaks-fixture.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { keptPiecesAfterCuts } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import type { ActionEntry } from "../lib/fst/resolved.js";
import type { Edit } from "../lib/store/types.js";
import type { ResolvedProject, Tau } from "../lib/types.js";

const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;
const comps = (p: ResolvedProject) => p.compositions.map((c) => sorted(c.composition));
const compTaus = (p: ResolvedProject): Tau[] => p.compositions[0].composition.timeline.superTau.taus;
const TWIN = "0f0f0f0f-0000-4000-8000-0000000000aa";

/**
 * The fixture with one clip of the first composition played twice: a copy (its own id) right
 * after it. And a pause inside that clip, between two of its words, to trim out of both.
 */
function playedTwice() {
  const { p0: base } = scenario();
  const seq = base.sequences[0].formattedWords;
  for (const t of compTaus(base)) {
    const a = t.audioSegment;
    if (!a?.mediaRefId) continue;
    const ws = seq.filter((w) => w.startTime >= a.offset && w.endTime <= a.offset + a.duration);
    const k = ws.findIndex((w, i) => i > 0 && w.startTime - ws[i - 1].endTime > 0.4);
    if (k < 0) continue;
    const band = { s0: ws[k - 1].endTime + 0.1, s1: ws[k].startTime - 0.1 };
    const doc = structuredClone(base.doc);
    const taus = doc.compositions!.find((c) => c.name === base.compositions[0].composition.name)!.timeline!.superTau!.taus!;
    const i = taus.findIndex((x) => x.id === t.id);
    taus.splice(i + 1, 0, { ...structuredClone(taus[i]), id: TWIN });
    return { p0: resolveProject(doc), clipId: t.id, band };
  }
  throw new Error("no clip with a pause in the fixture");
}

/** Cut `band` out of clip `id` as the silence trim does (keptPiecesAfterCuts), recorded as its rows. */
function cut(p: ResolvedProject, id: string, band: { s0: number; s1: number }): { project: ResolvedProject; rows: ActionEntry[] } {
  const tau = compTaus(p).find((t) => t.id === id)!;
  const edits: Edit[] = [{ type: "replaceTau", tauId: id, newTaus: keptPiecesAfterCuts(tau.audioSegment!, [band]) }];
  const name = p.compositions[0].composition.name!;
  return { project: applyEdits(p, edits, { share: true }), rows: manualEntriesForEdits(p, edits, { op: "silence", comp: name }) };
}

describe("undoing cuts in a composition that plays the same audio twice", () => {
  it("both rows undo, newest first, and the composition is as it was", () => {
    const { p0, clipId, band } = playedTwice();
    const a = cut(p0, clipId, band);
    const b = cut(a.project, TWIN, band);
    const rows = [...a.rows, ...b.rows];
    expect(compTaus(b.project).length).toBe(compTaus(p0).length + 2);
    const r = undoRows(b.project, rows, { live: new Set(rows.map((x) => x.id)), log: rows });
    expect(r.refused.map((x) => x.why)).toEqual([]);
    expect(comps(r.project)).toStrictEqual(comps(p0));
  }, 120_000);

  it("the editor's undo, one row at a time: the same", () => {
    const { p0, clipId, band } = playedTwice();
    const a = cut(p0, clipId, band);
    const b = cut(a.project, TWIN, band);
    const rows = [...a.rows, ...b.rows];
    let p = b.project;
    for (const row of [...rows].reverse()) {
      const plan = computeEditorRevert(p, row, rows);
      if (!plan.ok) throw new Error(plan.reason);
      p = applyEdits(p, plan.edits, { share: true });
    }
    expect(comps(p)).toStrictEqual(comps(p0));
  }, 120_000);

  it("a later edit that restored the band in the row's own clip still refuses its undo", () => {
    const { p0, clipId, band } = playedTwice();
    const a = cut(p0, clipId, band);
    // the later edit: the clip's first piece extended back over the band (a trim-out)
    const head = compTaus(a.project).find((t) => t.id === clipId)!.audioSegment!;
    const edits: Edit[] = [{ type: "replaceTau", tauId: clipId, newTaus: [{ mediaRefId: head.mediaRefId, offset: head.offset, duration: band.s1 - head.offset, speed: 1, gain: 1, suppressAutoMerge: true }] }];
    const later = manualEntriesForEdits(a.project, edits, { op: "trim", comp: p0.compositions[0].composition.name! });
    const p2 = applyEdits(a.project, edits, { share: true });
    const log = [...a.rows, ...later];
    const r = undoRows(p2, a.rows, { live: new Set(log.map((x) => x.id)), log });
    expect(r.done).toEqual([]);
    expect(r.refused.map((x) => x.why)).toEqual(["part of the span is audible again (a later edit restored it) — use undo"]);
  }, 120_000);
});
