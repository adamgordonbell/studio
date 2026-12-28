/**
 * did-law.test.ts — A RECEIPT SAYS WHAT A COMPARISON SHOWS, no more and no less, and its undo is whole.
 *
 * Every kind of write (test/undo-harness.ts), at places a seed picks, on the small projects: what
 * lib/fst/did.ts reads off the edits comes to what test/heard-diff.ts finds between the two documents; and
 * where the receipt would name an undo, undoing the rows gives the document back to the byte.
 */
import { expect, it } from "vitest";
import { resolveProject } from "../lib/doc-helpers.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import { didOf } from "../lib/fst/did.js";
import { notHeld, noWayBack } from "../lib/fst/recorded-row.js";
import { reversalOf } from "../lib/fst/resolved.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { FIXTURES, SEQ, type FixtureName } from "./edit-table-fixtures.js";
import { untold } from "./heard-diff.js";
import { mulberry32 } from "./seeded-rng.js";
import { tick } from "./tick.js";
import { halved, KINDS, parting, revert, settled, silenced, spaced, uneven, write } from "./undo-harness.js";

it.each(Object.keys(FIXTURES) as FixtureName[])("%s: what is told is what changed, and what is offered as its undo is", async (f) => {
  const whole = settled(resolveProject(FIXTURES[f](), f === "twins" ? { scope: { sequenceRefIds: [SEQ] } } : undefined));
  const halves = settled(halved(whole)), gapped = settled(uneven(whole)), quiet = settled(silenced(whole)), roomy = settled(spaced(whole));
  const wrong: string[] = [];
  for (const kind of KINDS) {
    let n = 0;
    for (let seed = 1; seed <= 4; seed++) {
      const p = kind === "merge" ? halves : kind === "restore" ? quiet : kind === "space" ? roomy : seed === 4 ? gapped : whole;
      const s = write(p, kind, mulberry32(seed * 31), seed % 2 ? "editor" : "command");
      if (!s) continue;
      n++;
      const told = untold(p, s.p, didOf({ pre: p, edits: s.edits, after: s.p }));
      if (told.length) wrong.push(`${kind} ${seed}\n    ${told.slice(0, 4).join("\n    ")}\n    ${JSON.stringify(s.edits.map((e) => (e.type === "replaceTau" ? { t: e.tauId.slice(0, 8), n: e.newTaus.map((x) => [x.mediaRefId?.slice(0, 6), x.offset, x.duration, x.isBlocked]) } : e.type))).slice(0, 500)}`);
      const left = notHeld(s.edits, { lanes: s.rows.flatMap((r) => r.applied ?? []), by: s.rows.length ? reversalOf(s.rows[0]) : undefined });
      if (left.length || noWayBack(s.rows)) wrong.push(`${kind} ${seed}: no undo offered: ${left.join(", ")} ${noWayBack(s.rows)}`);
      // the undo is a write too, of clips the first one made
      const undo = computeEditorRevert(s.p, s.rows[0], s.rows);
      if (s.rows.length === 1 && undo.ok) {
        const back = applyEdits(s.p, undo.edits, { share: true });
        wrong.push(...untold(s.p, back, didOf({ pre: s.p, edits: undo.edits, after: back })).slice(0, 4).map((l) => `undo of ${kind} ${seed}: ${l}`));
      }
      if (!left.length && !noWayBack(s.rows)) expect(parting(p, revert(s.p, s.rows, [...s.rows])), `${kind} ${seed}`).toBeNull();
    }
    expect(n, kind).toBeGreaterThan(0);
    await tick();
  }
  expect(wrong.join("\n")).toBe("");
});
