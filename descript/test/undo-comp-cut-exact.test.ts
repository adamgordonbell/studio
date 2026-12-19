/**
 * undo-comp-cut-exact.test.ts — is undoing a composition cut (remove-fillers, the cleanup op
 * that matters most after the track silences) exact?
 *
 * `remove-fillers` cuts each filler out of the composition clip that plays it
 * (keptPiecesAfterCuts: one clip becomes two, the filler's span gone). Its rows record the
 * removed spans on the clip's clock, anchored to recording time; `descript revert` restores
 * them through computeRevert. The question is the one the track silences answer yes to
 * (revert-exact.test.ts): after apply then undo, is the document as it was, to the bit?
 *
 * Measured on the fixture with stored sequence text that a full rebuild would not write
 * (stored-breaks-fixture.ts): the words, the composition's text, the sequence text and the
 * tracks all come back, but the composition's clips do not. Each cut clip comes back in flush
 * pieces: the two the cut left, with the restored span as a clip of its own between them (the
 * fixture's 8 clips, cut twice each, came back as 21). It plays the same audio; it is not the
 * same document, and the next pass that reasons about clips (seams, slivers) sees 21. So remove-fillers stays `unproven` in
 * lib/fst/fix-ops.ts until a composition re-join exists (the track side has one:
 * lib/fst/rejoin.ts), and the exact case is left here as `it.fails`, saying what differs.
 */
import { describe, it, expect } from "vitest";
import { scenario } from "./stored-breaks-fixture.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildCompCutBatchEdits } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import type { ResolvedProject } from "../lib/types.js";

const words = (ws: { formatted: string; trailing: string }[]) => ws.map((w) => w.formatted + w.trailing).join("");
const seqText = (p: ResolvedProject) => words(p.sequences[0].formattedWords);
const compTexts = (p: ResolvedProject) => p.compositions.map((c) => words(c.formattedWords));
const compClips = (p: ResolvedProject) =>
  p.compositions.map((c) => c.taus.map((x) => [x.audioSegment?.mediaRefId, x.audioSegment?.offset, x.audioSegment?.duration, x.text?.string]));
const trackClips = (p: ResolvedProject) =>
  p.tracks.map((t) => t.scene.timeline.superTau.taus.map((x) => [x.id, x.audioSegment?.offset, x.audioSegment?.duration, x.text?.string]));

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
  return { name, spans };
}

let measured: { p0: ResolvedProject; p2: ResolvedProject } | null = null;
/** Measured once, shared by both cases. */
async function applyAndUndo() {
  if (measured) return measured;
  await new Promise((r) => setTimeout(r, 0));
  const { p0 } = scenario();
  const { name, spans } = fillerLikeCuts(p0);
  const { edits } = buildCompCutBatchEdits(p0, name, spans);
  expect(edits.length).toBeGreaterThan(3);
  const rows = manualEntriesForEdits(p0, edits, { op: "remove-fillers", comp: name });
  const p1 = applyEdits(p0, edits, { share: true });
  expect(compTexts(p1)).not.toEqual(compTexts(p0));
  await new Promise((r) => setTimeout(r, 0));
  const r = undoRows(p1, rows, { live: new Set(rows.map((x) => x.id)), log: rows });
  expect(r.refused.map((x) => x.why)).toEqual([]);
  measured = { p0, p2: r.project };
  return measured;
}

describe("remove-fillers (a composition cut) then undo", () => {
  it("the words, the composition text, the sequence text and the tracks come back", async () => {
    const { p0, p2 } = await applyAndUndo();
    expect(compTexts(p2)).toStrictEqual(compTexts(p0));
    expect(seqText(p2)).toBe(seqText(p0));
    expect(trackClips(p2)).toStrictEqual(trackClips(p0));
  }, 120_000);

  // Fails: each cut clip comes back as flush pieces (8 clips → 21), same audio and text.
  it.fails("the composition's clips come back exactly (count, offsets, durations to the bit, text)", async () => {
    const { p0, p2 } = await applyAndUndo();
    expect(compClips(p2)).toStrictEqual(compClips(p0));
  }, 120_000);
});
