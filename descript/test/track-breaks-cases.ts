/**
 * track-breaks-cases.ts — the track-speaker-change-break fix (strip the speaker-change breaks
 * off the tracks) on one fixture: what it leaves, and its undo. Each fixture is its own test
 * file (track-breaks-ui-edit / -120 / -116.test.ts), so the three run in parallel and each
 * loads and strips its episode once for every case.
 *
 * WHAT STAYS OFF. A speaker-change break belongs to the sequence text only
 * (docs/document-format.md). After the strip nothing the tools do puts one back:
 *   - putting the transcript back (replace-sequence-transcript's path: lift, distributeToTracks
 *     → seqWordToTrack, setTrackWords, rebuild) leaves the rule finding none, although the
 *     sequence text it puts back has a break at every speaker change;
 *   - the track silences (the redact batch builder: silence-fillers, redact-bleeds; and
 *     remove-continuers' own builder), and the undo of each, give no track word a break it did
 *     not have.
 * The rule can still flag a few words after a silence (measured: 1 on the cleaned fixture, 7 and
 * 4 on the Descript-made ones), and each of them had its break on the track before the silence.
 * Those were real breaks inside one speaker's run. A silence takes sound away near it, and the
 * merge re-picks some crosstalk there, so a break that used to sit before the same speaker's
 * next word may now sit before the other speaker's. Nothing put a break back; the rule's verdict
 * depends on the roll-up, and the roll-up moved. The level remove-continuers reads is synthetic
 * (no audio in memory): every word loud on its own track, and short untranscribed sounds on each
 * track while the other speaker talks.
 *
 * THE UNDO, recorded as `lint --fix` records it, undone the way `descript revert` and the
 * editor's ⌘Z do:
 *   - Apply then undo leaves the WHOLE document byte-identical: the tracks, each recording's own
 *     transcript, the stored sequence text, the compositions. (Against the document as any
 *     applyEdits leaves it: on the cleaned fixture an empty batch already adds each composition's
 *     card boundary, before the fix does anything. And but for `validity.isAlignmentValid`,
 *     which any clip-text edit clears and nothing sets again.) (The fix's edit, setTrackTrailings,
 *     touches only the clips holding the words, so there is nothing else to record or restore.)
 *   - The run carries a run stamp and the pre-run fingerprint, and the self-check says ok.
 *   - Redo after undo is the fix again.
 *   - (ui-edit) A track silence applied after the strip and undone is still exact, and the
 *     strip's undo after it is exact too (clip fields as undo-continuers-exact holds them: the
 *     silence's undo marks the clip it restores suppressAutoMerge, with or without the strip).
 *   - (ui-edit) Undoing the strip while a later silence that took a stripped word is applied is
 *     REFUSED, naming the word, and changes nothing; the same undo with the silence elsewhere
 *     goes through.
 *
 * The test file mocks lib/audio/audio-energy.js (`vi.mock` has to sit in the test file) and
 * passes the holder its mock reads from as `energy`.
 */
import { expectAppRejects } from "./app-check.js";
import { describe, it, expect } from "vitest";
import { tick } from "./tick.js";
import { editorUndo, trackClips } from "./exact-fixtures.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { Edit } from "../lib/store/types.js";
import { setTrackWordsEdit } from "../lib/recording-words.js";
import type { ResolvedProject } from "../lib/types.js";
import type { ActionEntry } from "../lib/fst/resolved.js";
import { renderFormattedWords } from "../lib/text/formatted-word.js";
import { computeContinuerEdits } from "../lib/remove-continuers-edits.js";
import { liftCleanToSTT, distributeToTracks } from "../lib/clean-into-descript.js";
import { buildTrackRedactBatchEdits } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { stampRun, selfCheckRun } from "../lib/fst/run-check.js";
import { checkTiming, describeTiming } from "../lib/fst/timing-check.js";
import { allRules, runLint, planFixRuns } from "../lib/lint/index.js";
import { trackSpeakerChangeBreakRule, scanSpeakerChangeBreaks } from "../lib/lint/rules/track-speaker-change-break.js";

