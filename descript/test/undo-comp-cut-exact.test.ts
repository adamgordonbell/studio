/**
 * undo-comp-cut-exact.test.ts — undoing a composition cut (remove-fillers, the cleanup op that
 * matters most after the track silences) gives the composition back exactly.
 *
 * `remove-fillers` cuts each filler out of the composition clip that plays it
 * (keptPiecesAfterCuts: one clip becomes two, the filler's span gone, the pieces carrying only
 * source, span, gain and speed). Its rows record the removed spans on the clip's clock,
 * anchored to recording time, and (since 2026-12-19) the clip as it was (`AppliedLane.host`,
 * `.clip`). The undo restores each span as a clip of its own between the pieces, then joins
 * the pieces into the recorded clip (lib/fst/rejoin.ts, `rejoinCompEdits`): same id, span and
 * duration to the bit, the pieces' text end to end, and every recorded field (gain, effects,
 * the mute flag, speaker). Before the join the fixture's 8 clips, cut twice each, came back
 * as 21 flush pieces.
 *
 * Measured on the fixture with stored sequence text a full rebuild would not write
 * (stored-breaks-fixture.ts), with clips given a gain, an effect and a marker inside them, so
 * the claims reach the per-clip fields. Both undo paths: the command line's (`undoRows`) and
 * the editor's (`computeEditorRevert`, one row at a time, newest first).
 */
import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { trackLabel } from "../lib/labels.js";
import { trackMeta } from "../lib/audio/resolve-energy.js";
import { computeRemoveFillerEdits } from "../lib/remove-fillers-edits.js";
import { scenario } from "./stored-breaks-fixture.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { buildCompCutBatchEdits } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import { checkTiming, describeTiming } from "../lib/fst/timing-check.js";
import { buildActionRow, type ActionEntry } from "../lib/fst/resolved.js";
import type { ResolvedProject } from "../lib/types.js";

const words = (ws: { formatted: string; trailing: string }[]) => ws.map((w) => w.formatted + w.trailing).join("");
const seqText = (p: ResolvedProject) => words(p.sequences[0].formattedWords);
const compTexts = (p: ResolvedProject) => p.compositions.map((c) => words(c.formattedWords));
const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;
/** Every composition whole: its clips (every field, ids included) and its other tracks (markers, cards). */
const comps = (p: ResolvedProject) => p.compositions.map((c) => sorted(c.composition));
const trackClips = (p: ResolvedProject) =>
  p.tracks.map((t) => t.scene.timeline.superTau.taus.map((x) => [x.id, x.audioSegment?.offset, x.audioSegment?.duration, x.text?.string]));

const EFFECT_ID = "0f0f0f0f-0000-4000-8000-000000000001";

/** Short words strictly inside a clip of the first composition, with room either side: the
 *  shape of a free filler. Two per clip, so every clip that has them is cut twice. */
function fillerLikeCuts(p: ResolvedProject) {
  const c = p.compositions[0];
  const name = c.composition.name!;
  const spans: { s0: number; s1: number }[] = [];
  const ws = c.formattedWords;
  const perClip = new Map<string, number>();
  for (let i = 1; i + 1 < ws.length; i++) {
    const w = ws[i];
    if (w.bare.length > 3 || w.startTime - ws[i - 1].endTime < 0.05 || ws[i + 1].startTime - w.endTime < 0.05) continue;
    const host = c.taus.find((t) => {
      const a = t.audioSegment;
      return a?.mediaRefId && a.offset + 0.3 < w.startTime && a.offset + a.duration - 0.3 > w.endTime;
    });
    if (!host || (perClip.get(host.id) ?? 0) >= 2 || spans.some((x) => w.startTime - x.s1 < 1)) continue;
    perClip.set(host.id, (perClip.get(host.id) ?? 0) + 1);
    spans.push({ s0: w.startTime, s1: w.endTime });
  }
  return { name, spans, cutClips: [...perClip.keys()] };
}

/** The fixture with per-clip fields on the clips the cuts will split: a gain on one, an effect
 *  on another, and a marker anchored inside a third, after its cuts. */
