/**
 * undo-track-breaks-exact.test.ts — the track-speaker-change-break fix (strip the speaker-change
 * breaks off the tracks), recorded as `lint --fix` records it, then undone the way `descript
 * revert` and the editor's ⌘Z do.
 *
 *   - Apply then undo leaves the WHOLE document byte-identical: the tracks, each recording's own
 *     transcript, the stored sequence text, the compositions. (Against the document as any
 *     applyEdits leaves it: on the cleaned fixture an empty batch already adds each composition's
 *     card boundary, before the fix does anything. And but for `validity.isAlignmentValid`,
 *     which any clip-text edit clears and nothing sets again.) (The fix's edit, setTrackTrailings,
 *     touches only the clips holding the words, so there is nothing else to record or restore.)
 *   - The run carries a run stamp and the pre-run fingerprint, and the self-check says ok.
 *   - Redo after undo is the fix again.
 *   - A track silence applied after the strip and undone is still exact, and the strip's undo
 *     after it is exact too (clip fields as undo-continuers-exact holds them: the silence's undo
 *     marks the clip it restores suppressAutoMerge, with or without the strip).
 *   - Undoing the strip while a later silence that took a stripped word is applied is REFUSED,
 *     naming the word, and changes nothing; the same undo with the silence elsewhere goes through.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import JSZip from "jszip";
import { freshProject } from "./fst-commit-fuzz-util.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { ResolvedProject } from "../lib/types.js";
import type { ActionEntry } from "../lib/fst/resolved.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { stampRun, selfCheckRun } from "../lib/fst/run-check.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import { checkTiming, describeTiming } from "../lib/fst/timing-check.js";
import { buildTrackRedactBatchEdits } from "../lib/fst/edits.js";
import { allRules, runLint, planFixRuns } from "../lib/lint/index.js";
import { trackSpeakerChangeBreakRule, scanSpeakerChangeBreaks } from "../lib/lint/rules/track-speaker-change-break.js";

const RULE = "track-speaker-change-break" as const;
/** The document as JSON, all of it but `validity.isAlignmentValid`: every edit that changes clip
 *  text clears that flag so Descript recalculates (doc-helpers invalidateAlignment), and the
 *  undo, which changes clip text too, leaves it cleared. One fixture (116) has it set. */
const doc = (p: ResolvedProject) => JSON.stringify({ ...p.doc, validity: p.doc.validity && { ...p.doc.validity, isAlignmentValid: undefined } });

async function backup(rel: string): Promise<ResolvedProject> {
  const zip = await JSZip.loadAsync(readFileSync(join(__dirname, "fixtures", rel)));
  return resolveProject(JSON.parse(await zip.file("document.json")!.async("string")));
}

/** The document as any applyEdits call leaves it, before the fix. */
const settled = (p: ResolvedProject) => applyEdits(p, []);

/** The fix as `lint --fix --rule track-speaker-change-break` plans and records it: its own run. */
function strip(p0: ResolvedProject): { p1: ResolvedProject; rows: ActionEntry[] } {
  const runs = planFixRuns(runLint(p0.doc, [trackSpeakerChangeBreakRule]), p0, allRules, new Set([RULE]));
  expect(runs.map((r) => r.op)).toEqual([`lint:${RULE}`]);
  const p1 = applyEdits(p0, runs[0].edits);
  const rows = stampRun(manualEntriesForEdits(p0, runs[0].edits, { op: runs[0].op }), p0);
  expect(rows.length).toBe(runs[0].edits.length);
  expect(rows.every((r) => r.inverse?.length === 1 && r.inverse[0].type === "setTrackTrailings")).toBe(true);
  expect(rows[0].runStamp?.pre).toBeDefined();
  return { p1, rows };
}

const undo = (p: ResolvedProject, rows: ActionEntry[], log: ActionEntry[]) =>
  undoRows(p, rows, { live: new Set(rows.map((r) => r.id)), log });

function editorUndo(p: ResolvedProject, rows: ActionEntry[], log: ActionEntry[]): ResolvedProject {
  for (const row of [...rows].reverse()) {
    const plan = computeEditorRevert(p, row, log);
    if (!plan.ok) throw new Error(plan.reason);
    p = applyEdits(p, plan.edits, { share: true });
  }
  return p;
}

/** A few words of one track to silence, chosen from the scan before the strip (`p0`): a flagged
 *  word itself (`hit`), or words well away from every flagged word. */
function silenceSpecs(p0: ResolvedProject, hit: boolean) {
  const scans = scanSpeakerChangeBreaks(p0);
  const [scan] = scans.filter((s) => s.flagged.length > 2);
  const t = scan.track;
  if (hit) {
    const b = scan.flagged[1];
    const w = t.formattedWords.find((x) => x.startTime === b.start && x.bare === b.bare)!;
    return [{ trackMediaRefId: t.mediaRef.id, s0: w.startTime, s1: w.endTime }];
  }
  const far = (s: number) => scans.every((x) => x.flagged.every((b) => Math.abs(b.start - s) > 5));
  return t.formattedWords
    .filter((w, i) => i % 400 === 7 && far(w.startTime))
    .slice(0, 4)
    .map((w) => ({ trackMediaRefId: t.mediaRef.id, s0: w.startTime, s1: w.endTime }));
}

