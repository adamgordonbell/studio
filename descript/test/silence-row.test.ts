/**
 * silence-row.test.ts — the Trim button on one silence row cuts that row's gap or none
 * (lib/fst/silence-row.ts, /edit/trim-silence).
 */
import { describe, it, expect } from "vitest";
import { uiEdit } from "./exact-fixtures.js";
import { sequencesOf } from "../lib/audio/sequence-of.js";
import { placeOf } from "../lib/fst/finding-stamp.js";
import { plannedGapOf, type SilenceRowRef } from "../lib/fst/silence-row.js";
import { planWrite } from "../lib/fst/write-plan.js";
import { rowsForWrite, rowsOfGaps } from "../lib/fst/write-record.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { compLength } from "../lib/coordinate-clock.js";
import { compClip } from "../lib/lint/subject.js";
import type { Issue } from "../lib/lint/types.js";
import { buildWordTimingMap, planSilence, type SilenceItem } from "../lib/audio/silence-plan.js";

const HZ = 100;

/** The fixture's gaps, its level loud over the words and quiet between. */
function plan() {
  const p = uiEdit();
  const ws = p.sequences[0].formattedWords;
  const rms = new Float64Array(Math.ceil((ws[ws.length - 1].endTime + 5) * HZ)).fill(0.0001);
  for (const w of ws) for (let i = Math.round(w.startTime * HZ); i < Math.round(w.endTime * HZ); i++) rms[i] = 0.3;
  const mix = new Map([[p.sequences[0].mediaRef.id, { rms, hz: HZ }]]);
  const items = planSilence(p.compositions[0].taus, mix, buildWordTimingMap(p)).items.filter((it) => it.run);
  expect(items.length).toBeGreaterThan(1);
  /** the row a lint of this document lists for the gap */
  const row = (it: SilenceItem): SilenceRowRef => ({ s0: it.srcStart, s1: it.srcEnd, run: it.run, raw: placeOf(sequencesOf(p), "tau-silence", it) });
  return { p, mix, items, row };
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

describe("a list of rows trimmed as one write", () => {
  const trim = (gaps: SilenceRowRef[]) => {
    const { p, mix } = plan(), comp = p.compositions[0].composition.name ?? "";
    return { p, comp, plan: planWrite({ kind: "trim-silence", comp, gaps: { scope: "list", gaps } }, { projectId: "p", project: p, mix, log: () => [], ignores: () => [], labelsFor: () => null }) };
  };
  it("takes out what each alone would, and says which it could not find", () => {
    const { items, row } = plan(), two = items.slice(0, 2), stale = { ...row(items[0]), raw: { nobody: [0, 1] } } as unknown as SilenceRowRef;
    const { p, plan: made } = trim([row(two[0]), stale, row(two[1])]);
    expect(made.stats.gaps).toEqual([{}, { left: expect.stringMatching(/no longer in the plan/) as string }, {}]);
    const saved = two.reduce((s, it) => s + it.saved, 0), after = applyEdits(p, made.edits, { share: true });
    expect(made.stats.silence).toEqual({ applied: 2, saved: expect.closeTo(saved, 6) as number });
    expect(compLength(p.compositions[0].taus) - compLength(after.compositions[0].taus)).toBeCloseTo(saved, 6);
    expect(() => trim([stale])).toThrow(/no longer in the plan/);
  });
  it("each has the History row that gives it back", () => {
    const { items, row } = plan(), refs = items.slice(0, 2).map(row), { p, comp, plan: { op, edits } } = trim(refs);
    const issue = (it: SilenceItem): Issue => ({ rule: "tau-silence", severity: "warn", message: "pause", subject: compClip(it.tauId, p.compositions[0].composition.id), data: { srcStart: it.srcStart, srcEnd: it.srcEnd, runStart: it.run?.[0], runEnd: it.run?.[1], spanClock: "seq", raw: row(it).raw } }) as unknown as Issue;
    const rows = rowsForWrite({ op, at: "2026-01-01T00:00:00.000Z", comp, pre: p, edits, after: applyEdits(p, edits, { share: true }) }, { before: items.map(issue), after: items.slice(2).map(issue) });
    const of = rowsOfGaps(refs, rows);
    expect(new Set(of).size).toBe(2);
    expect(of.every((id) => rows.some((r) => r.id === id))).toBe(true);
  });
});
