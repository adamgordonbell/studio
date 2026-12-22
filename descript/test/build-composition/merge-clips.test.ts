/** Two clips in a row: cut, one clip, or two clips with no cut between; and what the joined one holds. */
import { describe, expect, it } from "vitest";
import { joinClips, writeClips, type AudioClip, type BuildClip, type TextClip } from "../../lib/build/build-clip.js";
import type { RecordingSound } from "../../lib/build/edge-inputs.js";
import { mergeClips } from "../../lib/build/merge-clips.js";
import { audioClip } from "./clip-fixture.js";

/** 100 s of `rms`, sound from `from` to `to`. */
const level = (from = 0, to = 0) => ({ hz: 100, threshold: 0.01, rms: new Float64Array(10_000).map((_, i) => (i >= from * 100 && i < to * 100 ? 0.05 : 0.0005)) });
const tape = (mix = level()): ReadonlyMap<string, RecordingSound> => new Map([["tape", { mix, voices: new Map() }]]);
const QUIET = tape();
const spans = (clips: BuildClip[]) => clips.map((c) => (c.kind === "audio" ? [c.offset, c.offset + c.duration, c.end] : "text"));
const text: TextClip = { kind: "text", text: "never said", lines: [], headings: [] };

describe("joinClips", () => {
  it("plays from the first's start to the second's end, for the lines of both, and ends as the second does", () => {
    const a = audioClip(1, 2, { headings: ["Part 1"], prependText: "... ", continuesAsParagraph: true });
    const b = { ...audioClip(2.1, 3, { end: "plays-on" }), headings: [] as const, prependText: undefined };
    const shared = { ...b, lines: [...a.lines, ...b.lines] }; // a line already in the first counts once
    expect(joinClips(a, shared)).toEqual({
      ...a,
      duration: 2,
      lines: [...a.lines, ...b.lines],
      last: b.last,
      end: "plays-on",
      continuesAsParagraph: undefined,
    });
  });

  it("does not take a clip a heading opens at", () => {
    const headed: AudioClip = audioClip(2, 3, { headings: ["Part 2"] });
    // @ts-expect-error a heading would be lost with the clip's start
    joinClips(audioClip(1, 2), headed);
  });
});

describe("mergeClips", () => {
  const cases: [name: string, clips: BuildClip[], recordings: typeof QUIET, want: unknown[]][] = [
    ["words said straight on are one clip", [audioClip(1, 2), audioClip(2.3, 3)], QUIET, [[1, 3, "cut"]]],
    ["a short pause plays", [audioClip(1, 2), audioClip(3.4, 4)], QUIET, [[1, 4, "cut"]]],
    ["a pause with a sound in it is cut", [audioClip(1, 2), audioClip(3.4, 4)], tape(level(2.5, 2.6)), [[1, 2, "cut"], [3.4, 4, "cut"]]],
    ["a long pause is cut, though the clips touch", [audioClip(1, 2, { duration: 50 }), audioClip(51, 52)], QUIET, [[1, 51, "cut"], [51, 52, "cut"]]],
    ["going back is a cut", [audioClip(5, 6), audioClip(1, 2)], QUIET, [[5, 6, "cut"], [1, 2, "cut"]]],
    ["another recording is a cut", [audioClip(1, 2), audioClip(2, 3, { mediaRefId: "other" })], QUIET, [[1, 2, "cut"], [2, 3, "cut"]]],
    ["no level, no join", [audioClip(1, 2), audioClip(2, 3)], new Map(), [[1, 2, "cut"], [2, 3, "cut"]]],
    ["a text clip stands between", [audioClip(1, 2), text, audioClip(2, 3)], QUIET, [[1, 2, "cut"], "text", [2, 3, "cut"]]],
    ["three in a row are one", [audioClip(1, 2), audioClip(2, 3), audioClip(3, 4)], QUIET, [[1, 4, "cut"]]],
    ["a heading keeps its clip, with no cut before it", [audioClip(1, 2), audioClip(2.3, 3, { headings: ["B"] })], QUIET, [[1, 2.3, "plays-on"], [2.3, 3, "cut"]]],
    ["so does an ellipsis piece", [audioClip(1, 2), audioClip(2.3, 3, { prependText: "... " })], QUIET, [[1, 2.3, "plays-on"], [2.3, 3, "cut"]]],
  ];
  it.each(cases)("%s", (_, clips, recordings, want) => {
    const got = spans(mergeClips(clips, recordings).clips);
    expect(got.map((s) => (Array.isArray(s) ? s.map((v) => (typeof v === "number" ? Math.round(v * 1e6) / 1e6 : v)) : s))).toEqual(want);
  });

  it("says which stretch of tape now plays between two clips", () => {
    expect(mergeClips([audioClip(1, 2), audioClip(2.25, 3)], QUIET).bridged).toEqual([{ mediaRefId: "tape", t0: 2, t1: 2.25, kind: "bridge" }]);
  });

  it("a heading is written at the clip it opens, whatever joined before it", () => {
    const { clips } = mergeClips([audioClip(1, 2, { headings: ["A"] }), audioClip(2, 3), audioClip(3, 4, { headings: ["B", "C"] })], QUIET);
    const { markers, cardBoundaries, specs } = writeClips({ clips, trailing: ["D"] });
    expect(markers).toEqual([{ text: "A", tauIndex: 0 }, { text: "B", tauIndex: 1 }, { text: "C", tauIndex: 1 }, { text: "D", tauIndex: 2 }]);
    expect(cardBoundaries.map((c) => c.tauIndex)).toEqual([0, 1, 1, 2]);
    expect(specs).toHaveLength(2);
  });
});
