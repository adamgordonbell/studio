/**
 * undo-continuers-exact.test.ts — remove-continuers, through ITS OWN builder
 * (lib/remove-continuers-edits.ts: gain-0 spacers widened to the silence around the word, its own
 * replaceTau and partial rebuild), then undo, on the fixture whose stored sequence text is not
 * what a full rebuild would write (stored-breaks-fixture.ts). Is the document as it was: track
 * clips to the bit (ids, offsets, durations, gain, speed, text), stored sequence text and every
 * composition's text byte-identical?
 *
 * Measured: all of it, byte for byte. The cut here takes the stretch up to the fixture's word,
 * and with it the word whose track text ends in a paragraph break that the stored sequence
 * text lacks ("talking about" stored, "talking\nabout" on the track). A restored word is a word
 * the batch changed, so the undo's partial rebuild would give it the fresh merge's trailing,
 * the track's break; the row records what the STORED text had after the words it removes and
 * the word before them (the lane's `storedTrailing`), and the undo's rebuild puts that back.
 * A row recorded before that (no `storedTrailing`) still gains the one "\n", and the self-check
 * says so. The same through the redact batch builder (silence-fillers, redact-bleeds), with
 * redo after undo and undo → redo → undo, and through the editor's undo.
 *
 * The level the builder reads is synthetic (no audio in memory): every word loud on its own
 * track; short untranscribed sounds on the other track while one speaker holds the floor; and,
 * at the stretch where the stored text lacks the track's break, the other speaker loud over the
 * two words before and after the fixture's word, those words quiet: so that word is a short
 * sound under the other's floor, the builder removes it, and the partial rebuilds of the apply
 * and of the undo both reach the break.
 */
import { describe, it, expect, vi } from "vitest";
import { tick } from "./tick.js";
import { scenario, fullRebuild } from "./stored-breaks-fixture.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { ResolvedProject } from "../lib/types.js";
import type { ActionEntry } from "../lib/fst/resolved.js";

let ENERGY = new Map<string, { rms: Float64Array; hz: number }>();
vi.mock("../lib/audio/audio-energy.js", async (orig) => ({
  ...(await orig<typeof import("../lib/audio/audio-energy.js")>()),
  buildHighResEnergyMap: async () => ENERGY,
}));
const { computeContinuerEdits } = await import("../lib/remove-continuers-edits.js");
const { manualEntriesForEdits } = await import("../lib/fst/record-edit.js");
const { undoRows } = await import("../lib/fst/undo-rows.js");
const { stampRun, selfCheckRun } = await import("../lib/fst/run-check.js");
const { buildTrackRedactBatchEdits } = await import("../lib/fst/edits.js");
const { computeEditorRevert } = await import("../lib/fst/editor-revert.js");
const { checkTiming, describeTiming } = await import("../lib/fst/timing-check.js");
type Row = ActionEntry;

const HZ = 100;
const words = (ws: { formatted: string; trailing: string }[]) => ws.map((w) => w.formatted + w.trailing).join("");
const seqText = (p: ResolvedProject) => words(p.sequences[0].formattedWords);
const trackClips = (p: ResolvedProject) =>
  p.tracks.map((t) =>
    t.scene.timeline.superTau.taus.map((x) => [x.id, x.audioSegment?.mediaRefId, x.audioSegment?.offset, x.audioSegment?.duration, x.audioSegment?.gain, x.audioSegment?.speed, x.text?.string]),
  );
/** The stored texts: the sequence's transcript and every composition clip's, as the document holds them. */
const storedSeq = (p: ResolvedProject) => (p.doc.transcripts ?? []).find((t) => t.id === p.sequences[0].transcript?.id)?.timeline.superTau.taus.map((t) => t.text?.string);
const storedComps = (p: ResolvedProject) => p.compositions.map((c) => c.taus.map((t) => t.text?.string));

type Band = [number, number];
/** Words loud on their own track, then per track: `quiet` bands silenced, `loud` bands sounded. */
function energyFor(p: ResolvedProject, quiet: Map<string, Band[]>, loudAt: Map<string, Band[]>) {
  const m = new Map<string, { rms: Float64Array; hz: number }>();
  for (const t of p.tracks) {
    const end = Math.max(...t.scene.timeline.superTau.taus.map((x) => (x.audioSegment ? x.audioSegment.offset + x.audioSegment.duration : 0)));
    const rms = new Float64Array(Math.ceil(end * HZ) + HZ).fill(0.0001);
    const set = ([a, b]: Band, v: number) => { for (let i = Math.round(a * HZ); i < Math.round(b * HZ) && i < rms.length; i++) rms[i] = v; };
    for (const w of t.formattedWords) set([w.startTime, w.endTime], 0.3);
    for (const b of quiet.get(t.mediaRef.id) ?? []) set(b, 0.0001);
    for (const b of loudAt.get(t.mediaRef.id) ?? []) set(b, 0.3);
    m.set(t.mediaRef.id, { rms, hz: HZ });
  }
  return m;
}

