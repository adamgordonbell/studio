/**
 * undo-comp-silence-exact.test.ts — the composition `silence` op (trim silences out of a
 * composition's clips, to a fixpoint) then undo, on the fixture whose stored sequence text is
 * not what a full rebuild would write (stored-breaks-fixture.ts). The op's own planner
 * (computeTrimSilenceEdits through trimSilenceToFixpoint, rows per pass as cli/edit-project.ts
 * records them) on a synthetic level: the sequence loud over its words, quiet between them.
 * After apply then undo every composition is as it was (clips with ids, spans, durations to
 * the bit, text and fields), and the tracks and the stored sequence text are untouched.
 */
import { describe, it, expect, vi } from "vitest";
import { tick } from "./tick.js";
import { scenario } from "./stored-breaks-fixture.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { ResolvedProject } from "../lib/types.js";
import type { ManualEntry } from "../lib/fst/resolved.js";

let ENERGY = new Map<string, { rms: Float64Array; hz: number }>();
vi.mock("../lib/audio/audio-energy.js", async (orig) => ({
  ...(await orig<typeof import("../lib/audio/audio-energy.js")>()),
  buildHighResEnergyMap: async () => ENERGY,
}));
const { computeTrimSilenceEdits } = await import("../lib/audio/compute-trim-edits.js");
const { trimSilenceToFixpoint } = await import("../lib/audio/trim-fixpoint.js");
const { manualEntriesForEdits } = await import("../lib/fst/record-edit.js");
const { undoRows } = await import("../lib/fst/undo-rows.js");
const { computeEditorRevert } = await import("../lib/fst/editor-revert.js");
const { checkTiming, describeTiming } = await import("../lib/fst/timing-check.js");

const HZ = 100;
const words = (ws: { formatted: string; trailing: string }[]) => ws.map((w) => w.formatted + w.trailing).join("");
const seqText = (p: ResolvedProject) => words(p.sequences[0].formattedWords);
const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;
const comps = (p: ResolvedProject) => p.compositions.map((c) => sorted(c.composition));
const trackClips = (p: ResolvedProject) =>
  p.tracks.map((t) => t.scene.timeline.superTau.taus.map((x) => [x.id, x.audioSegment?.offset, x.audioSegment?.duration, x.text?.string]));

/** The sequence's level on its own clock: loud over its words, quiet between. */
function energyFor(p: ResolvedProject) {
  const seq = p.sequences[0];
  const ws = seq.formattedWords;
  const end = ws[ws.length - 1].endTime + 5;
  const rms = new Float64Array(Math.ceil(end * HZ)).fill(0.0001);
  for (const w of ws) for (let i = Math.round(w.startTime * HZ); i < Math.round(w.endTime * HZ); i++) rms[i] = 0.3;
  return new Map([[seq.mediaRef.id, { rms, hz: HZ }]]);
}

const clipCount = (p: ResolvedProject) => p.compositions[0].taus.length;
type Measured = { p0: ResolvedProject; p1: ResolvedProject; cli: ResolvedProject; editor: ResolvedProject; rows: ManualEntry[] };
let measured: Measured | null = null;
async function applyAndUndo(): Promise<Measured> {
  if (measured) return measured;
  const { p0 } = scenario();
  ENERGY = energyFor(p0);
  const name = p0.compositions[0].composition.name!;
  const rows: ManualEntry[] = [];
  const { project: p1, passes } = await trimSilenceToFixpoint(p0, {
    plan: (p) => computeTrimSilenceEdits(p, { compositionName: name, fetchAudio: async () => "" }),
    apply: (p, edits) => applyEdits(p, edits, { share: true }),
    onPass: (pre, edits) => rows.push(...manualEntriesForEdits(pre, edits, { op: "silence", comp: name })),
  });
  expect(passes).toBeGreaterThan(0);
  expect(comps(p1)).not.toEqual(comps(p0));
  await tick();

  const r = undoRows(p1, rows, { live: new Set(rows.map((x) => x.id)), log: rows });
  expect(r.refused.map((x) => x.why)).toEqual([]);
  let editor = p1;
  for (const row of [...rows].reverse()) {
    const plan = computeEditorRevert(editor, row, rows);
    if (!plan.ok) throw new Error(plan.reason);
    editor = applyEdits(editor, plan.edits, { share: true });
  }
  const old = rows.map((x) => ({ ...x, applied: x.applied?.map(({ clip: _c, ...l }) => l) }));
  const flush = undoRows(p1, old, { live: new Set(rows.map((x) => x.id)), log: old }).project;
  // what the undo alone would leave (rows recorded without the clip): the trimmed clips in pieces
  expect(clipCount(flush)).toBeGreaterThan(clipCount(p0));
  measured = { p0, p1, cli: r.project, editor, rows };
  return measured;
}

describe("composition silence trim then undo", () => {
  it("while applied, no track word moves", async () => {
    const { p0, p1, rows } = await applyAndUndo();
    const t = checkTiming(p0, p1, { rows });
    expect(t.violations, describeTiming(t)).toEqual([]);
  }, 180_000);

  it("the tracks and the sequence text are untouched, the composition text comes back", async () => {
    const { p0, cli } = await applyAndUndo();
    expect(trackClips(cli)).toStrictEqual(trackClips(p0));
    expect(seqText(cli)).toBe(seqText(p0));
    expect(cli.compositions.map((c) => words(c.formattedWords))).toStrictEqual(p0.compositions.map((c) => words(c.formattedWords)));
  }, 180_000);

  it("the command line's undo: every composition exactly as it was", async () => {
    const { p0, cli } = await applyAndUndo();
    expect(comps(cli)).toStrictEqual(comps(p0));
  }, 180_000);

  it("the editor's undo: the same", async () => {
    const { p0, editor } = await applyAndUndo();
    expect(comps(editor)).toStrictEqual(comps(p0));
  }, 180_000);
});
