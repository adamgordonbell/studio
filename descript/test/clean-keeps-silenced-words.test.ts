/**
 * clean-keeps-silenced-words.test.ts — every command that rewrites a recording's words
 * (`replace-sequence-transcript`, `repair-timings`, `insert-words`, `carry-transcript`) leaves
 * the words no clip plays where they are.
 *
 * A recording's alignment holds every word it says, silenced or not: a restore reads the words
 * back from it, and the recording's own transcript shows them. The write replaces the whole list
 * and used to be handed the PLAYED words only, so every word under a silence was gone for good.
 * lib/recording-words.ts is where they are put back.
 */
import { describe, it, expect } from "vitest";
import { episode, shared } from "./exact-fixtures.js";
import { sliceRolledUp, tierRolledUp, WHOLE } from "./ui-edit-slice.js";
import { replaceTranscript } from "../lib/clean-into-descript.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { pickedWords } from "../lib/resolve-formatted-words.js";
import { applyFstEdit } from "../lib/fst/edits.js";
import { trackSlots } from "../lib/coordinate-clock.js";
import { textProblems } from "../lib/checked-clips.js";
import { notBefore } from "../lib/no-new.js";
import { renderFormattedWords } from "../lib/text/formatted-word.js";
import type { Edit } from "../lib/store/types.js";
import { recordingWords, setTrackWordsEdit } from "../lib/recording-words.js";
import { carryTranscriptEdits } from "../cli/carry-transcript.js";
import { withInsertedWords } from "../lib/insert-words.js";
import { repairTrackTimings } from "../cli/repair-timings.js";
import { asSeq, asTrack } from "../lib/clock-types.js";
import type { AlignmentWord, ResolvedProject, ResolvedTrack } from "../lib/types.js";
import { trackById } from "../lib/id-types.js";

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
const episode112 = async () => {
  const p = await episode("112");
  return shared("silenced:112", () => rollUp(p), (r) => [r.doc]);
};

/** The sequence's text with one word of each track spelled another way, written back: a write of every recording. */
function putBack(p: ResolvedProject): ResolvedProject {
  const seq = p.sequences[0];
  const { picked } = pickedWords(seq);
  const at = new Set(seq.tracks.map((_, t) => picked.findIndex((w, i) => i > 30 && w.origin.track === t)));
  const r = replaceTranscript(p, seq.mediaRef.id, renderFormattedWords(seq.formattedWords.map((w, i) => (at.has(i) ? { ...w, formatted: `${w.formatted}!` } : w))));
  expect([r.gate.errors, r.misses, r.made.length]).toEqual([[], [], seq.tracks.length]);
  return r.after;
}

// episode 112 in the exact tier, the ui-edit slice by default (SLICED_TESTS, vitest.config.ts)
describe("putting a transcript back", () => {
  it("keeps every word of the recordings that no clip plays, exactly as stored", async () => {
    const p0 = WHOLE ? await episode112() : tierRolledUp();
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
    expect(n).toBeGreaterThan(WHOLE ? 50 : 20);
    const before = textProblems(p0.doc);
    expect(notBefore(textProblems(p1.doc), before, (d) => d)).toEqual([]);
    expect(renderFormattedWords(p1.sequences[0].formattedWords).replaceAll("!", "")).toBe(renderFormattedWords(p0.sequences[0].formattedWords).replaceAll("!", ""));
  }, 120_000);
});

/** Three words in a row on the first track, well inside a clip; silenced; and a way to drag the
 *  silence back out of whatever a command made of the project. */
function silenceThree(p0: ResolvedProject) {
  const t = p0.sequences[0].tracks[0];
  const i = t.formattedWords.findIndex((w, k) => {
    const run = t.formattedWords.slice(k, k + 3);
    return k > 200 && run.length === 3 && run[2].endTime - run[0].startTime > 0.6 && run[2].endTime - run[0].startTime < 2 &&
      t.scene.timeline.superTau.taus.some((x) => x.audioSegment?.mediaRefId && x.audioSegment.offset < run[0].startTime - 2 && x.audioSegment.offset + x.audioSegment.duration > run[2].endTime + 2);
  });
  const run = t.formattedWords.slice(i, i + 3);
  const id = t.mediaRef.id;
  const stored = (p: ResolvedProject) => trackOf(p, id).alignment.filter((w) => w.startTime >= run[0].startTime && w.endTime <= run[2].endTime).map((w) => w.word);
  const played = (p: ResolvedProject) => trackOf(p, id).formattedWords.filter((w) => w.startTime >= run[0].startTime && w.endTime <= run[2].endTime).map((w) => w.bare);
  const redacted = applyFstEdit(p0, { op: "redact", clock: "track", track: trackById(id), s0: asTrack(run[0].startTime), s1: asTrack(run[2].endTime) });
  expect(played(redacted)).toEqual([]);
  const restore = (p: ResolvedProject): ResolvedProject => {
    const slots = trackSlots(trackOf(p, id).scene.timeline.superTau.taus);
    const k = slots.findIndex((s, j) => s.kind !== "audio" && slots[j - 1]?.kind === "audio" && Math.abs((slots[j - 1] as { seg: { srcEnd: number } }).seg.srcEnd - run[0].startTime) < 0.01);
    expect(k).toBeGreaterThan(0);
    const prev = slots[k - 1], next = slots[k + 1];
    if (prev.kind !== "audio" || next.kind !== "audio") throw new Error("no silence");
    const s0 = prev.seg.outStart + (prev.seg.srcEnd - prev.seg.srcStart) / prev.seg.speed;
    return applyFstEdit(p, { op: "restore", track: trackById(id), s0: asSeq(s0), s1: asSeq(next.seg.outStart) });
  };
  return { id, words: run.map((w) => w.bare), run, stored, played, redacted, restore };
}