/** Moments where `speaker` talks and `other` is quiet around them, ≥ 20 s apart, the one nearest `near` first. */
function quietMoments(p: ResolvedProject, speaker: number, other: number, near: number) {
  const ow = p.tracks[other].formattedWords;
  const ok = (t: number) => !ow.some((w) => w.endTime > t - 0.6 && w.startTime < t + 0.9);
  const all = p.tracks[speaker].formattedWords.map((w) => (w.startTime + w.endTime) / 2).filter(ok);
  // the moment beside the stored-break stretch first, then a handful more well apart
  all.sort((a, b) => Math.abs(a - near) - Math.abs(b - near));
  const out: number[] = [];
  for (const t of all) if (out.length < 5 && out.every((u) => Math.abs(t - u) >= 20)) out.push(t);
  return out;
}

/** The continuers removed: measured once and shared by the cases, as is each undo below. */
let applied: Promise<{ p0: ResolvedProject; p1: ResolvedProject; rows: Row[] }> | undefined;
const apply = () => (applied ??= (async () => {
  const { p0, ti, spec } = scenario();
  expect(seqText(p0)).not.toBe(seqText(fullRebuild(p0)));
  await tick();
  const me = p0.tracks[ti].mediaRef.id;
  const other = p0.tracks.find((_, i) => i !== ti)!.mediaRef.id;
  // the fixture's word (spec: two on from the break) alone on its track, under the other's floor
  const x: Band = [spec.s0, spec.s1];
  const sounds = quietMoments(p0, ti, p0.tracks.findIndex((t) => t.mediaRef.id === other), 120);
  expect(sounds.length).toBeGreaterThan(1);
  ENERGY = energyFor(
    p0,
    new Map([[me, [[x[0] - 3, x[0]], [x[1], x[1] + 2]]]]),
    new Map([[me, [x]], [other, [[x[0] - 2.5, x[1] + 1.5], ...sounds.map((a): Band => [a, a + 0.3])]]]),
  );

  const { edits, continuers } = await computeContinuerEdits(p0, async () => "");
  expect(continuers.some((c) => c.mediaRefId === me && c.startTime <= x[0] && c.endTime >= x[1])).toBe(true);
  expect(continuers.filter((c) => c.mediaRefId === other).length).toBeGreaterThan(1);
  await tick();
  const p1 = applyEdits(p0, edits, { share: true });
  expect(trackClips(p1)).not.toEqual(trackClips(p0));
  expect(seqText(p1)).not.toBe(seqText(p0)); // the words left the combined text, beside the break
  const rows = stampRun(manualEntriesForEdits(p0, edits, { op: "remove-continuers" }), p0);
  expect(rows.some((r) => r.applied?.some((l) => l.storedTrailing?.length))).toBe(true);
  return { p0, p1, rows };
})());

/** Undo `rows` the way `descript revert` does, then the run's self-check. */
async function cliUndo(rows: Row[]) {
  const { p1 } = await apply();
  await tick();
  const u = undoRows(p1, rows, { live: new Set(rows.map((r) => r.id)), log: rows });
  expect(u.refused.map((r) => r.why)).toEqual([]);
  const check = selfCheckRun(u.project, [...rows, ...u.done.map((d) => d.entry)], rows[0].runStamp!.id);
  return { project: u.project, status: check.status };
}
let undone: ReturnType<typeof cliUndo> | undefined;
const undo = async () => (undone ??= cliUndo((await apply()).rows));

/** The editor's undo: one row at a time, newest first, each plan applied whole. */
async function editorUndo(p1: ResolvedProject, rows: Row[]) {
  let p = p1;
  for (const row of [...rows].reverse()) {
    await tick();
    const plan = computeEditorRevert(p, row, rows);
    if (!plan.ok) throw new Error(plan.reason);
    p = applyEdits(p, plan.edits, { share: true });
  }
  return p;
}

