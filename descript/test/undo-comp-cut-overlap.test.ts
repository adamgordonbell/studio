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
import { asRef } from "../lib/clock-types.js";
import type { RefT } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { storedBreaks as scenario, shared, comps, cliUndo, editorUndo } from "./exact-fixtures.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { keptPiecesAfterCuts } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import type { ActionEntry } from "../lib/fst/resolved.js";
import type { Edit } from "../lib/store/types.js";
import type { ResolvedProject, Tau } from "../lib/types.js";

const compTaus = (p: ResolvedProject): Tau[] => p.compositions[0].composition.timeline.superTau.taus;
const TWIN = "0f0f0f0f-0000-4000-8000-0000000000aa";

/**
 * The fixture with one clip of the first composition played twice: a copy (its own id) right
 * after it. And a pause inside that clip, between two of its words, to trim out of both.
 * Made once for the file.
 */
const playedTwice = () => shared("played-twice", makePlayedTwice, (x) => [x.p0.doc]);
function makePlayedTwice() {
  const { p0: base } = scenario();
  const seq = base.sequences[0].formattedWords;
  for (const t of compTaus(base)) {
    const a = t.audioSegment;
    if (!a?.mediaRefId) continue;
    const ws = seq.filter((w) => w.startTime >= a.offset && w.endTime <= a.offset + a.duration);
    const k = ws.findIndex((w, i) => i > 0 && w.startTime - ws[i - 1].endTime > 0.4);
    if (k < 0) continue;
    const band = { s0: asRef(ws[k - 1].endTime + 0.1), s1: asRef(ws[k].startTime - 0.1) };
    const doc = structuredClone(base.doc);
    const taus = doc.compositions!.find((c) => c.name === base.compositions[0].composition.name)!.timeline!.superTau!.taus!;
    const i = taus.findIndex((x) => x.id === t.id);
    taus.splice(i + 1, 0, { ...structuredClone(taus[i]), id: TWIN });
    return { p0: resolveProject(doc), clipId: t.id, band };
  }
  throw new Error("no clip with a pause in the fixture");
}

/** Cut `band` out of clip `id` as the silence trim does (keptPiecesAfterCuts), recorded as its rows. */
function cut(p: ResolvedProject, id: string, band: { s0: RefT; s1: RefT }): { project: ResolvedProject; rows: ActionEntry[] } {
  const tau = compTaus(p).find((t) => t.id === id)!;
  const edits: Edit[] = [{ type: "replaceTau", tauId: id, newTaus: keptPiecesAfterCuts(tau, [band]) }];
  const name = p.compositions[0].composition.name!;
  return { project: applyEdits(p, edits, { share: true }), rows: manualEntriesForEdits(p, edits, { op: "silence", comp: name }) };
}

/** The pause cut out of the clip (`a`), then out of its copy (`b`): made once, read by every case. */
let cuts: { a: ReturnType<typeof cut>; b: ReturnType<typeof cut> } | undefined;
function cutBoth() {
  const { p0, clipId, band } = playedTwice();
  if (!cuts) {
    const a = cut(p0, clipId, band);
    cuts = { a, b: cut(a.project, TWIN, band) };
  }
  return { p0, clipId, band, ...cuts, rows: [...cuts.a.rows, ...cuts.b.rows] };
}

describe("undoing cuts in a composition that plays the same audio twice", () => {
  it("both rows undo, newest first, and the composition is as it was", () => {
    const { p0, b, rows } = cutBoth();
    expect(compTaus(b.project).length).toBe(compTaus(p0).length + 2);
    expect(comps(cliUndo(b.project, rows).project)).toStrictEqual(comps(p0));
  }, 120_000);

  it("the editor's undo, one row at a time: the same", async () => {
    const { p0, b, rows } = cutBoth();
    expect(comps(await editorUndo(b.project, rows))).toStrictEqual(comps(p0));
  }, 120_000);

  it("a later edit that restored the band in the row's own clip still refuses its undo", () => {
    const { p0, clipId, band, a } = cutBoth();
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
