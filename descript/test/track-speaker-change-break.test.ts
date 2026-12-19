/**
 * track-speaker-change-break: the leftover paragraph breaks at speaker changes come off the
 * tracks, and nothing else moves.
 *
 * On real fixtures, in memory: one cleaned before the fix in replace-sequence-transcript (the
 * two-speaker FST document, which carries the leftovers) and two Descript-made ones. The fix must
 *   (a) leave a full rebuild of the sequence exactly as before (same words, same breaks), and
 *       the stored sequence text untouched;
 *   (b) take off only the flagged breaks, so every break inside one speaker's run stays;
 *   (c) leave the clips alone: count, offsets, durations; and the compositions, the
 *       recordings' alignment (including the app's word attributes) and each recording's own
 *       transcript;
 *   (d) do nothing the second time.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import JSZip from "jszip";
import { freshProject } from "./fst-commit-fuzz-util.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { Edit } from "../lib/store/types.js";
import type { ResolvedProject } from "../lib/types.js";
import { renderFormattedWords } from "../lib/text/formatted-word.js";
import { trackSpeakerChangeBreakRule, scanSpeakerChangeBreaks, unbreak } from "../lib/lint/rules/track-speaker-change-break.js";
import { allRules, liveRules, runLint, collectFixEdits } from "../lib/lint/index.js";

async function backup(rel: string): Promise<ResolvedProject> {
  const zip = await JSZip.loadAsync(readFileSync(join(__dirname, "fixtures", rel)));
  return resolveProject(JSON.parse(await zip.file("document.json")!.async("string")));
}

const check = (p: ResolvedProject) => trackSpeakerChangeBreakRule.check({ doc: p.doc, project: p } as Parameters<typeof trackSpeakerChangeBreakRule.check>[0]);
const fixOf = (p: ResolvedProject) => trackSpeakerChangeBreakRule.fix!(p, check(p));
const multi = (p: ResolvedProject) => p.sequences.filter((s) => s.tracks.length >= 2);
const fullRebuild = (p: ResolvedProject) =>
  applyEdits(p, multi(p).map((s): Edit => ({ type: "rebuildSequenceAlignment", sequenceMediaRefId: s.mediaRef.id, full: true })));
const seqText = (p: ResolvedProject, id: string) => {
  const s = p.sequences.find((x) => x.mediaRef.id === id)!;
  return { text: renderFormattedWords(s.formattedWords), words: s.formattedWords.map((w) => `${w.bare}@${w.startTime}`).join(" ") };
};
const geometry = (p: ResolvedProject) =>
  JSON.stringify(p.tracks.map((t) => t.scene.timeline.superTau.taus.map((x) => [x.id, x.audioSegment, x.isBlocked ?? false])));

function holdsTheProperty(p0: ResolvedProject, opts: { expectFlagged: boolean }) {
  const scans = scanSpeakerChangeBreaks(p0);
  const flagged = scans.reduce((n, s) => n + s.flagged.length, 0);
  if (opts.expectFlagged) expect(flagged).toBeGreaterThan(0);
  expect(scans.filter((s) => s.flagged.length && s.unfixable).map((s) => s.unfixable)).toEqual([]);

  const edits = fixOf(p0);
  expect(edits.every((e) => e.type === "setTrackTrailings")).toBe(true);
  expect(edits.length).toBe(scans.filter((s) => s.flagged.length).length); // no track held back by the fix's last check
  const p1 = applyEdits(p0, edits);

  // (a) a full rebuild gives the same sequence text, word for word and break for break
  const r0 = fullRebuild(p0), r1 = fullRebuild(p1);
  for (const s of multi(p0)) {
    expect(seqText(r1, s.mediaRef.id)).toEqual(seqText(r0, s.mediaRef.id));
    expect(seqText(p1, s.mediaRef.id)).toEqual(seqText(p0, s.mediaRef.id)); // and what is stored is untouched
  }

  // (b) the only track words that change are the flagged ones, "\n" → " "
  let realBreaksKept = 0;
  for (const t0 of p0.tracks) {
    const t1 = p1.tracks.find((x) => x.scene.id === t0.scene.id)!;
    const scan = scans.find((s) => s.track.scene.id === t0.scene.id);
    const hit = new Set((scan?.flagged ?? []).map((b) => `${b.start}|${b.bare}`));
    expect(t1.formattedWords.length).toBe(t0.formattedWords.length);
    t0.formattedWords.forEach((w, i) => {
      const after = t1.formattedWords[i];
      expect([after.bare, after.formatted, after.startTime, after.endTime]).toEqual([w.bare, w.formatted, w.startTime, w.endTime]);
      if (hit.has(`${w.startTime}|${w.bare}`)) expect(after.trailing).toBe(unbreak(w.trailing));
      else {
        expect(after.trailing).toBe(w.trailing);
        if (w.trailing.includes("\n")) realBreaksKept++;
      }
    });
  }
  expect(realBreaksKept).toBeGreaterThan(0);

  // (c) clips, compositions and the recordings' words untouched
  expect(geometry(p1)).toBe(geometry(p0));
  // (against an empty batch: applyEdits re-places composition markers on every call, and on one
  // fixture that alone moves some — nothing to do with this fix)
  expect(JSON.stringify(p1.doc.compositions)).toBe(JSON.stringify(applyEdits(p0, []).doc.compositions));
  for (const t0 of p0.tracks) {
    const t1 = p1.tracks.find((x) => x.scene.id === t0.scene.id)!;
    expect(t1.alignment).toEqual(t0.alignment); // the app's word attrs too
    // every clip's text is what it was but for the breaks (a wordless clip keeps its " ")
    const texts = (t: typeof t0) => t.scene.timeline.superTau.taus.map((x) => unbreak(x.text?.string ?? ""));
    expect(texts(t1)).toEqual(texts(t0));
  }

  const own = (p: ResolvedProject) => JSON.stringify((p.doc.transcripts ?? []).filter((t) => t.transcriptVoiceoverRefId));
  expect(own(p1)).toBe(own(p0));

  // (d) a second run finds nothing, so it has nothing to apply
  expect(check(p1)).toEqual([]);
  expect(fixOf(p1)).toEqual([]);
  return { flagged, p1 };
}

describe("track-speaker-change-break", () => {
  it("a project cleaned before the fix: its leftover breaks come off, the sequence text does not move", () => {
    const p0 = freshProject();
    const { flagged } = holdsTheProperty(p0, { expectFlagged: true });
    // most of this project's speaker changes carry a leftover break on the track
    expect(flagged).toBeGreaterThan(400);
  }, 120_000);

  it("a Descript-made sequence: the breaks the transcriber put at speaker changes are flagged too, and safe to take off", async () => {
    holdsTheProperty(await backup("120/120-full.debackup"), { expectFlagged: true });
  }, 120_000);

  it("a cut Descript-made project: clip-final breaks are never flagged", async () => {
    const p0 = await backup("116/116.debackup");
    const scans = scanSpeakerChangeBreaks(p0);
    expect(scans.reduce((n, s) => n + s.clipFinalBreaks, 0)).toBeGreaterThan(0);
    const { p1 } = holdsTheProperty(p0, { expectFlagged: true });
    // every clip that ended its text with a break still does
    for (const t0 of p0.tracks) {
      const t1 = p1.tracks.find((x) => x.scene.id === t0.scene.id)!;
      t0.scene.timeline.superTau.taus.forEach((tau, i) => {
        if (tau.text?.string?.endsWith("\n")) expect(t1.scene.timeline.superTau.taus[i].text?.string?.endsWith("\n")).toBe(true);
      });
    }
  }, 120_000);

  it("every flagged word is followed, in the roll-up, by the other speaker", () => {
    const p0 = freshProject();
    const rolled = fullRebuild(p0);
    for (const scan of scanSpeakerChangeBreaks(p0)) {
      const words = rolled.sequences.find((s) => s.mediaRef.id === scan.sequence.mediaRef.id)!.formattedWords;
      const sid = scan.track.formattedWords[0].speaker?.speakerId;
      for (const b of scan.flagged) {
        // to the microsecond: the roll-up's clock is rounded to it (ROLLUP_VERSION 2); the stored
        // words carry the track's own float times (221.62099999999998 against 221.621)
        const i = words.findIndex((w) => Math.abs(w.startTime - b.seqStart) < 1e-6 && w.bare === b.bare && w.speaker?.speakerId === sid);
        expect(i).toBeGreaterThanOrEqual(0);
        expect(words[i + 1].speaker?.speakerId).not.toBe(sid);
        expect(words[i].trailing).toBe("\n"); // the roll-up writes this break itself
      }
    }
  }, 120_000);
  it("the fix is opt-in: a plain fix-all leaves it, naming the rule applies it", () => {
    const p0 = freshProject();
    const result = runLint(p0.doc, [trackSpeakerChangeBreakRule]);
    expect((result.issuesByRule.get("track-speaker-change-break") ?? []).length).toBeGreaterThan(0); // still reported
    const plain = collectFixEdits(result, p0, allRules);
    expect(plain).toEqual([]);
    expect(JSON.stringify(applyEdits(p0, plain).tracks.map((t) => t.formattedWords))).toBe(JSON.stringify(p0.tracks.map((t) => t.formattedWords)));
    const named = collectFixEdits(result, p0, allRules, new Set(["track-speaker-change-break"] as const));
    expect(named.length).toBe(2);
    expect(named.every((e) => e.type === "setTrackTrailings")).toBe(true);
  }, 120_000);

  it("the editor's live relint does not run it (it rolls the whole sequence up)", () => {
    expect(liveRules.map((r) => r.name)).not.toContain("track-speaker-change-break");
    expect(allRules.map((r) => r.name)).toContain("track-speaker-change-break");
    const serve = readFileSync(join(__dirname, "../cli/fst-serve.ts"), "utf8");
    expect(serve).toMatch(/runLintYielding\(docAtStart, liveRules,/);
    expect(serve).not.toMatch(/runLintYielding\([^)]*allRules/);
  });
});
