/**
 * silence-row.test.ts — the Trim button on one silence row cuts that row's gap or none
 * (lib/fst/silence-row.ts, /edit/trim-silence).
 */
import { describe, it, expect } from "vitest";
import { uiEdit } from "./exact-fixtures.js";
import { sequencesOf } from "../lib/audio/sequence-of.js";
import { placeOf } from "../lib/fst/finding-stamp.js";
import { plannedGapOf, type SilenceRowRef } from "../lib/fst/silence-row.js";
import { buildWordTimingMap, planSilence, type SilenceItem } from "../lib/audio/silence-plan.js";

const HZ = 100;

/** The fixture's gaps, its level loud over the words and quiet between. */
function plan() {
  const p = uiEdit();
  const ws = p.sequences[0].formattedWords;
  const rms = new Float64Array(Math.ceil((ws[ws.length - 1].endTime + 5) * HZ)).fill(0.0001);
  for (const w of ws) for (let i = Math.round(w.startTime * HZ); i < Math.round(w.endTime * HZ); i++) rms[i] = 0.3;
  const items = planSilence(p.compositions[0].taus, new Map([[p.sequences[0].mediaRef.id, { rms, hz: HZ }]]), buildWordTimingMap(p)).items.filter((it) => it.run);
  expect(items.length).toBeGreaterThan(1);
  /** the row a lint of this document lists for the gap */
  const row = (it: SilenceItem): SilenceRowRef => ({ s0: it.srcStart, s1: it.srcEnd, run: it.run, raw: placeOf(sequencesOf(p), "tau-silence", it) });
  return { p, items, row };
}
/** The row as a lint `seconds` of upstream spread ago listed it. */
const listedBefore = (r: SilenceRowRef, seconds: number): SilenceRowRef => ({ ...r, s0: r.s0 - seconds, s1: r.s1 - seconds, run: r.run && [r.run[0] - seconds, r.run[1] - seconds] });

describe("plannedGapOf", () => {
  it("a row of the current lint is its own gap", () => {
    const { p, items, row } = plan();
    for (const it of items) expect(plannedGapOf(p, items, row(it))).toBe(it);
  });

  it("a row from before a spread upstream is still its own gap", () => {
    const { p, items, row } = plan();
    expect(plannedGapOf(p, items, listedBefore(row(items[1]), 2))).toBe(items[1]);
  });

  it("a row whose gap is gone is refused, though another gap now sits at its times", () => {
    const { p, items, row } = plan();
    const [here, gone] = items;
    const stale = { ...row(here), raw: row(gone).raw };
    expect(() => plannedGapOf(p, [here], stale)).toThrow(/from before an edit that moved or changed it/);
  });

  it("a row that does not say where it is on the tracks is refused, not matched on its times", () => {
    const { p, items, row } = plan();
    expect(() => plannedGapOf(p, items, { ...row(items[0]), raw: undefined })).toThrow(/does not say where its gap is/);
  });
});
