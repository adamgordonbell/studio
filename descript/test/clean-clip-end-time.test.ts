/**
 * A word that crosses its clip's edge is handed back to its track in TRACK time, both ends.
 * The clip end has no source time of its own (clip ranges exclude their end), nor has a point
 * before the clip's start, and the word used to keep its sequence time there: on a track shifted
 * by a silence, a time off the track's clock. A word a clip's edge cuts through is written once,
 * whole, for the clip that holds it (lib/word-slice.ts).
 */
import { asRef } from "../lib/clock-types.js";
import { describe, expect, it } from "vitest";
import { resolveProject, makeTau } from "../lib/doc-helpers.js";
import { rebuildSequenceFromTracks } from "../lib/store/sequence-alignment.js";
import { liftCleanToSTT, distributeToTracks, keepUnplayableEdits, seqWordToTrack } from "../lib/clean-into-descript.js";
import { textProblems } from "../lib/checked-clips.js";
import { renderFormattedWords } from "../lib/text/formatted-word.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { setTrackWordsEdit } from "../lib/recording-words.js";
import { asSeqWords } from "../lib/text-layer.js";
import type { DescriptDocument, AlignmentWord, Tau } from "../lib/types.js";

type Said = [word: string, start: number, end: number][];
const HELLO: Said = [["hello", 3.5, 4.0], ["world", 4.2, 5.3]];

/** `said`: track A's words. `clips`: track A's clips as [source start, source end], each after a 1 s silence but the first. */
function load(clipStart = 0, clips: [number, number][] = [[clipStart, 5]], gap = 1, said = HELLO): DescriptDocument {
  const w = (word: string, s: number, e: number, spk: string): AlignmentWord => ({ word, startTime: s, endTime: e, speaker: { speakerId: spk } });
  const tau = (text: string, ref: string | undefined, offset: number, duration: number, id: string): Tau => {
    const t = Object.assign(makeTau({ text, mediaRefId: ref ?? "x", offset: asRef(offset), duration }), { id }) as Tau;
    if (!ref) delete (t.audioSegment as { mediaRefId?: string }).mediaRefId;
    return t;
  };
  const tl = (taus: Tau[], id: string) => ({ id: `${id}-tl`, superTau: { id: `${id}-st`, taus } });
  // Track A: shifted 10 s by a spacer; its only clip plays source [0,5) and cuts INTO "world" (4.2–5.3).
  const a = said.map(([word, s, e]) => w(word, s, e, "spkA"));
  const b = [w("echo", 20.0, 20.3, "spkB"), w("foxtrot", 20.4, 20.7, "spkB")];
  const ref = (id: string, alignment: AlignmentWord[], trackSceneIds?: string[]) => ({ id, audio: { duration: 30, ...(trackSceneIds ? { trackSceneIds } : {}) }, voiceover: { metadata: { alignment } } });
  return {
    documentVersion: 1, projectId: "p",
    voices: [{ id: "spkA", name: "adam" }, { id: "spkB", name: "don" }],
    mediaLibrary: { mediaRefs: [ref("trkA", a), ref("trkB", b), ref("combined", [w("placeholder", 0, 1, "spkA")], ["sceneA", "sceneB"])] },
    compositions: [],
    sequenceScenes: [
      { id: "sceneA", name: "sceneA", type: "sequence", timeline: tl([tau("\n", undefined, 0, 10, "spA"), ...clips.flatMap(([s, e], i) => [
        ...(i > 0 && gap > 0 ? [tau("\n", undefined, 0, gap, `gap${i}`)] : []),
        tau(a.filter((x) => Math.min(x.endTime, e) - Math.max(x.startTime, s) >= (x.endTime - x.startTime) / 2).map((x) => x.word).join(" ") + "\n", "trkA", s, e - s, i === 0 ? "cA" : `cA${i}`),
      ])], "sceneA") },
      { id: "sceneB", name: "sceneB", type: "sequence", timeline: tl([tau("Echo foxtrot.\n", "trkB", 0, 30, "cB")], "sceneB") },
    ],
    transcripts: [
      { id: "tA", name: "trkA", type: "transcript", transcriptVoiceoverRefId: "trkA", timeline: tl([tau(a.map((x) => x.word).join(" ") + "\n", "trkA", 0, 30, "tAa")], "tA") },
      { id: "tB", name: "trkB", type: "transcript", transcriptVoiceoverRefId: "trkB", timeline: tl([tau("Echo foxtrot.\n", "trkB", 0, 30, "tBb")], "tB") },
      { id: "tC", name: "main", type: "transcript", transcriptVoiceoverRefId: "combined", timeline: tl([tau("placeholder\n", "combined", 0, 30, "tCc")], "tC") },
    ],
  } as unknown as DescriptDocument;
}

