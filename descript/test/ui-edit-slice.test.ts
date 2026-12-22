/**
 * The slice the default tier runs on (ui-edit-slice.ts) is the whole episode with words taken out
 * and nothing else changed, and it still holds what the tests on it are about.
 */
import { describe, it, expect } from "vitest";
import { loadDoc } from "./fst-commit-fuzz-util.js";
import { uiEdit } from "./exact-fixtures.js";
import { keptStretches, sliceOf } from "./ui-edit-slice.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { compareWithRollup } from "../lib/episode/return-gate.js";
import type { DescriptDocument } from "../lib/types.js";

const whole = uiEdit();
const slice = resolveProject(sliceOf(whole.doc));
const kept = keptStretches(whole.doc);
const inKept = (w: { startTime: number }) => kept.some(([a, b]) => w.startTime >= a && w.startTime < b);
const said = (ws: readonly { formatted: string; trailing: string; startTime: number; endTime: number; speaker?: { speakerId?: string } }[]) =>
  ws.map((w) => [w.formatted, w.trailing, w.startTime, w.endTime, w.speaker?.speakerId]);

describe("the ui-edit slice", () => {
  it("its words are the episode's in the kept stretches: each track's, the sequence's, every composition's", () => {
    whole.tracks.forEach((t, i) => expect(said(slice.tracks[i].formattedWords)).toEqual(said(t.formattedWords.filter(inKept))));
    expect(said(slice.sequences[0].formattedWords)).toEqual(said(whole.sequences[0].formattedWords.filter(inKept)));
    expect(slice.sequences[0].wordsAreDerived).toBe(false);
    whole.compositions.forEach((c, i) => {
      expect(c.formattedWords.length).toBeGreaterThan(200);
      expect(said(slice.compositions[i].formattedWords)).toEqual(said(c.formattedWords));
    });
  });

  it("nothing else changed: the document is the same but for alignments and track and transcript text", () => {
    const rest = (d: DescriptDocument) =>
      JSON.stringify({
        ...d,
        mediaLibrary: { ...d.mediaLibrary, mediaRefs: d.mediaLibrary.mediaRefs.map((r) => ({ ...r, voiceover: r.voiceover && { ...r.voiceover, metadata: { ...r.voiceover.metadata, alignment: 0 } } })) },
        ...Object.fromEntries(
          (["sequenceScenes", "transcripts"] as const).map((k) => [k, (d[k] ?? []).map((s) => ({ ...s, timeline: { ...s.timeline, superTau: { ...s.timeline.superTau, taus: s.timeline.superTau.taus.map((t) => ({ ...t, text: 0 })) } } }))]),
        ),
      });
    expect(rest(slice.doc)).toBe(rest(resolveProject(loadDoc()).doc));
  });

  it("it is short, and still has words of both speakers in every long clip, overlaps, breaks, silenced words and stored text that is not our roll-up", () => {
    expect(slice.sequences[0].formattedWords.length).toBeLessThan(whole.sequences[0].formattedWords.length / 7);
    for (const t of slice.tracks) {
      expect(t.formattedWords.length).toBeGreaterThan(500);
      expect(t.formattedWords.filter((w) => w.trailing.includes("\n")).length).toBeGreaterThan(20);
      // words the track's silences hide: they are in the recording and not on the track
      expect(t.alignment.length).toBeGreaterThan(t.formattedWords.length);
      for (const x of t.scene.timeline.superTau.taus) if (x.audioSegment?.mediaRefId && x.audioSegment.duration > 900) expect(x.text.string.trim()).not.toBe("");
    }
    const [a, b] = slice.tracks.map((t) => t.formattedWords);
    expect(a.filter((w) => b.some((x) => x.startTime < w.endTime && w.startTime < x.endTime)).length).toBeGreaterThan(20);
    expect(compareWithRollup(slice)[0].stretches).toBeGreaterThan(0);
  });
});