function withClipFields() {
  const { p0: base } = scenario();
  const { cutClips } = fillerLikeCuts(base);
  expect(cutClips.length).toBeGreaterThan(3);
  const doc = structuredClone(base.doc);
  const comp = doc.compositions!.find((c) => c.name === base.compositions[0].composition.name)!;
  const tau = (id: string) => comp.timeline.superTau.taus.find((t) => t.id === id)!;
  tau(cutClips[0]).audioSegment!.gain = 0.8;
  const effect = structuredClone(doc.sequenceScenes![0].effects![0]);
  effect.id = EFFECT_ID;
  tau(cutClips[1]).audioSegment!.effects = [effect];
  const marked = tau(cutClips[2]);
  const track = (comp.timeline as unknown as Record<string, { components: unknown[] }>).noAudioTrack;
  track.components.push({
    type: "markerComponent",
    id: "0f0f0f0f-0000-4000-8000-000000000002",
    text: "## A heading",
    tauAnchor: { tauId: marked.id, location: marked.audioSegment!.duration * 0.9 },
    offsetFromBaseTime: 0,
    offsetFromAnchor: 0,
    sortTiebreaker: 0.002,
    isBlocked: false,
    baseType: "trackComponent",
    shortName: "component",
  });
  return resolveProject(doc);
}

type Measured = { p0: ResolvedProject; p1: ResolvedProject; cli: ResolvedProject; editor: ResolvedProject; cutPieces: number; rows: ActionEntry[] };
let measured: Measured | null = null;
/** Measured once, shared by the cases. */
async function applyAndUndo(): Promise<Measured> {
  if (measured) return measured;
  await new Promise((r) => setTimeout(r, 0));
  const p0 = withClipFields();
  const { name, spans } = fillerLikeCuts(p0);
  const { edits } = buildCompCutBatchEdits(p0, name, spans);
  expect(edits.length).toBeGreaterThan(3);
  const rows = manualEntriesForEdits(p0, edits, { op: "remove-fillers", comp: name });
  expect(rows.flatMap((r) => r.applied ?? []).every((l) => l.kind !== "cut" || (l.host && l.clip))).toBe(true);
  const p1 = applyEdits(p0, edits, { share: true });
  expect(compTexts(p1)).not.toEqual(compTexts(p0));
  // the cut's pieces carry source, span, gain and speed only: the effect went with it, and the
  // marker now sits on a piece
  const anchors = (p: ResolvedProject) => JSON.stringify(p.compositions[0].composition.timeline.noAudioTrack?.components.map((c) => c.tauAnchor));
  expect(JSON.stringify(p1.compositions[0].composition)).not.toContain(EFFECT_ID);
  expect(anchors(p1)).not.toBe(anchors(p0));
  await new Promise((r) => setTimeout(r, 0));

  // the command line's undo
  const r = undoRows(p1, rows, { live: new Set(rows.map((x) => x.id)), log: rows });
  expect(r.refused.map((x) => x.why)).toEqual([]);

  // the editor's: one row at a time, newest first, the plan applied whole
  let editor = p1;
  const log: ActionEntry[] = [...rows];
  for (const row of [...rows].reverse()) {
    const plan = computeEditorRevert(editor, row, log);
    if (!plan.ok) throw new Error(plan.reason);
    editor = applyEdits(editor, plan.edits, { share: true });
  }
  // what the undo alone leaves, before the join (old rows, recorded without the clip)
  const old = rows.map((x) => ({ ...x, applied: x.applied?.map(({ clip: _c, ...l }) => l) }));
  const flush = undoRows(p1, old, { live: new Set(rows.map((x) => x.id)), log: old }).project;
  measured = { p0, p1, cli: r.project, editor, cutPieces: flush.compositions[0].taus.length, rows };
  return measured;
}

