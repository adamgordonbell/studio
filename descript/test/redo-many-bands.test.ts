/**
 * redo-many-bands: a track silence row with many bands, undone, redone (the reverting rows
 * undone) and undone again, through the real undoRows, and the redo through the editor's.
 *
 * The undo of a many-band silence records one `restore` lane per band, all in the clip it joined
 * back. The redo built each lane's re-silence against the same document, so every lane after the
 * first addressed a clip the first had already split: the redo laid the track out wrong (a clip
 * 4,678 s long), and the second undo refused ("part of the span is audible again"). The existing
 * redo test silences one word, one band. Fixed by re-silencing every band of a ref in one batch
 * (lib/fst/revert.ts `withRestoresMerged`). And a redo asks for the span the undo gave back,
 * whose end is offset + duration (125.70000000000002 for 125.7): the grid snap now takes an edge
 * that is on a grid point but for float residue as that point (lib/track-grid.ts), so the
 * redo's clips are the silence's to the bit.
 */
import { describe, it, expect } from "vitest";
import { freshProject, mulberry32 } from "./fst-commit-fuzz-util.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildTrackRedactBatchEdits } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import type { ResolvedProject } from "../lib/types.js";
import type { TrackRefId } from "../lib/id-types.js";
import type { ActionEntry } from "../lib/fst/resolved.js";

const text = (ws: { formatted: string; trailing: string }[]) => ws.map((w) => w.formatted + w.trailing).join("");
const layers = (p: ResolvedProject) => ({
  clips: p.tracks.map((t) => t.scene.timeline.superTau.taus.map((x) => [x.id, x.audioSegment?.offset, x.audioSegment?.duration, x.audioSegment?.gain, x.text?.string])),
  seq: text(p.sequences[0].formattedWords),
  comps: p.compositions.map((c) => c.composition.timeline.superTau.taus.map((t) => t.text.string)),
});

function undo(p: ResolvedProject, rows: ActionEntry[], log: ActionEntry[]) {
  const u = undoRows(p, rows, { live: new Set(rows.map((r) => r.id)), log });
  expect(u.refused.map((r) => r.why)).toEqual([]);
  return { project: u.project, entries: u.done.map((d) => d.entry) };
}

describe("a silence with many bands: undo, redo, undo", () => {
  let run: { p0: ResolvedProject; p1: ResolvedProject; rows: ActionEntry[] } | undefined;
  const setup = () => {
    if (run) return run;
    const raw = freshProject();
    const p0 = applyEdits(raw, [{ type: "rebuildSequenceAlignment", sequenceMediaRefId: raw.sequences[0].mediaRef.id, full: true }]);
    // word-edge silences, several per track, edges a little off the words (the grid snap moves them)
    const rnd = mulberry32(4242);
    const specs = p0.tracks.flatMap((t) =>
      t.formattedWords.filter((_, i) => i % 97 === 3).slice(0, 8).map((w) => ({ trackMediaRefId: t.mediaRef.id as TrackRefId, s0: w.startTime - 0.01 * rnd(), s1: w.endTime + 0.01 * rnd() })),
    );
    const { edits } = buildTrackRedactBatchEdits(p0, specs);
    const rows = manualEntriesForEdits(p0, edits, { op: "silence-fillers" });
    expect(Math.max(...rows.flatMap((r) => (r.applied ?? []).map((l) => l.bands.length)))).toBeGreaterThan(5);
    run = { p0, p1: applyEdits(p0, edits), rows };
    return run;
  };

  it("command line: undo, redo and undo again give each state back exactly", () => {
    const { p0, p1, rows } = setup();
    const u1 = undo(p1, rows, rows);
    expect(layers(u1.project)).toStrictEqual(layers(p0));
    const log1 = [...rows, ...u1.entries];
    const redo = undo(u1.project, u1.entries, log1);
    expect(layers(redo.project)).toStrictEqual(layers(p1));
    const log2 = [...log1, ...redo.entries];
    const u2 = undo(redo.project, redo.entries, log2);
    expect(layers(u2.project)).toStrictEqual(layers(p0));
  }, 240_000);

  it("the editor's redo of each reverting row: the silence again", () => {
    const { p1, rows } = setup();
    const u1 = undo(p1, rows, rows);
    const log1 = [...rows, ...u1.entries];
    let q = u1.project;
    for (const row of [...u1.entries].reverse()) {
      const plan = computeEditorRevert(q, row, log1);
      if (!plan.ok) throw new Error(plan.reason);
      q = applyEdits(q, plan.edits);
    }
    expect(layers(q)).toStrictEqual(layers(p1));
  }, 240_000);
});