export type Energy = { map: Map<string, { rms: Float64Array; hz: number }> };

const RULE = "track-speaker-change-break" as const;
const flagged = (p: ResolvedProject) => scanSpeakerChangeBreaks(p).reduce((n, s) => n + s.flagged.length, 0);

/** The document as JSON, all of it but `validity.isAlignmentValid`: every edit that changes clip
 *  text clears that flag so Descript recalculates (doc-helpers invalidateAlignment), and the
 *  undo, which changes clip text too, leaves it cleared. One fixture (116) has it set. */
const doc = (p: ResolvedProject) => JSON.stringify({ ...p.doc, validity: p.doc.validity && { ...p.doc.validity, isAlignmentValid: undefined } });

/** The fix as `lint --fix --rule track-speaker-change-break` plans and records it: its own run. */
function strip(p0: ResolvedProject): { p1: ResolvedProject; rows: ActionEntry[] } {
  const runs = planFixRuns(runLint(p0.doc, [trackSpeakerChangeBreakRule]), p0, allRules, new Set([RULE]));
  expect(runs.map((r) => r.op)).toEqual([`lint:${RULE}`]);
  const p1 = applyEdits(p0, runs[0].edits);
  expect(flagged(p1)).toBe(0);
  const rows = stampRun(manualEntriesForEdits(p0, runs[0].edits, { op: runs[0].op }), p0);
  expect(rows.length).toBe(runs[0].edits.length);
  expect(rows.every((r) => r.inverse?.length === 1 && r.inverse[0].type === "setTrackTrailings")).toBe(true);
  expect(rows[0].runStamp?.pre).toBeDefined();
  return { p1, rows };
}

const undo = (p: ResolvedProject, rows: ActionEntry[], log: ActionEntry[]) => undoRows(p, rows, { live: new Set(rows.map((r) => r.id)), log });

/** Every track word's trailing, by recording + recording time + bare word. */
const trailings = (p: ResolvedProject) => {
  const m = new Map<string, string>();
  for (const t of p.tracks) for (const w of t.formattedWords) m.set(`${t.mediaRef.id}|${w.startTime}|${w.bare}`, w.trailing);
  return m;
};

/** No track word in `after` has a break it did not have in `before`, and every word the rule
 *  flags in `after` already had its break in `before`. */
function noBreakBack(before: ResolvedProject, after: ResolvedProject, what: string) {
  const was = trailings(before);
  const gained = [...trailings(after)].filter(([k, t]) => t.includes("\n") && was.has(k) && !was.get(k)!.includes("\n"));
  expect(gained.map(([k]) => k), `${what}: words that gained a break`).toEqual([]);
  for (const s of scanSpeakerChangeBreaks(after)) {
    for (const b of s.flagged) expect(was.get(`${s.track.mediaRef.id}|${b.start}|${b.bare}`), `${what}: "${b.bare}" @${b.start}`).toContain("\n");
  }
}

/** Apply, check, undo the way `descript revert` does, check. `rejects`: why the app would reject
 *  what the edits make, if it would. */
async function andUndo(p: ResolvedProject, edits: Edit[], op: string, rejects?: string) {
  expect(edits.length).toBeGreaterThan(0);
  const apply = () => applyEdits(p, edits, { share: true });
  const after = rejects ? expectAppRejects(rejects, apply) : apply();
  noBreakBack(p, after, op);
  await tick();
  const rows: ActionEntry[] = manualEntriesForEdits(p, edits, { op });
  const u = undoRows(after, rows, { live: new Set(rows.map((r) => r.id)), log: rows });
  expect(u.refused.map((r) => r.why)).toEqual([]);
  noBreakBack(p, u.project, `${op} undone`);
}