describe("putting a transcript back: a word cut off at its clip's end", () => {
  it("goes to its track with both times on the track's clock", () => {
    const doc = load();
    rebuildSequenceFromTracks(resolveProject(doc), resolveProject(doc).sequences[0]);
    const seq = resolveProject(doc).sequences[0];
    const lift = liftCleanToSTT(seq.formattedWords, "Hello, world!\nEcho foxtrot.\n");
    const world = distributeToTracks(lift, seq).find((u) => u.trackMediaRefId === "trkA")!.words.find((w) => w.bare === "world")!;
    expect(world.startTime).toBeCloseTo(4.2, 6);
    expect(world.endTime).toBeGreaterThan(world.startTime);
    expect(world.endTime).toBeLessThanOrEqual(5.3 + 1e-6); // never the sequence clock's 15.0
  });
});

describe("putting a transcript back: a word that starts before its clip does", () => {
  const seq = resolveProject(load()).sequences[0];
  const track = seq.tracks.find((t) => t.mediaRef.id === "trkA")!;
  const back = (startTime: number, endTime: number) => {
    const [word] = asSeqWords([{ bare: "hey", formatted: "Hey", startTime, endTime, trailing: " " }]);
    return seqWordToTrack(word, track.scene.timeline.superTau.taus, false, track.formattedWords)!;
  };

  it("starts as far before its end as it does in the sequence, on the track's clock", () => {
    // the clip plays source 0 at sequence 10 s; the stored word starts 0.1 s early, in the silence
    const hey = back(9.9, 10.3);
    expect(hey.endTime).toBeCloseTo(0.3, 6);
    expect(hey.startTime).toBeCloseTo(-0.1, 6); // never the sequence clock's 9.9
  });

  it("is written to its track once, when the clip starts partway into it", () => {
    // the clip starts 10 ms into "hello" (3.5): the roll-up places the word at the clip's start, so
    // it comes back at 3.51 and the track's own copy, at 3.5, was taken for a word the sequence dropped
    const { words } = putBack(load(3.51));
    expect(words).toEqual([["hello", 3.5, 4], ["world", 4.2, 5.3]]);
  });
});

describe("putting a transcript back: a sequence word no clip of its track plays", () => {
  it("is not written to the track at its sequence time", () => {
    const doc = load();
    rebuildSequenceFromTracks(resolveProject(doc), resolveProject(doc).sequences[0]);
    const stored = resolveProject(doc).sequences[0];
    // left over from before the silence was put in: the track plays nothing at 6 s
    const [stale] = asSeqWords([{ bare: "world", formatted: "world", startTime: 6, endTime: 6.4, trailing: " ", speaker: { speakerId: "spkA" } }]);
    const seq = { ...stored, formattedWords: [stale, ...stored.formattedWords] };
    const lift = liftCleanToSTT(seq.formattedWords, "world Hullo world\nEcho foxtrot.\n");
    const { words } = distributeToTracks(lift, seq).find((u) => u.trackMediaRefId === "trkA")!;
    expect(words.map((w) => [w.bare, +w.startTime.toFixed(6)])).toEqual([["Hullo", 3.5], ["world", 4.2]]);
  });
});

/** The sequence rolled up, cleaned, and written back: track A's words, and its clips' texts after. */
function putBack(doc: DescriptDocument) {
  rebuildSequenceFromTracks(resolveProject(doc), resolveProject(doc).sequences[0]);
  const p = resolveProject(doc);
  const lift = liftCleanToSTT(p.sequences[0].formattedWords, "Hello, world!\nEcho foxtrot.\n");
  const { words, track } = distributeToTracks(lift, p.sequences[0]).find((u) => u.trackMediaRefId === "trkA")!;
  const round = (t: number) => Math.round(t * 1e6) / 1e6;
  const after = applyEdits(p, [setTrackWordsEdit(track, words)]);
  const taus = after.doc.sequenceScenes!.find((s) => s.id === "sceneA")!.timeline.superTau.taus;
  return { words: words.map((w) => [w.bare, round(w.startTime), round(w.endTime)]), clips: taus.filter((t) => t.audioSegment?.mediaRefId).map((t) => t.text.string.trim()) };
}

