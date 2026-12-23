/**
 * undo-strikes-exact.test.ts — apply-strikes (mute struck words in a composition) then undo,
 * on the fixture whose stored sequence text is not what a full rebuild would write
 * (stored-breaks-fixture.ts). The op's own path: buildStrikeMarkdown, a few short words struck
 * the way an editor strikes them, computeApplyStrikesEdits, rows as cli/edit-project.ts
 * records them. A strike splits each clip it touches into audible and muted pieces (and may
 * drop the gaps between struck words); the undo unmutes and restores, then joins the pieces
 * into the clip the row recorded (lib/fst/rejoin.ts). Both undo paths.
 *
 * Measured: the tracks and the sequence text come back; the composition does not. The strike's
 * re-split drops thin slivers beside some struck words (here 19 ms at three of them, e.g. a
 * clip ending 5724.354 where the next piece starts 5724.373), and the row does not record a
 * removal thinner than a frame (action-log.ts, `significant`), so the undo cannot put them back.
 * Those clips come back in pieces with the sliver missing (8 clips → 14 pieces here, one clip
 * 19 ms short), and the composition text loses the paragraph breaks at their seams. The clips
 * whose strikes dropped no sliver are joined back exactly. So apply-strikes stays `unproven`,
 * and the exact cases are kept as `it.fails`.
 */
import { describe, it, expect } from "vitest";
import { sliceStoredBreaks as scenario } from "./ui-edit-slice.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildStrikeMarkdown, computeApplyStrikesEdits } from "../lib/apply-strikes-edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import type { ResolvedProject } from "../lib/types.js";

const words = (ws: { formatted: string; trailing: string }[]) => ws.map((w) => w.formatted + w.trailing).join("");
const seqText = (p: ResolvedProject) => words(p.sequences[0].formattedWords);
const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;
const comps = (p: ResolvedProject) => p.compositions.map((c) => sorted(c.composition));
const trackClips = (p: ResolvedProject) =>
  p.tracks.map((t) => t.scene.timeline.superTau.taus.map((x) => [x.id, x.audioSegment?.offset, x.audioSegment?.duration, x.text?.string]));

let measured: { p0: ResolvedProject; cli: ResolvedProject; editor: ResolvedProject } | null = null;
function applyAndUndo() {
  if (measured) return measured;
  const { p0 } = scenario();
  const name = p0.compositions[0].composition.name!;
  const { markdown } = buildStrikeMarkdown(p0, { compositionName: name });
  // strike a handful of stop words, spread through the composition
  let n = 0;
  const struck = markdown.replace(/\b(um|uh|like|so|well)\b/gi, (m) => (n++ % 4 === 0 ? `~~${m}~~` : m));
  const { edits, stats } = computeApplyStrikesEdits(p0, { compositionName: name, struckMarkdown: struck });
  expect(stats.skipped).toEqual([]);
  expect(edits.length).toBeGreaterThan(2);
  const rows = manualEntriesForEdits(p0, edits, { op: "apply-strikes", comp: name });
  const p1 = applyEdits(p0, edits, { share: true });
  expect(p1.compositions[0].taus.some((t) => t.isBlocked)).toBe(true);
  const r = undoRows(p1, rows, { live: new Set(rows.map((x) => x.id)), log: rows });
  expect(r.refused.map((x) => x.why)).toEqual([]);
  let editor = p1;
  for (const row of [...rows].reverse()) {
    const plan = computeEditorRevert(editor, row, rows);
    if (!plan.ok) throw new Error(plan.reason);
    editor = applyEdits(editor, plan.edits, { share: true });
  }
  measured = { p0, cli: r.project, editor };
  return measured;
}

describe("apply-strikes then undo", () => {
  it("the tracks and the sequence text come back", () => {
    const { p0, cli } = applyAndUndo();
    expect(trackClips(cli)).toStrictEqual(trackClips(p0));
    expect(seqText(cli)).toBe(seqText(p0));
  }, 180_000);

  // Fails: the unrecorded slivers (see the header) leave breaks out of the composition text.
  it.fails("the composition text comes back", () => {
    const { p0, cli } = applyAndUndo();
    expect(cli.compositions.map((c) => words(c.formattedWords))).toStrictEqual(p0.compositions.map((c) => words(c.formattedWords)));
  }, 180_000);

  // Fails: three clips come back in pieces, a sliver short.
  it.fails("the command line's undo: every composition exactly as it was", () => {
    const { p0, cli } = applyAndUndo();
    expect(comps(cli)).toStrictEqual(comps(p0));
  }, 180_000);

  it.fails("the editor's undo: the same", () => {
    const { p0, editor } = applyAndUndo();
    expect(comps(editor)).toStrictEqual(comps(p0));
  }, 180_000);
});
