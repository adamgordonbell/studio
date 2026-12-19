/**
 * undo-continuers-exact.test.ts — remove-continuers, through ITS OWN builder
 * (lib/remove-continuers-edits.ts: gain-0 spacers on the grid, cuts snapped outward, its own
 * replaceTau and partial rebuild), then undo, on the fixture whose stored sequence text is not
 * what a full rebuild would write (stored-breaks-fixture.ts). Is the document as it was: track
 * clips to the bit (ids, offsets, durations, gain, speed, text), stored sequence text and every
 * composition's text byte-identical?
 *
 * Measured: the track clips and every composition's text come back; the stored sequence text
 * does not. The cut here takes the stretch up to the fixture's word, and with it the word
 * whose track text ends in a paragraph break that the stored sequence text lacks
 * ("talking about" stored, "talking\nabout" on the track). The undo restores that word; a
 * restored word is a word the batch changed, so the partial rebuild gives it the fresh merge's
 * trailing, the track's break, and the stored text gains one "\n" it did not have. Nothing
 * on the row says what the stored trailing was. The same happens to any track silence that
 * takes such a word, through the redact batch builder too (last case). So remove-continuers,
 * silence-fillers and redact-bleeds are `unproven` in lib/fst/fix-ops.ts, and the exact cases
 * are kept here as `it.fails`.
 *
 * The level the builder reads is synthetic (no audio in memory): every word loud on its own
 * track; short untranscribed sounds on the other track while one speaker holds the floor; and,
 * at the stretch where the stored text lacks the track's break, the other speaker loud over the
 * two words before and after the fixture's word, those words quiet: so that word is a short
 * sound under the other's floor, the builder removes it, and the partial rebuilds of the apply
 * and of the undo both reach the break.
 */
import { describe, it, expect, vi } from "vitest";
import { scenario, fullRebuild } from "./stored-breaks-fixture.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { ResolvedProject } from "../lib/types.js";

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

/** Apply then undo, measured once and shared by the cases. */
let measured: { p0: ResolvedProject; p2: ResolvedProject; runOk: string } | null = null;
async function applyAndUndo() {
  if (measured) return measured;
  const { p0, ti, spec } = scenario();
  expect(seqText(p0)).not.toBe(seqText(fullRebuild(p0)));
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
  const p1 = applyEdits(p0, edits, { share: true });
  expect(trackClips(p1)).not.toEqual(trackClips(p0));
  expect(seqText(p1)).not.toBe(seqText(p0)); // the words left the combined text, beside the break

  const rows = stampRun(manualEntriesForEdits(p0, edits, { op: "remove-continuers" }), p0);
  const u = undoRows(p1, rows, { live: new Set(rows.map((r) => r.id)), log: rows });
  expect(u.refused.map((r) => r.why)).toEqual([]);
  const check = selfCheckRun(u.project, [...rows, ...u.done.map((d) => d.entry)], rows[0].runStamp!.id);
  measured = { p0, p2: u.project, runOk: check.status };
  return measured;
}

describe("remove-continuers (its own builder) then undo, on a project whose stored text lacks a track's break", () => {
  it("the track clips come back to the bit, and every composition's text byte for byte", async () => {
    const { p0, p2 } = await applyAndUndo();
    expect(trackClips(p2)).toStrictEqual(trackClips(p0));
    expect(storedComps(p2)).toStrictEqual(storedComps(p0));
  }, 180_000);

  it("the stored sequence text differs by one paragraph break, at the restored word, and the self-check says so", async () => {
    const { p0, p2, runOk } = await applyAndUndo();
    const [a, b] = [(storedSeq(p0) ?? []).join(""), (storedSeq(p2) ?? []).join("")];
    expect(b.split("\n").length).toBe(a.split("\n").length + 1);
    expect(b.replace("talking\nabout", "talking about")).toBe(a);
    expect(runOk).toBe("mismatch");
  }, 180_000);

  // Fails: "talking about" comes back as "talking\nabout" (see the header).
  it.fails("the stored sequence text comes back byte for byte", async () => {
    const { p0, p2 } = await applyAndUndo();
    expect(storedSeq(p2)).toStrictEqual(storedSeq(p0));
  }, 180_000);
});

describe("the same through the redact batch builder (silence-fillers, redact-bleeds)", () => {
  // Fails the same way: silencing the word whose track trailing is the break the stored text
  // lacks, then undoing, writes the break in.
  it.fails("silencing the break word itself, then undo: stored sequence text byte for byte", async () => {
    const { p0, w, spec } = scenario();
    const { edits } = buildTrackRedactBatchEdits(p0, [{ ...spec, s0: w.startTime, s1: w.endTime }]);
    const rows = manualEntriesForEdits(p0, edits, { op: "silence-fillers" });
    const p1 = applyEdits(p0, edits, { share: true });
    const u = undoRows(p1, rows, { live: new Set(rows.map((r) => r.id)), log: rows });
    expect(trackClips(u.project)).toStrictEqual(trackClips(p0));
    expect(storedSeq(u.project)).toStrictEqual(storedSeq(p0));
  }, 180_000);
});