const withRebuild = (p: ResolvedProject, edits: Edit[]) =>
  applyEdits(p, [...edits, { type: "rebuildSequenceAlignment", sequenceMediaRefId: p.sequences[0].mediaRef.id } as Edit], { share: true });

/** Six words of a track, played, crammed into a tenth of a second: what repair-timings heals. */
function packed(p: ResolvedProject, trackIndex: number): ResolvedProject {
  const t = p.sequences[0].tracks[trackIndex];
  const others = p.sequences[0].tracks.filter((x) => x !== t).flatMap((x) => x.formattedWords);
  const k = t.formattedWords.findIndex((w, i) => i > 20 && i < 190 && t.formattedWords.slice(i, i + 6).every((x) => x.startTime - w.startTime < 4) && !others.some((o) => o.startTime < w.startTime + 5 && o.endTime > w.startTime - 1));
  expect(k).toBeGreaterThan(0);
  const at = t.formattedWords[k].startTime;
  const words = t.formattedWords.map((w, i) => (i >= k && i < k + 6 ? { ...w, startTime: asTrack(at + (i - k) * 0.015), endTime: asTrack(at + (i - k + 1) * 0.015) } : w));
  return withRebuild(p, [setTrackWordsEdit(t, words)]);
}

describe("a stretch silenced, the recording's words rewritten, the silence restored", () => {
  const commands: { name: string; prepare?: (p: ResolvedProject) => ResolvedProject; run: (p: ResolvedProject, at: ReturnType<typeof silenceThree>) => ResolvedProject }[] = [
    { name: "replace-sequence-transcript", run: (p) => putBack(p) },
    {
      name: "repair-timings",
      prepare: (p) => packed(p, 0),
      run: (p) => {
        const done = repairTrackTimings(p.sequences[0]);
        expect(done.length).toBeGreaterThan(0);
        return withRebuild(p, done.map((r) => r.edit));
      },
    },
    {
      name: "insert-words",
      run: (p, { id }) => {
        const t = trackOf(p, id);
        const k = t.formattedWords.findIndex((w, i) => i > 20 && t.formattedWords[i + 1].startTime - w.endTime > 0.3);
        const start = t.formattedWords[k].endTime + 0.1;
        const r = withInsertedWords(recordingWords(t), [{ word: "zebra", start, end: start + 0.1 }]);
        expect(r.placed.length).toBe(1);
        const out = withRebuild(p, [setTrackWordsEdit(t, r.words)]);
        expect(trackOf(out, id).alignment.filter((w) => w.word === "zebra").length).toBe(1);
        expect(trackOf(out, id).alignment.length).toBe(t.alignment.length + 1);
        return out;
      },
    },
    {
      name: "carry-transcript",
      run: (p) => {
        const { edits, problems } = carryTranscriptEdits(p, p, 0.003);
        expect(problems).toEqual([]);
        return withRebuild(p, edits);
      },
    },
  ];
  // each on the slice, and in the exact tier the first, which writes every word, on the whole episode
  it.each([...commands.map((c) => ({ ...c, on: "the slice" })), ...(WHOLE ? [{ ...commands[0], on: "the whole episode" }] : [])])("$name gives the words back, on $on", ({ prepare, run, on }) => {
    const start0 = on === "the slice" ? sliceRolledUp() : tierRolledUp();
    const p0 = prepare ? prepare(start0) : start0;
    const s = silenceThree(p0);
    const p2 = run(s.redacted, s);
    expect(s.stored(p2)).toEqual(s.words);
    expect(s.played(p2)).toEqual([]);
    // every word no clip plays, not the three alone: text, times and flags
    for (const t of s.redacted.sequences[0].tracks) expect(silenced(trackOf(p2, t.mediaRef.id))).toEqual(silenced(t));
    const p3 = s.restore(p2);
    expect(s.played(p3)).toEqual(s.words);
    const before = textProblems(p0.doc);
    expect(notBefore(textProblems(p3.doc), before, (d) => d)).toEqual([]);
  }, 120_000);

  it("insert-words puts no word on top of a silenced one", () => {
    const s = silenceThree(sliceRolledUp());
    const [w] = s.run;
    const r = withInsertedWords(recordingWords(trackOf(s.redacted, s.id)), [{ word: "zebra", start: w.startTime, end: w.endTime }]);
    expect(r.placed).toEqual([]);
    expect(r.refused.length).toBe(1);
  }, 120_000);
});
