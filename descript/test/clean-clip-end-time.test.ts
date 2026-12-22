/**
 * A word that crosses its clip's edge is handed back to its track in TRACK time, both ends.
 * The clip end has no source time of its own (clip ranges exclude their end), nor has a point
 * before the clip's start, and the word used to keep its sequence time there: on a track shifted
 * by a silence, a time off the track's clock.
 */
import { describe, expect, it } from "vitest";
import { resolveProject, makeTau } from "../lib/doc-helpers.js";
import { rebuildSequenceFromTracks } from "../lib/store/sequence-alignment.js";
import { liftCleanToSTT, distributeToTracks, seqWordToTrack } from "../lib/clean-into-descript.js";
import { asSeqWords } from "../lib/text-layer.js";
import type { DescriptDocument, AlignmentWord, Tau } from "../lib/types.js";

function load(clipStart = 0): DescriptDocument {
  const w = (word: string, s: number, e: number, spk: string): AlignmentWord => ({ word, startTime: s, endTime: e, speaker: { speakerId: spk } });
  const tau = (text: string, ref: string | undefined, offset: number, duration: number, id: string): Tau => {
    const t = Object.assign(makeTau({ text, mediaRefId: ref ?? "x", offset, duration }), { id }) as Tau;
    if (!ref) delete (t.audioSegment as { mediaRefId?: string }).mediaRefId;
    return t;
  };
  const tl = (taus: Tau[], id: string) => ({ id: `${id}-tl`, superTau: { id: `${id}-st`, taus } });
  // Track A: shifted 10 s by a spacer; its only clip plays source [0,5) and cuts INTO "world" (4.2–5.3).
  const a = [w("hello", 3.5, 4.0, "spkA"), w("world", 4.2, 5.3, "spkA")];
  const b = [w("echo", 20.0, 20.3, "spkB"), w("foxtrot", 20.4, 20.7, "spkB")];
  const ref = (id: string, alignment: AlignmentWord[], trackSceneIds?: string[]) => ({ id, audio: { duration: 30, ...(trackSceneIds ? { trackSceneIds } : {}) }, voiceover: { metadata: { alignment } } });
  return {
    documentVersion: 1, projectId: "p",
    voices: [{ id: "spkA", name: "adam" }, { id: "spkB", name: "don" }],
    mediaLibrary: { mediaRefs: [ref("trkA", a), ref("trkB", b), ref("combined", [w("placeholder", 0, 1, "spkA")], ["sceneA", "sceneB"])] },
    compositions: [],
    sequenceScenes: [
      { id: "sceneA", name: "sceneA", type: "sequence", timeline: tl([tau("\n", undefined, 0, 10, "spA"), tau("Hello world.\n", "trkA", clipStart, 5 - clipStart, "cA")], "sceneA") },
      { id: "sceneB", name: "sceneB", type: "sequence", timeline: tl([tau("Echo foxtrot.\n", "trkB", 0, 30, "cB")], "sceneB") },
    ],
    transcripts: [
      { id: "tA", name: "trkA", type: "transcript", transcriptVoiceoverRefId: "trkA", timeline: tl([tau("Hello world.\n", "trkA", 0, 30, "tAa")], "tA") },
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
    return seqWordToTrack(word, track.scene.timeline.superTau.taus, false, track.formattedWords);
  };

  it("starts as far before its end as it does in the sequence, on the track's clock", () => {
    // the clip plays source 0 at sequence 10 s; the stored word starts 0.1 s early, in the silence
    const hey = back(9.9, 10.3);
    expect(hey.endTime).toBeCloseTo(0.3, 6);
    expect(hey.startTime).toBeCloseTo(-0.1, 6); // never the sequence clock's 9.9
  });

  it.todo("a word that lies wholly in a silence has no track time: refuse it, or place it at the nearest clip? (it keeps its sequence time)");

  it.fails("is written to its track once, when the clip starts partway into it", () => {
    // the clip starts 10 ms into "hello" (3.5): the roll-up places the word at the clip's start, so
    // it comes back at 3.51 and the track's own copy, at 3.5, is taken for a word the sequence dropped
    const doc = load(3.51);
    rebuildSequenceFromTracks(resolveProject(doc), resolveProject(doc).sequences[0]);
    const s = resolveProject(doc).sequences[0];
    const lift = liftCleanToSTT(s.formattedWords, "Hello, world!\nEcho foxtrot.\n");
    const words = distributeToTracks(lift, s).find((u) => u.trackMediaRefId === "trkA")!.words;
    expect(words.map((w) => w.bare)).toEqual(["hello", "world"]);
  });
});
