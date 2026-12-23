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
 * read back from the clips: a start read as offset + duration can sit an ulp or a few from the
 * cut, and an end read as the spacer's start + its length too. Each cut is placed at an edge
 * that reads back as itself (lib/clip-edge.ts `settledEdge`), and the gap's end is the next
 * clip's offset (lib/fst/revert.ts `mapSpacers`), so the redo's clips are the silence's to the
 * bit. Silences are laid where asked (no grid), so their edges are arbitrary floats.
 *
 * The whole episode (the exact tier) takes the command line's undo and the first random seed.
 */
import { plus } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { tick } from "./tick.js";
import { mulberry32 } from "./fst-commit-fuzz-util.js";
import { EPISODES } from "./ui-edit-slice.js";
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

describe.each(EPISODES)("a silence with many bands, on %s: undo, redo, undo", (_, on) => {
  let run: { p0: ResolvedProject; p1: ResolvedProject; rows: ActionEntry[] } | undefined;
  const setup = () => {
    if (run) return run;
    const p0 = on.rolledUp();
    // word-edge silences, several per track, edges a little off the words
    const rnd = mulberry32(4242);
    const specs = p0.tracks.flatMap((t) =>
      t.formattedWords.filter((_, i) => i % 97 === 3).slice(0, 8).map((w) => ({ trackMediaRefId: t.mediaRef.id as TrackRefId, s0: plus(w.startTime, -0.01 * rnd()), s1: plus(w.endTime, 0.01 * rnd()) })),
    );
    const { edits } = buildTrackRedactBatchEdits(p0, specs);
    const rows = manualEntriesForEdits(p0, edits, { op: "silence-fillers" });
    expect(Math.max(...rows.flatMap((r) => (r.applied ?? []).map((l) => l.bands.length)))).toBeGreaterThan(5);
    run = { p0, p1: applyEdits(p0, edits, { share: true }), rows };
    return run;
  };

  it("command line: undo, redo and undo again give each state back exactly", async () => {
    const { p0, p1, rows } = setup();
    const u1 = undo(p1, rows, rows);
    expect(layers(u1.project)).toStrictEqual(layers(p0));
    const log1 = [...rows, ...u1.entries];
    await tick();
    const redo = undo(u1.project, u1.entries, log1);
    expect(layers(redo.project)).toStrictEqual(layers(p1));
    const log2 = [...log1, ...redo.entries];
    await tick();
    const u2 = undo(redo.project, redo.entries, log2);
    expect(layers(u2.project)).toStrictEqual(layers(p0));
  }, 240_000);

  on.sliceOnly("the editor's redo of each reverting row: the silence again", async () => {
    const { p1, rows } = setup();
    const u1 = undo(p1, rows, rows);
    const log1 = [...rows, ...u1.entries];
    let q = u1.project;
    for (const row of [...u1.entries].reverse()) {
      await tick();
      const plan = computeEditorRevert(q, row, log1);
      if (!plan.ok) throw new Error(plan.reason);
      q = applyEdits(q, plan.edits, { share: true });
    }
    expect(layers(q)).toStrictEqual(layers(p1));
  }, 240_000);

  it("random off-grid edges, several seeds: undo then redo is the silence to the bit", async () => {
    const p0 = on.rolledUp();
    for (let seed = 1; seed <= (on.whole ? 1 : 4); seed++) {
      await tick();
      // seed 1 lays a cut whose read-back start and end were each a few ulps off before the fix
      const rnd = mulberry32(seed * 31);
      const specs = p0.tracks.flatMap((t) =>
        t.formattedWords.filter((_, i) => i % (60 + seed) === seed % 7).slice(0, 8).map((w) => ({ trackMediaRefId: t.mediaRef.id as TrackRefId, s0: plus(w.startTime, -0.02 * rnd()), s1: plus(w.endTime, 0.02 * rnd()) })),
      );
      const { edits } = buildTrackRedactBatchEdits(p0, specs);
      const rows = manualEntriesForEdits(p0, edits, { op: "silence-fillers" });
      const p1 = applyEdits(p0, edits, { share: true });
      const u1 = undo(p1, rows, rows);
      await tick();
      const redo = undo(u1.project, u1.entries, [...rows, ...u1.entries]);
      expect(layers(redo.project).clips, `seed ${seed}`).toStrictEqual(layers(p1).clips);
    }
  }, 280_000);
});
