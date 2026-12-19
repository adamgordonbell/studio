/**
 * undo-keeps-stored-breaks.test.ts — silence then undo leaves the STORED sequence text as it
 * was, byte for byte, on a project whose stored text is not what a full rebuild would write.
 *
 * Such projects exist: an older roll-up left out paragraph breaks the tracks carry (one
 * speaker's track breaks a paragraph, the combined text runs on). The partial rebuild
 * re-merges only a span around the words an edit changed, and inside that span it used to
 * write the fresh merge's trailing for every word, so the track's break came into the combined
 * text at a word no edit touched, and the undo, re-merging the same span, wrote it again.
 * A silence snapped outward to the 0.1 s grid makes those spans wider, and on a real episode
 * one silencing pass and its undo added 51 breaks. A word in the span that the edit did not
 * change, beside the same neighbour as before, keeps its stored trailing.
 */
import { describe, it, expect } from "vitest";
import { freshProject } from "./fst-commit-fuzz-util.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { buildTrackRedactBatchEdits } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { computeRevert, rejoinRestoredEdits } from "../lib/fst/revert.js";
import { partialRebuildBase } from "../lib/store/sequence-alignment.js";
import type { Edit } from "../lib/store/types.js";
import type { ManualEntry } from "../lib/fst/resolved.js";
import type { FormattedWord, ResolvedProject } from "../lib/types.js";

const seqText = (p: ResolvedProject) => p.sequences[0].formattedWords.map((w) => w.formatted + w.trailing).join("");
const compTexts = (p: ResolvedProject) => p.compositions.map((c) => c.formattedWords.map((w) => w.formatted + w.trailing).join(""));
const clips = (p: ResolvedProject) =>
  p.tracks.map((t) => t.scene.timeline.superTau.taus.map((x) => [x.id, x.audioSegment?.offset, x.audioSegment?.duration, x.text?.string]));
const fullRebuild = (p: ResolvedProject) =>
  applyEdits(p, [{ type: "rebuildSequenceAlignment", sequenceMediaRefId: p.sequences[0].mediaRef.id, full: true } as Edit]);

/** The batched undo of cli/revert.ts: clip edits first, one re-join, one partial rebuild. */
function undo(start: ResolvedProject, rows: ManualEntry[]): ResolvedProject {
  let project = start;
  const bases = new Map(project.sequences.map((sq) => [sq.mediaRef.id, partialRebuildBase(sq)]));
  const owed = new Map<string, Edit>();
  const restored: Parameters<typeof rejoinRestoredEdits>[1] = [];
  for (const row of [...rows].reverse()) {
    const plan = computeRevert(project, row);
    if (!plan.ok) throw new Error(plan.reason);
    for (const e of plan.edits) if (e.type === "rebuildSequenceAlignment") owed.set(e.sequenceMediaRefId, e);
    project = applyEdits(project, plan.edits.filter((e) => e.type !== "rebuildSequenceAlignment"), { rebuildLater: true });
    for (const l of row.applied ?? []) if (l.kind === "silence" && l.track) restored.push({ refId: l.refId, bands: l.bands, host: l.host });
  }
  const joins = rejoinRestoredEdits(project, restored);
  if (joins.length) project = applyEdits(project, joins, { rebuildLater: true });
  return applyEdits(project, [...owed.values()], { rebuildBases: bases });
}

/**
 * The project: the fixture as the roll-up reads it, then one track clip given a paragraph
 * break inside its speaker's run that the stored sequence text does not have (the clip's text
 * changed under the sequence, as the older roll-up left it). And the silence: the word two on
 * from that break, close enough that the partial rebuild's span covers the break, with its cut
 * snapped outward to the track grid.
 */
function scenario() {
  const raw = freshProject();
  const p = fullRebuild(raw);
  const seqWords = p.sequences[0].formattedWords;
  for (const [ti, track] of p.tracks.entries()) {
    const ws = track.formattedWords;
    for (let i = 0; i + 3 < ws.length; i++) {
      const [w, mid, x, after] = [ws[i], ws[i + 1], ws[i + 2], ws[i + 3]];
      if (w.trailing !== " " || mid.trailing !== " " || x.trailing !== " ") continue;
      if (x.startTime - 0.5 > (w.startTime + w.endTime) / 2 || after.startTime - x.endTime < 0.15) continue;
      const tau = track.scene.timeline.superTau.taus.find((t) => {
        const a = t.audioSegment;
        return a?.mediaRefId && a.offset < w.startTime && a.offset + a.duration > after.endTime;
      });
      const pair = `${w.formatted} ${mid.formatted} ${x.formatted}`;
      if (!tau || tau.text.string.split(pair).length !== 2) continue;
      // the combined text runs w → mid on, one speaker, no break
      const k = seqWords.findIndex((s) => s.bare === w.bare && Math.abs(s.startTime - w.startTime) < 1e-3);
      const sp = (f: FormattedWord | undefined) => f?.speaker?.speakerId;
      if (k < 0 || seqWords[k].trailing !== " " || seqWords[k + 1]?.bare !== mid.bare || sp(seqWords[k + 1]) !== sp(seqWords[k])) continue;
      // the silence's cut must snap outward (silence on both sides of the word)
      const spec = { trackMediaRefId: track.mediaRef.id, s0: x.startTime, s1: x.endTime } as Parameters<typeof buildTrackRedactBatchEdits>[1][number];
      const spacer = (buildTrackRedactBatchEdits(p, [spec]).edits[0] as Extract<Edit, { type: "replaceTau" }>).newTaus?.find((n) => !n.mediaRefId);
      const d = spacer?.duration ?? 0;
      if (Math.abs(d * 10 - Math.round(d * 10)) > 1e-9 || Math.abs(d - (x.endTime - x.startTime)) < 1e-6) continue;

      const doc = structuredClone(p.doc);
      const t = doc.sequenceScenes?.flatMap((s) => s.timeline?.superTau?.taus ?? []).find((q) => q.id === tau.id) as typeof tau | undefined;
      if (!t) continue;
      t.text.string = tau.text.string.replace(pair, `${w.formatted}\n${mid.formatted} ${x.formatted}`);
      const p0 = resolveProject(doc);
      return { p0, ti, w, spec };
    }
  }
  throw new Error("no such stretch in the fixture");
}

describe("silence then undo on a project whose stored text lacks a track's paragraph break", () => {
  it("stored sequence text and every composition's text come back byte for byte", () => {
    const { p0, ti, w, spec } = scenario();
    // the setup: the track has the break, the stored combined text does not, a full rebuild would
    expect(p0.tracks[ti].formattedWords.find((x) => x.startTime === w.startTime)?.trailing).toBe("\n");
    expect(seqText(p0)).not.toBe(seqText(fullRebuild(p0)));

    const { edits } = buildTrackRedactBatchEdits(p0, [spec]);
    const rows = manualEntriesForEdits(p0, edits, { op: "remove-continuers" });
    const p1 = applyEdits(p0, edits, { share: true });
    expect(seqText(p1)).not.toBe(seqText(p0)); // the silenced word left the combined text
    // the forward edit did not take the track's break into the combined text either
    expect(seqText(p1).split("\n").length).toBe(seqText(p0).split("\n").length);

    const p2 = undo(p1, rows);
    expect(clips(p2)).toStrictEqual(clips(p0));
    expect(seqText(p2)).toBe(seqText(p0));
    expect(compTexts(p2)).toStrictEqual(compTexts(p0));
  }, 120_000);
});
