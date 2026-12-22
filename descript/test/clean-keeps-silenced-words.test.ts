/**
 * clean-keeps-silenced-words.test.ts — putting a transcript back (`replace-sequence-transcript`)
 * leaves the words no clip plays where they are.
 *
 * A recording's alignment holds every word it says, silenced or not: a restore reads the words
 * back from it, and the recording's own transcript shows them. The write replaces the whole list
 * and used to be handed the PLAYED words only, so every word under a silence was gone for good.
 */
import { describe, it, expect } from "vitest";
import { episode, shared } from "./exact-fixtures.js";
import { liftCleanToSTT, distributeToTracks } from "../lib/clean-into-descript.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { applyFstEdit } from "../lib/fst/edits.js";
import { resolveAll } from "../lib/coordinate-clock.js";
import { validateDrift } from "../lib/validate-drift.js";
import { renderFormattedWords } from "../lib/text/formatted-word.js";
import { setTrackWordsEdit, type Edit } from "../lib/store/types.js";
import { asSeq, asTrack } from "../lib/clock-types.js";
import type { AlignmentWord, ResolvedProject, ResolvedTrack } from "../lib/types.js";

const key = (w: AlignmentWord) => `${w.word}|${w.startTime}|${w.endTime}`;
/** The recording's words no clip of the track plays. */
const silenced = (t: ResolvedTrack) => {
  const played = new Set(t.formattedWords.map((w) => `${w.bare}|${w.startTime}|${w.endTime}`));
  return t.alignment.filter((w) => !played.has(key(w)));
};
const trackOf = (p: ResolvedProject, id: string) => p.tracks.find((t) => t.mediaRef.id === id)!;
const transcriptText = (t: ResolvedTrack) => t.transcript.timeline!.superTau.taus.map((x) => x.text.string).join("");

/** The command rolls the sequence up from its tracks before it reads it. */
const rollUp = (p: ResolvedProject) => applyEdits(p, [{ type: "rebuildSequenceAlignment", sequenceMediaRefId: p.sequences[0].mediaRef.id, full: true } as Edit]);
const start = async (name: string) => {
  const p = await episode(name);
  return shared(`silenced:${name}`, () => rollUp(p), (r) => [r.doc]);
};

/** The sequence's text, changed by `clean`, written back. */
function putBack(p: ResolvedProject, clean = (md: string) => md): ResolvedProject {
  const seq = p.sequences[0];
  const lift = liftCleanToSTT(seq.formattedWords, clean(renderFormattedWords(seq.formattedWords)));
  expect(lift.unsupported).toEqual([]);
  return applyEdits(p, [
    ...distributeToTracks(lift, seq).map((u) => setTrackWordsEdit(u.trackMediaRefId, u.words)),
    { type: "rebuildSequenceAlignment", sequenceMediaRefId: seq.mediaRef.id } as Edit,
  ]);
}

describe("putting a transcript back on episode 112", () => {
  it("keeps every word of the recordings that no clip plays, exactly as stored", async () => {
    const p0 = await start("112");
    const p1 = putBack(p0);
    let n = 0;
    for (const t of p0.sequences[0].tracks) {
      const after = trackOf(p1, t.mediaRef.id);
      const byKey = new Map(after.alignment.map((w) => [key(w), w]));
      const quiet = silenced(t);
      expect(quiet.map((w) => byKey.get(key(w)))).toEqual(quiet);
      n += quiet.length;
      expect(after.alignment.length).toBe(t.alignment.length);
      // nothing silenced is played now, and the recording's own transcript still says it all
      expect(after.formattedWords.length).toBe(t.formattedWords.length);
      expect(transcriptText(after).split(/\s+/).filter(Boolean).length).toBe(transcriptText(t).split(/\s+/).filter(Boolean).length);
    }
    expect(n).toBeGreaterThan(50);
    const before = new Set(validateDrift(p0));
    expect(validateDrift(p1).filter((d) => !before.has(d))).toEqual([]);
    expect(renderFormattedWords(p1.sequences[0].formattedWords)).toBe(renderFormattedWords(p0.sequences[0].formattedWords));
  }, 120_000);
});

describe("a stretch silenced, the transcript replaced, the silence restored", () => {
  it("gives the words back", async () => {
    const p0 = await start("ui-edit");
    // three words in a row on one track, well inside a clip
    const t = p0.sequences[0].tracks[0];
    const i = t.formattedWords.findIndex((w, k) => {
      const run = t.formattedWords.slice(k, k + 3);
      return k > 200 && run.length === 3 && run[2].endTime - run[0].startTime > 0.6 && run[2].endTime - run[0].startTime < 2 &&
        t.scene.timeline.superTau.taus.some((x) => x.audioSegment?.mediaRefId && x.audioSegment.offset < run[0].startTime - 2 && x.audioSegment.offset + x.audioSegment.duration > run[2].endTime + 2);
    });
    const run = t.formattedWords.slice(i, i + 3);
    const inRun = (tr: ResolvedTrack) => tr.formattedWords.filter((w) => w.startTime >= run[0].startTime && w.endTime <= run[2].endTime).map((w) => w.bare);

    const p1 = applyFstEdit(p0, { op: "redact", trackMediaRefId: t.mediaRef.id, s0: asTrack(run[0].startTime), s1: asTrack(run[2].endTime) });
    expect(inRun(trackOf(p1, t.mediaRef.id))).toEqual([]);
    const p2 = putBack(p1);
    expect(trackOf(p2, t.mediaRef.id).alignment.filter((w) => w.startTime >= run[0].startTime && w.endTime <= run[2].endTime).map((w) => w.word)).toEqual(run.map((w) => w.bare));

    // the silence, found on the track, dragged back whole
    const slots = resolveAll(trackOf(p2, t.mediaRef.id).scene.timeline.superTau.taus);
    const k = slots.findIndex((s, j) => s.kind !== "audio" && slots[j - 1]?.kind === "audio" && Math.abs((slots[j - 1] as { seg: { srcEnd: number } }).seg.srcEnd - run[0].startTime) < 0.01);
    expect(k).toBeGreaterThan(0);
    const prev = slots[k - 1], next = slots[k + 1];
    if (prev.kind !== "audio" || next.kind !== "audio") throw new Error("no silence");
    const s0 = prev.seg.outStart + (prev.seg.srcEnd - prev.seg.srcStart) / prev.seg.speed;
    const p3 = applyFstEdit(p2, { op: "restore", trackMediaRefId: t.mediaRef.id, s0: asSeq(s0), s1: asSeq(next.seg.outStart) });
    expect(inRun(trackOf(p3, t.mediaRef.id))).toEqual(run.map((w) => w.bare));
    const before = new Set(validateDrift(p0));
    expect(validateDrift(p3).filter((d) => !before.has(d))).toEqual([]);
  }, 120_000);
});