describe.each([
  ["a project cleaned before the replace fix", async () => freshProject()],
  ["a Descript-made sequence", () => backup("120/120-full.debackup")],
  ["a cleaned episode with clip-final breaks", () => backup("116/116.debackup")],
])("strip the speaker-change breaks, then undo: %s", (_name, load) => {
  it("revert's undo gives the whole document back byte for byte, and the self-check says ok; redo is the strip again", async () => {
    const p0 = await load();
    const { p1, rows } = strip(p0);
    const timing = checkTiming(p0, p1, { rows }); // it changes trailings only: no word moves
    expect(timing.violations, describeTiming(timing)).toEqual([]);
    expect(doc(p1)).not.toBe(doc(p0));
    const u = undo(p1, rows, rows);
    expect(u.refused.map((r) => r.why)).toEqual([]);
    expect(doc(u.project)).toBe(doc(settled(p0)));
    const entries = u.done.map((d) => d.entry);
    expect(selfCheckRun(u.project, [...rows, ...entries], rows[0].runStamp!.id).status).toBe("ok");
    // redo: undo the undo
    const r = undo(u.project, entries, [...rows, ...entries]);
    expect(r.refused.map((x) => x.why)).toEqual([]);
    expect(doc(r.project)).toBe(doc(p1));
  }, 180_000);

  it("the editor's undo: the same", async () => {
    const p0 = await load();
    const { p1, rows } = strip(p0);
    expect(doc(editorUndo(p1, rows, rows))).toBe(doc(settled(p0)));
  }, 180_000);
});

describe("the strip and a later track silence", () => {
  const silence = (p: ResolvedProject, p0: ResolvedProject, hit: boolean) => {
    const { edits } = buildTrackRedactBatchEdits(p, silenceSpecs(p0, hit));
    expect(edits.length).toBeGreaterThan(0);
    return { p: applyEdits(p, edits, { share: true }), rows: stampRun(manualEntriesForEdits(p, edits, { op: "silence-fillers" }), p) };
  };
  // the clip fields the other exactness tests hold (undo-continuers-exact): a silence's undo
  // marks the clip it restores suppressAutoMerge (lib/fst/revert.ts), strip or no strip
  const layers = (p: ResolvedProject) => ({
    clips: p.tracks.map((t) =>
      t.scene.timeline.superTau.taus.map((x) => [x.id, x.audioSegment?.mediaRefId, x.audioSegment?.offset, x.audioSegment?.duration, x.audioSegment?.gain, x.audioSegment?.speed, x.text?.string]),
    ),
    own: (p.doc.transcripts ?? []).filter((t) => t.transcriptVoiceoverRefId).map((t) => t.timeline?.superTau?.taus.map((x) => x.text?.string)),
    seq: p.sequences.map((s) => s.formattedWords.map((w) => w.formatted + w.trailing).join("")),
    comps: p.compositions.map((c) => c.taus.map((t) => t.text?.string)),
  });

  it("silence after the strip, undo the silence, undo the strip: exact at each step", () => {
    const p0 = freshProject();
    const { p1, rows } = strip(p0);
    const s = silence(p1, p0, false);
    const log = [...rows, ...s.rows];
    const u1 = undo(s.p, s.rows, log);
    expect(u1.refused.map((r) => r.why)).toEqual([]);
    expect(layers(u1.project)).toStrictEqual(layers(p1));
    const log2 = [...log, ...u1.done.map((d) => d.entry)];
    const u2 = undo(u1.project, rows, log2);
    expect(u2.refused.map((r) => r.why)).toEqual([]);
    expect(layers(u2.project)).toStrictEqual(layers(p0));
  }, 180_000);

  it("undo the strip while a silence elsewhere is applied: it goes through, and every stripped break is back", () => {
    const p0 = freshProject();
    const { p1, rows } = strip(p0);
    const s = silence(p1, p0, false);
    const u = undo(s.p, rows, [...rows, ...s.rows]);
    expect(u.refused.map((r) => r.why)).toEqual([]);
    // the breaks are back: the scan finds what it found before the strip
    const n = (p: ResolvedProject) => scanSpeakerChangeBreaks(p).reduce((k, x) => k + x.flagged.length, 0);
    expect(n(u.project)).toBe(n(p0));
  }, 180_000);

  it("undo the strip while a silence that took a stripped word is applied: refused, naming the word, nothing changed", () => {
    const p0 = freshProject();
    const { p1, rows } = strip(p0);
    const s = silence(p1, p0, true);
    const u = undo(s.p, rows, [...rows, ...s.rows]);
    expect(u.refused.length).toBe(1); // that track's row; the other track's undoes
    expect(u.refused[0].why).toMatch(/no longer on the track/);
    // the refused row's track is as the silence left it
    const refusedScene = (u.refused[0].row.inverse![0] as { sceneId: string }).sceneId;
    const clipsOf = (p: ResolvedProject) => JSON.stringify(p.tracks.find((t) => t.scene.id === refusedScene)!.scene.timeline.superTau.taus);
    expect(clipsOf(u.project)).toBe(clipsOf(s.p));
  }, 180_000);
});
