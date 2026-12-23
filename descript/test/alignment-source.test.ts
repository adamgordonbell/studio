import { describe, expect, it } from "vitest";
import { asSeq, asTrack, type SeqT } from "../lib/clock-types.js";
import { makeTau } from "../lib/doc-helpers.js";
import { alignmentSourceFor } from "../lib/store/alignment-source.js";
import { asRawWords } from "../lib/text-layer.js";
import type { AlignmentWord, TrackTau } from "../lib/types.js";

const clip = (id: string, ref: string, duration: number): TrackTau => Object.assign(makeTau({ text: "yeah\n", mediaRefId: ref, offset: asTrack(0), duration }), { id });
const silence = (duration: number): TrackTau => makeTau({ text: "\n", duration, gain: 0 });
const said = (word: string, at: number, speakerId?: string) => ({ word, startTime: at, endTime: at + 0.4, ...(speakerId ? { speaker: { speakerId } } : {}) });

describe("alignmentSourceFor: whose word a sequence word is", () => {
  const seqWords: AlignmentWord<SeqT>[] = [said("yeah", 5, "spkA"), said("yeah", 15, "spkB")].map((w) => ({ ...w, startTime: asSeq(w.startTime), endTime: asSeq(w.endTime) }));

  it("goes by when a track plays the word, not by when its recording has it", () => {
    // B plays 10 s late, and has the same word at the same time of its own recording as A
    const tracks = [
      { sceneId: "sceneA", taus: [clip("clipA", "refA", 30)], alignment: asRawWords([said("yeah", 5, "spkA")]) },
      { sceneId: "sceneB", taus: [silence(10), clip("clipB", "refB", 20)], alignment: asRawWords([said("yeah", 5, "spkB")]) },
    ];
    expect(alignmentSourceFor(tracks, { entries: undefined, words: [] }, seqWords, 30).map((e) => e.tauId)).toEqual(["clipA", "clipB"]);
  });
});