describe("putting a transcript back: a word a cut between two clips goes through", () => {
  const whole = [["hello", 3.5, 4], ["world", 4.2, 5.3]];
  // "hello" is 3.5–4.0, "world" 4.2–5.3
  it.each([
    { cut: 3.9, holds: "the clip that ends in it", clips: ["Hello,", "world!"] },
    { cut: 4.75, holds: "the later clip, on an exact half", clips: ["Hello,", "world!"] },
    { cut: 3.6, holds: "the clip that starts in it", clips: ["", "Hello, world!"] },
  ])("cut at $cut, a silence between: written once, whole, to $holds", ({ cut, clips }) => {
    expect(putBack(load(0, [[0, cut], [cut, 6]]))).toEqual({ words: whole, clips });
  });

  it("a clip that ends in it, the next clip elsewhere in the recording: not stretched to that clip", () => {
    expect(putBack(load(0, [[0, 3.9], [4.1, 6]], 0))).toEqual({ words: whole, clips: ["Hello,", "world!"] });
  });
});

describe("putting a transcript back: a new word that would fall wholly in a silence", () => {
  /** Rolled up, cleaned with `md`, written back and rolled up again. */
  const clean = (doc: DescriptDocument, md: string) => {
    rebuildSequenceFromTracks(resolveProject(doc), resolveProject(doc).sequences[0]);
    const p = resolveProject(doc);
    const seq = p.sequences[0];
    const lift = keepUnplayableEdits(liftCleanToSTT(seq.formattedWords, md), seq);
    const updates = distributeToTracks(lift, seq);
    const after = applyEdits(p, [
      ...updates.map((u) => setTrackWordsEdit(u.track, u.words)),
      { type: "rebuildSequenceAlignment", sequenceMediaRefId: seq.mediaRef.id },
    ]);
    const alignment = after.tracks.find((t) => t.mediaRef.id === "trkA")!.alignment.map((x) => [x.word, +x.startTime.toFixed(6), +x.endTime.toFixed(6)]);
    return { skipped: lift.skipped.map((s) => ({ ...s, sources: s.sources.map((x) => x.bare) })), alignment, text: renderFormattedWords(after.sequences[0].formattedWords).trim().split(/\s+/).join(" "), after };
  };

  it("two words with a 3 s silence between them, cleaned to four: skipped and listed, the rest applied", () => {
    // source 0-5 and 8-12 play, three seconds of silence between (a redact)
    const said: Said = [["hello", 3.5, 4.0], ["tom", 4.6, 4.9], ["vera", 8.1, 8.5], ["world", 9, 9.5]];
    const { skipped, alignment, text, after } = clean(load(0, [[0, 5], [8, 12]], 3, said), "Hi, thom van der haege world!\nEcho foxtrot.\n");
    // "hello tom vera" is one run with nothing in common: the whole of it is one edit
    expect(skipped).toEqual([{ sources: ["hello", "tom", "vera"], after: ["Hi,", "thom", "van", "der", "haege"], reason: expect.stringContaining("would fall in a silence") }]);
    expect(alignment).toEqual(said);
    expect(text).toBe("hello tom vera world! Echo foxtrot.");
    expect(textProblems(after.doc)).toEqual([]);
  });

  it("the same beside an edit that can be placed: that one is made", () => {
    const said: Said = [["helo", 3, 3.4], ["there", 3.5, 4.0], ["tom", 4.6, 4.9], ["vera", 8.1, 8.5], ["world", 9, 9.5]];
    const { skipped, text, after } = clean(load(0, [[0, 5], [8, 12]], 3, said), "Hello there thom van der haege world!\nEcho foxtrot.\n");
    expect(skipped.map((s) => [s.sources, s.after])).toEqual([[["tom", "vera"], ["thom", "van", "der", "haege"]]]);
    expect(text).toBe("Hello there tom vera world! Echo foxtrot.");
    expect(textProblems(after.doc)).toEqual([]);
  });

  it("one short word split into four, spread over the silence after it: skipped, its own time kept", () => {
    const said: Said = [["hello", 3.5, 4.0], ["gonna", 4.8, 5.0], ["world", 9, 9.5]];
    const { skipped, alignment, text, after } = clean(load(0, [[0, 5], [8, 12]], 3, said), "Hello going to a b world!\nEcho foxtrot.\n");
    expect(skipped).toEqual([{ sources: ["gonna"], after: ["going", "to", "a", "b"], reason: expect.stringContaining("would fall in a silence") }]);
    expect(alignment).toEqual(said);
    expect(text).toBe("Hello gonna world! Echo foxtrot.");
    expect(textProblems(after.doc)).toEqual([]);
  });

  it("with no silence there the same edits are made", () => {
    const said: Said = [["hello", 3.5, 4.0], ["tom", 4.6, 4.9], ["vera", 5.1, 5.5], ["world", 9, 9.5]];
    const { skipped, text, after } = clean(load(0, [[0, 12]], 1, said), "Hello thom van der haege world!\nEcho foxtrot.\n");
    expect(skipped).toEqual([]);
    expect(text).toBe("Hello thom van der haege world! Echo foxtrot.");
    expect(textProblems(after.doc)).toEqual([]);
  });
});