const HZ = 100;
/** Every word loud on its own track; a 0.3 s sound on each track every ~20 s the other talks and it is quiet. */
function synthEnergy(p: ResolvedProject) {
  const m = new Map<string, { rms: Float64Array; hz: number }>();
  for (const t of p.tracks) {
    const end = Math.max(...t.scene.timeline.superTau.taus.map((x) => (x.audioSegment ? x.audioSegment.offset + x.audioSegment.duration : 0)));
    const rms = new Float64Array(Math.ceil(end * HZ) + HZ).fill(0.0001);
    const set = (a: number, b: number) => { for (let i = Math.round(a * HZ); i < Math.round(b * HZ) && i < rms.length; i++) rms[i] = 0.3; };
    for (const w of t.formattedWords) set(w.startTime, w.endTime);
    const others = p.tracks.filter((o) => o.mediaRef.id !== t.mediaRef.id).flatMap((o) => o.formattedWords);
    let last = -Infinity;
    for (const w of others) {
      const at = (w.startTime + w.endTime) / 2;
      if (at - last < 20 || t.formattedWords.some((x) => x.endTime > at - 0.6 && x.startTime < at + 0.9)) continue;
      set(at, at + 0.3);
      last = at;
    }
    m.set(t.mediaRef.id, { rms, hz: HZ });
  }
  return m;
}

