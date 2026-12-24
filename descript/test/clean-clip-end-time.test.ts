/**
 * A corrected word at a clip's edge, on a track shifted by a silence: written once, whole, at its
 * recording's own times, for the clip that holds it (lib/word-slice.ts). New words stay inside the
 * words they replace, so none falls in a silence.
 */
import { asRef } from "../lib/clock-types.js";
import { describe, expect, it } from "vitest";
import { resolveProject, makeTau } from "../lib/doc-helpers.js";
import { rebuildSequenceFromTracks } from "../lib/store/sequence-alignment.js";
import { replaceTranscript } from "../lib/clean-into-descript.js";
import { textProblems } from "../lib/checked-clips.js";
import { renderFormattedWords } from "../lib/text/formatted-word.js";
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

/** The sequence rolled up, cleaned with `md`, written back and rolled up again: track A's words, its clips' texts and the sequence's. */
function putBack(doc: DescriptDocument, md = "Hallo, world!\nEcho foxtrot.\n") {
  rebuildSequenceFromTracks(resolveProject(doc), resolveProject(doc).sequences[0]);
  const p = resolveProject(doc);
  const { gate, misses, after } = replaceTranscript(p, p.sequences[0].mediaRef.id, md);
  expect([gate.errors, misses, textProblems(after.doc)]).toEqual([[], [], []]);
  const taus = after.doc.sequenceScenes!.find((s) => s.id === "sceneA")!.timeline.superTau.taus;
  return {
    words: after.tracks.find((t) => t.mediaRef.id === "trkA")!.alignment.map((w) => [w.word, w.startTime, w.endTime]),
    clips: taus.filter((t) => t.audioSegment?.mediaRefId).map((t) => t.text.string.trim()),
    text: renderFormattedWords(after.sequences[0].formattedWords).trim().split(/\s+/).join(" "),
  };
}

const WHOLE = [["Hallo", 3.5, 4], ["world", 4.2, 5.3]];

describe("putting a transcript back: a word cut by its clip's edge", () => {
  it("at the clip's end, and at its start: whole, at the recording's times", () => {
    expect(putBack(load()).words).toEqual(WHOLE);
    expect(putBack(load(3.51)).words).toEqual(WHOLE); // the clip starts 10 ms into "hello"
  });

  // "hello" is 3.5–4.0, "world" 4.2–5.3
  it.each([
    { cut: 3.9, holds: "the clip that ends in it", clips: ["Hallo,", "world!"] },
    { cut: 4.75, holds: "the later clip, on an exact half", clips: ["Hallo,", "world!"] },
    { cut: 3.6, holds: "the clip that starts in it", clips: ["", "Hallo, world!"] },
  ])("cut at $cut, a silence between: written once, to $holds", ({ cut, clips }) => {
    expect(putBack(load(0, [[0, cut], [cut, 6]]))).toMatchObject({ words: WHOLE, clips });
  });

  it("a clip that ends in it, the next clip elsewhere in the recording: not stretched to that clip", () => {
    expect(putBack(load(0, [[0, 3.9], [4.1, 6]], 0))).toMatchObject({ words: WHOLE, clips: ["Hallo,", "world!"] });
  });
});

describe("putting a transcript back: a stored word no clip of its track plays", () => {
  it("the file is refused, and the word named: the text is not a merge of the tracks", () => {
    const doc = load();
    rebuildSequenceFromTracks(resolveProject(doc), resolveProject(doc).sequences[0]);
    const p = resolveProject(doc);
    // left over from before the silence was put in: the track plays nothing at 6 s
    const [stale] = asSeqWords([{ bare: "world", formatted: "world", startTime: 6, endTime: 6.4, trailing: " ", speaker: { speakerId: "spkA" } }]);
    const seq = { ...p.sequences[0], formattedWords: [stale, ...p.sequences[0].formattedWords] };
    const r = replaceTranscript({ ...p, sequences: [seq] }, seq.mediaRef.id, "world Hullo world\nEcho foxtrot.\n");
    expect(r.gate.errors.join()).toMatch(/1 word\(s\) of the stored text .*"world" at 0:06\.0/);
    expect(r.edits).toEqual([]);
  });
});

describe("putting a transcript back: more words than were said, beside a silence", () => {
  it("two words with a 3 s silence between them, cleaned to four: each within a word that was said", () => {
    // source 0-5 and 8-12 play, three seconds of silence between (a redact)
    const said: Said = [["helo", 3, 3.4], ["there", 3.5, 4.0], ["tom", 4.6, 4.9], ["vera", 8.1, 8.5], ["world", 9, 9.5]];
    const { words, text } = putBack(load(0, [[0, 5], [8, 12]], 3, said), "Hello there thom van der haege world!\nEcho foxtrot.\n");
    expect(text).toBe("Hello there thom van der haege world! Echo foxtrot.");
    expect(words.filter(([w]) => w === "thom" || w === "van").every(([, s, e]) => Number(s) >= 4.6 && Number(e) <= 4.9)).toBe(true);
    expect(words.filter(([w]) => w === "der" || w === "haege").every(([, s, e]) => Number(s) >= 8.1 && Number(e) <= 8.5)).toBe(true);
  });

  it("one short word split into four: all in its own time", () => {
    const said: Said = [["hello", 3.5, 4.0], ["gonna", 4.8, 5.0], ["world", 9, 9.5]];
    const { words, text } = putBack(load(0, [[0, 5], [8, 12]], 3, said), "Hello going to a b world!\nEcho foxtrot.\n");
    expect(text).toBe("Hello going to a b world! Echo foxtrot.");
    expect([words[1][1], words[4][2]]).toEqual([4.8, 5]);
  });
});