describe("remove-fillers (a composition cut) then undo", () => {
  it("while applied, no track word moves: the cut is the composition's, the tracks are untouched", async () => {
    const { p0, p1, rows } = await applyAndUndo();
    const t = checkTiming(p0, p1, { rows });
    expect(t.violations, describeTiming(t)).toEqual([]);
  }, 120_000);

  it("the words, the composition text, the sequence text and the tracks come back", async () => {
    const { p0, cli } = await applyAndUndo();
    expect(compTexts(cli)).toStrictEqual(compTexts(p0));
    expect(seqText(cli)).toBe(seqText(p0));
    expect(trackClips(cli)).toStrictEqual(trackClips(p0));
  }, 120_000);

  it("the command line's undo: every composition exactly as it was (clips with ids, durations to the bit, text, gain, effects; the marker)", async () => {
    const { p0, cli } = await applyAndUndo();
    expect(comps(cli)).toStrictEqual(comps(p0));
  }, 120_000);

  it("the editor's undo: the same", async () => {
    const { p0, editor } = await applyAndUndo();
    expect(comps(editor)).toStrictEqual(comps(p0));
    expect(seqText(editor)).toBe(seqText(p0));
  }, 120_000);

  it("a row recorded without the clip is left as the undo leaves it: flush pieces, not a guess", async () => {
    const { p0, cutPieces } = await applyAndUndo();
    expect(cutPieces).toBeGreaterThan(p0.compositions[0].taus.length);
  }, 120_000);

  it("a piece another live row names by id (a merge's stored inverse) keeps its clip split; the rest join", async () => {
    const { p0, p1, rows } = await applyAndUndo();
    const before = new Set(p0.compositions[0].taus.map((t) => t.id));
    const piece = p1.compositions[0].taus.find((t) => !before.has(t.id))!;
    const merge = buildActionRow({ op: "merge-contiguous", at: new Date().toISOString(), lanes: [] }, null, {
      inverse: [{ type: "replaceTau", tauId: piece.id, newTaus: [] }],
    });
    const log = [...rows, merge];
    const r = undoRows(p1, rows, { live: new Set(log.map((x) => x.id)), log });
    const ids = r.project.compositions[0].taus.map((t) => t.id);
    expect(ids).toContain(piece.id);
    // one clip left in pieces (its restored span a clip of its own too), every other clip whole
    const n = p0.compositions[0].taus.length;
    expect(ids.length).toBeGreaterThan(n);
    expect(ids.length).toBeLessThanOrEqual(n + 4);
    expect(ids.filter((id) => before.has(id)).length).toBe(n);
  }, 120_000);

  it("through the op's own builder (computeRemoveFillerEdits, labels in a temp dir): both undos give every composition back exactly", async () => {
    const p0 = withClipFields();
    const name = p0.compositions[0].composition.name!;
    // labels: every word of every track, quiet on both edges, on the track's own clock
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "undo-comp-cut-"));
    tmpDirs.push(dir);
    p0.tracks.forEach((t, i) => {
      const meta = trackMeta(p0, t, i)!;
      const labels = t.formattedWords.map((w) =>
        trackLabel({ kind: "word", w: w.bare, start: w.startTime, end: w.endTime, startKind: "silence", endKind: "silence", startDb: 0, endDb: 0, sttOk: true }),
      );
      // a closing silence to the end of the recording, so the labeling covers it all
      const end = Math.max(...t.scene.timeline.superTau.taus.map((x) => (x.audioSegment?.mediaRefId ? x.audioSegment.offset + x.audioSegment.duration : 0)));
      const last = labels[labels.length - 1].end;
      labels.push(trackLabel({ kind: "silence", w: "", start: last, end: end + 1 }));
      fs.writeFileSync(path.join(dir, `${meta.name}.labels.json`), JSON.stringify({ labels }));
    });
    const { edits } = computeRemoveFillerEdits(p0, { compositionName: name, labelsDir: dir });
    expect(edits.length).toBeGreaterThan(1);
    const rows = manualEntriesForEdits(p0, edits, { op: "remove-fillers", comp: name });
    const p1 = applyEdits(p0, edits, { share: true });
    expect(comps(p1)).not.toEqual(comps(p0));
    const t = checkTiming(p0, p1, { rows });
    expect(t.violations, describeTiming(t)).toEqual([]);
    await new Promise((r) => setTimeout(r, 0));
    const r = undoRows(p1, rows, { live: new Set(rows.map((x) => x.id)), log: rows });
    expect(r.refused.map((x) => x.why)).toEqual([]);
    expect(comps(r.project)).toStrictEqual(comps(p0));
    expect(seqText(r.project)).toBe(seqText(p0));
    expect(trackClips(r.project)).toStrictEqual(trackClips(p0));
    let editor = p1;
    for (const row of [...rows].reverse()) {
      const plan = computeEditorRevert(editor, row, rows);
      if (!plan.ok) throw new Error(plan.reason);
      editor = applyEdits(editor, plan.edits, { share: true });
    }
    expect(comps(editor)).toStrictEqual(comps(p0));
  }, 120_000);
});

const tmpDirs: string[] = [];
afterAll(() => tmpDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