describe("remove-continuers (its own builder) then undo, on a project whose stored text lacks a track's break", () => {
  it("while applied, every kept track word plays where it did, and the words gone are the ones its rows name", async () => {
    const { p0, p1, rows } = await apply();
    const t = checkTiming(p0, p1, { rows });
    expect(t.violations, describeTiming(t)).toEqual([]);
    expect(t.checked).toBeGreaterThan(1000);
  }, 120_000);

  it("the track clips come back to the bit, and every composition's text byte for byte", async () => {
    const { p0 } = await apply();
    const { project: p2 } = await undo();
    expect(trackClips(p2)).toStrictEqual(trackClips(p0));
    expect(storedComps(p2)).toStrictEqual(storedComps(p0));
  }, 120_000);

  it("the stored sequence text comes back byte for byte, and the self-check says ok", async () => {
    const { p0 } = await apply();
    const { project: p2, status } = await undo();
    expect(storedSeq(p2)).toStrictEqual(storedSeq(p0));
    expect(status).toBe("ok");
  }, 120_000);

  it("the editor's undo: track clips, stored sequence text and every composition's text as they were", async () => {
    const { p0, p1, rows } = await apply();
    const editor = await editorUndo(p1, rows);
    expect(trackClips(editor)).toStrictEqual(trackClips(p0));
    expect(storedSeq(editor)).toStrictEqual(storedSeq(p0));
    expect(storedComps(editor)).toStrictEqual(storedComps(p0));
  }, 180_000);

  it("rows recorded before the stored trailing: one paragraph break more, at the restored word, and the self-check says so", async () => {
    const { p0, rows } = await apply();
    // the same rows as recorded before the stored trailing was
    const { project: old, status } = await cliUndo(rows.map((r) => ({ ...r, applied: r.applied?.map(({ storedTrailing: _s, ...l }) => l) })));
    const [a, b] = [(storedSeq(p0) ?? []).join(""), (storedSeq(old) ?? []).join("")];
    expect(b.split("\n").length).toBe(a.split("\n").length + 1);
    expect(b.replace("talking\nabout", "talking about")).toBe(a);
    expect(status).toBe("mismatch");
  }, 120_000);
});

describe("the same through the redact batch builder (silence-fillers, redact-bleeds)", () => {
  // silencing the word whose track trailing is the break the stored text lacks
  const layers = (p: ResolvedProject) => ({ clips: trackClips(p), seq: storedSeq(p), comps: storedComps(p) });
  let run: { p0: ResolvedProject; p1: ResolvedProject; rows: Row[] } | null = null;
  const silenced = () => {
    if (run) return run;
    const { p0, w, spec } = scenario();
    const { edits } = buildTrackRedactBatchEdits(p0, [{ ...spec, s0: w.startTime, s1: w.endTime }]);
    const rows = manualEntriesForEdits(p0, edits, { op: "silence-fillers" });
    run = { p0, p1: applyEdits(p0, edits, { share: true }), rows };
    expect(storedSeq(run.p1)).not.toStrictEqual(storedSeq(p0));
    return run;
  };
  const undo = (p: ResolvedProject, rows: Row[], log: Row[]) => {
    const u = undoRows(p, rows, { live: new Set(rows.map((r) => r.id)), log });
    expect(u.refused.map((r) => r.why)).toEqual([]);
    return { project: u.project, entries: u.done.map((d) => d.entry) };
  };

  it("while applied, the timing check holds (the silence-fillers / redact-bleeds geometry)", () => {
    const { p0, p1, rows } = silenced();
    const t = checkTiming(p0, p1, { rows });
    expect(t.violations, describeTiming(t)).toEqual([]);
  }, 60_000);

  it("silence the break word itself, then undo: every layer byte for byte", () => {
    const { p0, p1, rows } = silenced();
    expect(layers(undo(p1, rows, rows).project)).toStrictEqual(layers(p0));
  }, 60_000);

  it("the editor's undo: the same", async () => {
    const { p0, p1, rows } = silenced();
    expect(layers(await editorUndo(p1, rows))).toStrictEqual(layers(p0));
  }, 60_000);

  it("redo after undo is the silence again; undo → redo → undo is the document as it was", () => {
    const { p0, p1, rows } = silenced();
    const u1 = undo(p1, rows, rows);
    const log1 = [...rows, ...u1.entries];
    const redo = undo(u1.project, u1.entries, log1);
    expect(layers(redo.project)).toStrictEqual(layers(p1));
    const log2 = [...log1, ...redo.entries];
    const u2 = undo(redo.project, redo.entries, log2);
    expect(layers(u2.project)).toStrictEqual(layers(p0));
  }, 60_000);
});