/** Every case on one fixture, from one load and one strip. */
export function trackBreakSuite(name: string, load: () => Promise<ResolvedProject>, energy: Energy) {
  // the load and the strip, done once and shared: every case starts from them and none changes them
  let stripped: Promise<{ p0: ResolvedProject; p1: ResolvedProject; rows: ActionEntry[] }> | undefined;
  const start = async () => {
    const s = await (stripped ??= load().then(async (p0) => (await tick(), { p0, ...strip(p0) })));
    await tick(); // the strip and what follows it are each long: yield between (test/tick.ts)
    return s;
  };
  let settled: string | undefined;
  /** The document as any applyEdits call leaves it, before the fix. */
  const settledDoc = (p0: ResolvedProject) => (settled ??= doc(applyEdits(p0, [])));

  describe(`after the strip, no speaker-change break comes back: ${name}`, () => {
    it("putting the transcript back (distributeToTracks, seqWordToTrack)", async () => {
      const { p1 } = await start();
      let putBack = 0;
      for (const seq of p1.sequences.filter((s) => s.tracks.length >= 2)) {
        await tick();
        const md = renderFormattedWords(seq.formattedWords);
        expect(md.split("\n").length).toBeGreaterThan(10); // the text put back has its speaker-change breaks
        const lift = liftCleanToSTT(seq.formattedWords, md);
        if (lift.unsupported.length) continue; // a text the lift cannot take back (not a clean)
        await tick();
        const p2 = applyEdits(p1, [
          ...distributeToTracks(lift, seq).map((u) => setTrackWordsEdit(u.track, u.words)),
          { type: "rebuildSequenceAlignment", sequenceMediaRefId: seq.mediaRef.id },
        ]);
        expect(flagged(p2)).toBe(0);
        putBack++;
      }
      expect(putBack).toBeGreaterThan(0);
    }, 120_000);

    it("the redact batch builder (silence-fillers, redact-bleeds), and its undo", async () => {
      const { p1 } = await start();
      const tracks = new Set(p1.tracks.map((t) => t.mediaRef.id as string));
      const direct = p1.compositions.some((c) => c.taus.some((t) => tracks.has(t.audioSegment?.mediaRefId ?? "")));
      const rejects = direct ? "a silenced word leaves the text of a composition clip that plays the track's recording directly (app-validate.test.ts)" : undefined;
      const specs = p1.tracks.flatMap((t) =>
        t.formattedWords.filter((_, i) => i % 120 === 9).map((w) => ({ trackMediaRefId: t.mediaRef.id, s0: w.startTime, s1: w.endTime })),
      );
      await andUndo(p1, buildTrackRedactBatchEdits(p1, specs).edits, "silence-fillers", rejects);
    }, 120_000);

    it("remove-continuers (its own builder), and its undo", async () => {
      const { p1 } = await start();
      energy.map = synthEnergy(p1);
      await tick();
      const { edits, continuers } = await computeContinuerEdits(p1, async () => "");
      expect(continuers.length).toBeGreaterThan(0);
      await andUndo(p1, edits, "remove-continuers");
    }, 120_000);
  });

  describe(`strip the speaker-change breaks, then undo: ${name}`, () => {
    it("revert's undo gives the whole document back byte for byte, and the self-check says ok; redo is the strip again", async () => {
      const { p0, p1, rows } = await start();
      const timing = checkTiming(p0, p1, { rows }); // it changes trailings only: no word moves
      expect(timing.violations, describeTiming(timing)).toEqual([]);
      expect(doc(p1)).not.toBe(doc(p0));
      const u = undo(p1, rows, rows);
      expect(u.refused.map((r) => r.why)).toEqual([]);
      expect(doc(u.project)).toBe(settledDoc(p0));
      const entries = u.done.map((d) => d.entry);
      expect(selfCheckRun(u.project, [...rows, ...entries], rows[0].runStamp!.id).status).toBe("ok");
      // redo: undo the undo
      const r = undo(u.project, entries, [...rows, ...entries]);
      expect(r.refused.map((x) => x.why)).toEqual([]);
      expect(doc(r.project)).toBe(doc(p1));
    }, 180_000);

    it("the editor's undo: the same", async () => {
      const { p0, p1, rows } = await start();
      expect(doc(await editorUndo(p1, rows))).toBe(settledDoc(p0));
    }, 180_000);
  });

  return start;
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

/** The strip and a later track silence (on the fixture `start` loads and strips). */
export function laterSilenceSuite(start: ReturnType<typeof trackBreakSuite>) {
  describe("the strip and a later track silence", () => {
    const silence = (p: ResolvedProject, p0: ResolvedProject, hit: boolean) => {
      const { edits } = buildTrackRedactBatchEdits(p, silenceSpecs(p0, hit));
      expect(edits.length).toBeGreaterThan(0);
      return { p: applyEdits(p, edits, { share: true }), rows: stampRun(manualEntriesForEdits(p, edits, { op: "silence-fillers" }), p) };
    };
    // the silence away from the flagged words, made once: the first two cases read it
    let elsewhere: ReturnType<typeof silence> | undefined;
    const silencedElsewhere = async () => {
      const { p0, p1 } = await start();
      return (elsewhere ??= silence(p1, p0, false));
    };
    const layers = (p: ResolvedProject) => ({
      clips: trackClips(p),
      own: (p.doc.transcripts ?? []).filter((t) => t.transcriptVoiceoverRefId).map((t) => t.timeline?.superTau?.taus.map((x) => x.text?.string)),
      seq: p.sequences.map((s) => s.formattedWords.map((w) => w.formatted + w.trailing).join("")),
      comps: p.compositions.map((c) => c.taus.map((t) => t.text?.string)),
    });

    it("silence after the strip, undo the silence, undo the strip: exact at each step", async () => {
      const { p0, p1, rows } = await start();
      const s = await silencedElsewhere();
      const log = [...rows, ...s.rows];
      const u1 = undo(s.p, s.rows, log);
      expect(u1.refused.map((r) => r.why)).toEqual([]);
      expect(layers(u1.project)).toStrictEqual(layers(p1));
      const log2 = [...log, ...u1.done.map((d) => d.entry)];
      const u2 = undo(u1.project, rows, log2);
      expect(u2.refused.map((r) => r.why)).toEqual([]);
      expect(layers(u2.project)).toStrictEqual(layers(p0));
    }, 180_000);

    it("undo the strip while a silence elsewhere is applied: it goes through, and every stripped break is back", async () => {
      const { p0, rows } = await start();
      const s = await silencedElsewhere();
      const u = undo(s.p, rows, [...rows, ...s.rows]);
      expect(u.refused.map((r) => r.why)).toEqual([]);
      // the breaks are back: the scan finds what it found before the strip
      expect(flagged(u.project)).toBe(flagged(p0));
    }, 180_000);

    it("undo the strip while a silence that took a stripped word is applied: refused, naming the word, nothing changed", async () => {
      const { p0, p1, rows } = await start();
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
}
