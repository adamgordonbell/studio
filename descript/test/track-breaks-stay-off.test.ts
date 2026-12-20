/**
 * track-breaks-stay-off.test.ts — once the speaker-change breaks are off the tracks
 * (track-speaker-change-break's fix), nothing the tools do afterwards puts one back.
 *
 * A speaker-change break belongs to the sequence text only (docs/document-format.md). After
 * the strip, on each fixture:
 *   - putting the transcript back (replace-sequence-transcript's path: lift, distributeToTracks
 *     → seqWordToTrack, setTrackWords, rebuild) leaves the rule finding none, although the
 *     sequence text it puts back has a break at every speaker change;
 *   - the track silences (the redact batch builder: silence-fillers, redact-bleeds; and
 *     remove-continuers' own builder), and the undo of each, give no track word a break it did
 *     not have.
 * The rule can still flag a few words after a silence (measured: 1 on the cleaned fixture, 7 and
 * 4 on the Descript-made ones), and each of them had its break on the track before the silence.
 * Those were real breaks inside one speaker's run. A silence takes sound away near it, and the
 * merge re-picks some crosstalk there, so a break that
 * used to sit before the same speaker's next word may now sit before the other speaker's.
 * Nothing put a break back; the rule's verdict depends on the roll-up, and the roll-up moved.
 * The level remove-continuers reads is synthetic (no audio in memory): every word loud on its
 * own track, and short untranscribed sounds on each track while the other speaker talks.
 */
import { describe, it, expect, vi } from "vitest";
import { backupProject } from "./fixture-docs.js";
import { tick } from "./tick.js";
import { freshProject } from "./fst-commit-fuzz-util.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { setTrackWordsEdit, type Edit } from "../lib/store/types.js";
import type { ResolvedProject } from "../lib/types.js";
import type { ActionEntry } from "../lib/fst/resolved.js";
import { renderFormattedWords } from "../lib/text/formatted-word.js";

let ENERGY = new Map<string, { rms: Float64Array; hz: number }>();
vi.mock("../lib/audio/audio-energy.js", async (orig) => ({
  ...(await orig<typeof import("../lib/audio/audio-energy.js")>()),
  buildHighResEnergyMap: async () => ENERGY,
}));
const { computeContinuerEdits } = await import("../lib/remove-continuers-edits.js");
const { liftCleanToSTT, distributeToTracks } = await import("../lib/clean-into-descript.js");
const { buildTrackRedactBatchEdits } = await import("../lib/fst/edits.js");
const { manualEntriesForEdits } = await import("../lib/fst/record-edit.js");
const { undoRows } = await import("../lib/fst/undo-rows.js");
const { allRules, runLint, planFixRuns } = await import("../lib/lint/index.js");
const { trackSpeakerChangeBreakRule, scanSpeakerChangeBreaks } = await import("../lib/lint/rules/track-speaker-change-break.js");

const flagged = (p: ResolvedProject) => scanSpeakerChangeBreaks(p).reduce((n, s) => n + s.flagged.length, 0);

function strip(p0: ResolvedProject): ResolvedProject {
  const runs = planFixRuns(runLint(p0.doc, [trackSpeakerChangeBreakRule]), p0, allRules, new Set(["track-speaker-change-break"] as const));
  expect(runs.length).toBe(1);
  const p1 = applyEdits(p0, runs[0].edits);
  expect(flagged(p1)).toBe(0);
  return p1;
}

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

/** Apply, check, undo the way `descript revert` does, check. */
async function andUndo(p: ResolvedProject, edits: Edit[], op: string) {
  expect(edits.length).toBeGreaterThan(0);
  const after = applyEdits(p, edits, { share: true });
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

describe.each([
  ["a project cleaned before the replace fix", async () => freshProject()],
  ["a Descript-made sequence", () => backupProject("120/120-full.debackup")],
  ["a cleaned episode with clip-final breaks", () => backupProject("116/116.debackup")],
])("after the strip, no speaker-change break comes back: %s", (_name, load) => {
  // the strip, done once and shared: every case starts from it and none changes it
  let stripped: Promise<ResolvedProject> | undefined;
  const start = async () => {
    const p = await (stripped ??= load().then(async (p0) => (await tick(), strip(p0))));
    await tick(); // the strip and what follows it are each long: yield between (test/tick.ts)
    return p;
  };

  it("putting the transcript back (distributeToTracks, seqWordToTrack)", async () => {
    const p1 = await start();
    let putBack = 0;
    for (const seq of p1.sequences.filter((s) => s.tracks.length >= 2)) {
      await tick();
      const md = renderFormattedWords(seq.formattedWords);
      expect(md.split("\n").length).toBeGreaterThan(10); // the text put back has its speaker-change breaks
      const lift = liftCleanToSTT(seq.formattedWords, md);
      if (lift.unsupported.length) continue; // a text the lift cannot take back (not a clean)
      await tick();
      const p2 = applyEdits(p1, [
        ...distributeToTracks(lift, seq).map((u) => setTrackWordsEdit(u.trackMediaRefId, u.words)),
        { type: "rebuildSequenceAlignment", sequenceMediaRefId: seq.mediaRef.id },
      ]);
      expect(flagged(p2)).toBe(0);
      putBack++;
    }
    expect(putBack).toBeGreaterThan(0);
  }, 120_000);

  it("the redact batch builder (silence-fillers, redact-bleeds), and its undo", async () => {
    const p1 = await start();
    const specs = p1.tracks.flatMap((t) =>
      t.formattedWords.filter((_, i) => i % 120 === 9).map((w) => ({ trackMediaRefId: t.mediaRef.id, s0: w.startTime, s1: w.endTime })),
    );
    await andUndo(p1, buildTrackRedactBatchEdits(p1, specs).edits, "silence-fillers");
  }, 120_000);

  it("remove-continuers (its own builder), and its undo", async () => {
    const p1 = await start();
    ENERGY = synthEnergy(p1);
    await tick();
    const { edits, continuers } = await computeContinuerEdits(p1, async () => "");
    expect(continuers.length).toBeGreaterThan(0);
    await andUndo(p1, edits, "remove-continuers");
  }, 120_000);
});
