/**
 * gives-back.ts — do the rows of a write take all of it back?
 *
 *   in      the project before the write and after it, and its rows
 *   out     what would still be different once they were undone, in words; empty when nothing would
 *   owns    the claim "this can be undone": made by undoing it, in memory, and looking
 *   not     how a row is undone (undo-rows.ts), nor whether later work allows it (cli/revert.ts)
 *
 * A row keeps what its lanes hold. A batch that moved a clip, pinned a layer or replaced a heading did
 * more than its rows say, and a run undone would leave that behind without a word.
 */
import { resolveProject } from "../doc-helpers.js";
import { heardChanges } from "../receipt.js";
import { listMarkers } from "../markers.js";
import { cname } from "../pick-comp.js";
import type { ResolvedProject } from "../types.js";
import type { ActionEntry } from "./resolved.js";
import { textPrints } from "./run-check.js";
import { undoRows } from "./undo-rows.js";

const headings = (p: ResolvedProject): Map<string, string> => new Map(p.compositions.map((c) => [cname(c), JSON.stringify(listMarkers(p, cname(c)).map((m) => [m.text, m.compTime.toFixed(2)]))]));
const layers = (p: ResolvedProject): Map<string, string> => new Map(p.compositions.map((c) => [cname(c), JSON.stringify((c.composition.timeline.pins?.components ?? []).map((x) => x.id).sort())]));

/** The names whose value is not the same in both. */
const differing = (a: Map<string, string>, b: Map<string, string>): string[] => [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k));

/** `after`: as the rows are to be undone on it (cli/revert.ts), one sequence of two if need be. `rows`: in the order they were made, oldest first. */
export function notGivenBack(before: ResolvedProject, after: ResolvedProject, rows: ActionEntry[]): string[] {
  if (rows.length === 0) return ["nothing was recorded of it"];
  const undone = undoRows(after, rows, { live: new Set(rows.map((r) => r.id)), log: rows });
  if (undone.refused.length) return [...new Set(undone.refused.map((r) => r.why))];
  const now = resolveProject(structuredClone(undone.project.doc)); // whole: `after` may be one sequence of two
  const text = (p: ResolvedProject) => {
    const { seq, comps } = textPrints(p);
    return new Map([...Object.entries(seq).map(([k, v]) => [`sequence "${k}"`, String(v)] as const), ...Object.entries(comps).map(([k, v]) => [`"${k}"`, String(v)] as const)]);
  };
  return [
    ...heardChanges(before, now).map((h) => (h.sequence === undefined ? `what "${h.composition}" plays` : `what sequence "${h.sequence}" plays`)),
    ...differing(text(before), text(now)).map((k) => `the text of ${k}`),
    ...differing(headings(before), headings(now)).map((k) => `the headings of "${k}"`),
    ...differing(layers(before), layers(now)).map((k) => `the layers of "${k}"`),
  ];
}
