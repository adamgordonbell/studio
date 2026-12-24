/** Each stage of an edge alone, on a few seconds of made-up sound. The record per edge has every stage
 *  of its list as a key: a stage with no case here does not compile. */
import { describe, expect, it } from "vitest";
import type { EndWord, StartWord } from "../../lib/build/build-clip.js";
import type { LabelAnchor, RecordingSound, TrackE, VoiceSound } from "../../lib/build/edge-inputs.js";
import { edgeOf, type EdgeState, type Stage } from "../../lib/build/edge-sound.js";
import { END_STAGES } from "../../lib/build/end-edge.js";
import { placeEdges } from "../../lib/build/place-edges.js";
import { START_STAGES } from "../../lib/build/start-edge.js";
import { audioClip } from "./clip-fixture.js";

/** 6 s at −66 dB but for the spans given, at −26 dB. */
const level = (...loud: [from: number, to: number][]): TrackE => ({
  hz: 100,
  threshold: 0.01,
  rms: new Float64Array(600).map((_, i) => (loud.some(([a, b]) => i >= Math.round(a * 100) && i < Math.round(b * 100)) ? 0.05 : 0.0005)),
});
const refine = { reach: 0.35, loudDb: -40, gainDb: 10, reachScale: 0 };
const onTile = (at: number, tile: LabelAnchor): EdgeState => ({ at, by: { kind: "tile", tile } });
const at = (t: number): EdgeState => ({ at: t, by: { kind: "transcript" } });

interface Case<Word> {
  is: string;
  from: EdgeState;
  sam?: VoiceSound;
  pat?: VoiceSound;
  mix?: TrackE;
  word?: Partial<Word>;
  /** Where the edge is after: a time, or the two it is between. */
  to: number | [number, number];
}

function check<Word extends { speaker?: string }>(stage: Stage<Word>, word: Word, c: Case<Word>): void {
  const sound: RecordingSound = { mix: c.mix, voices: new Map(Object.entries({ sam: c.sam, pat: c.pat }).flatMap(([id, v]) => (v ? [[id, v]] : []))) };
  const got = stage.place(c.from, edgeOf({ ...word, ...c.word }, sound, refine)).at;
  const [lo, hi] = typeof c.to === "number" ? [c.to - 1e-6, c.to + 1e-6] : c.to;
  expect(got).toBeGreaterThanOrEqual(lo);
  expect(got).toBeLessThanOrEqual(hi);
}

describe("the stages of an end", () => {
  /** Sam's "go", 1.3–1.5. */
  const GO: EndWord = { speaker: "sam", onset: 1.3, end: 1.5, nextOnset: null };
  const TILE: LabelAnchor = { s: 1.3, e: 1.5, tail: 3 };
  const cases: Record<(typeof END_STAGES)[number]["name"], Case<EndWord>[]> = {
    word: [
      { is: "the tile's end", from: at(1.6), sam: { words: [{ s: 1.28, e: 1.52 }] }, to: 1.52 },
      { is: "with no tile near, the sound's end on the word's own track", from: at(1.9), sam: { level: level([1.3, 1.55]), words: [{ s: 4, e: 4.2 }] }, to: [1.5, 1.7] },
      { is: "with no track, the pause on the mix", from: at(1.9), mix: level([1.3, 1.55]), to: 1.85 },
      { is: "with nothing, where the transcript has it", from: at(1.9), to: 1.9 },
    ],
    pause: [
      { is: "to the end of the silence after the word", from: onTile(1.5, TILE), to: 3 },
      { is: "2 s at most", from: onTile(1.5, { ...TILE, tail: 40 }), to: 3.5 },
      { is: "to the other speaker's next word", from: onTile(1.5, TILE), pat: { words: [{ s: 2.2, e: 2.4 }] }, to: 2.2 },
      { is: "past a word of theirs already open", from: onTile(1.5, TILE), pat: { words: [{ s: 1.4, e: 1.8 }] }, to: 3 },
      { is: "to a next word that has no tile", from: onTile(1.5, TILE), word: { nextOnset: 2.5 }, to: 2.5 },
      { is: "not without a tile", from: at(1.6), sam: { words: [TILE] }, to: 1.6 },
    ],
    trail: [
      { is: "to the next word, all quiet", from: onTile(1.6, TILE), sam: { level: level(), words: [TILE, { s: 2.8, e: 3 }] }, to: 2.8 },
      { is: "stops at a sound no tile has", from: onTile(1.6, TILE), sam: { level: level(), words: [{ s: 2.8, e: 3 }] }, pat: { level: level([2.2, 2.4]) }, to: [2, 2.2] },
      { is: "2 s after the word at most", from: onTile(1.6, TILE), sam: { level: level(), words: [{ s: 5, e: 5.2 }] }, to: 3.5 },
      { is: "not from the transcript's time", from: at(1.6), sam: { level: level(), words: [{ s: 2.8, e: 3 }] }, to: 1.6 },
    ],
    guard: [
      { is: "back to the next word's start", from: at(3), word: { nextOnset: 2.5 }, to: 2.5 },
      { is: "not into the kept word", from: at(3), word: { nextOnset: 1.4 }, to: 3 },
      { is: "to a next word at the very end of this one, whichever way the two times were rounded", from: at(3), word: { nextOnset: 1.5 - 2e-15 }, to: 1.5 },
    ],
    retreat: [
      { is: "back to the quiet between the words", from: at(1.7), word: { nextOnset: 1.7 }, sam: { level: level([1.3, 1.52], [1.65, 2]) }, to: [1.52, 1.66] },
      { is: "stays when there is none", from: at(1.7), sam: { level: level([1.3, 2]) }, to: 1.7 },
      { is: "not into the word's tile", from: onTile(1.7, { s: 1.3, e: 1.65 }), sam: { level: level([1.3, 1.52], [1.65, 2]) }, to: 1.7 },
    ],
    slide: [
      { is: "on to the next breath", from: at(1.5), sam: { level: level([1.3, 1.6]) }, to: [1.6, 1.7] },
      { is: "stays when already quiet", from: at(1.8), sam: { level: level([1.3, 1.6]) }, to: 1.8 },
      { is: "stays when the breath is out of reach", from: at(1.5), sam: { level: level([1.3, 1.9]) }, to: 1.5 },
      { is: "never past the next word", from: at(1.5), word: { nextOnset: 1.55 }, sam: { level: level([1.3, 1.6]) }, to: 1.5 },
      { is: "nor over the start of the other speaker's", from: at(1.5), sam: { level: level([1.3, 1.6]) }, pat: { words: [{ s: 1.58, e: 1.8 }] }, to: 1.5 },
    ],
    refill: [
      { is: "through the pause at the breath", from: { ...at(1.7), slid: { from: 1.5, to: 1.7 } }, sam: { level: level([1.3, 1.6]), words: [{ s: 2.5, e: 2.7 }] }, to: 2.5 },
      { is: "only after a slide", from: at(1.7), sam: { level: level([1.3, 1.6]), words: [{ s: 2.5, e: 2.7 }] }, to: 1.7 },
    ],
    "next-sound": [
      { is: "back before the other track's sound", from: at(2.4), sam: { level: level([1.3, 1.55]) }, pat: { level: level([2.1, 2.5]) }, to: [1.65, 2.1] },
      { is: "stays when the kept speaker sounds again first", from: at(2.4), sam: { level: level([1.3, 1.55], [1.8, 1.9]) }, pat: { level: level([2.1, 2.5]) }, to: 2.4 },
      { is: "leaves an edge the slide placed", from: { ...at(2.4), slid: { from: 1.5, to: 2.4 } }, sam: { level: level([1.3, 1.55]) }, pat: { level: level([2.1, 2.5]) }, to: 2.4 },
    ],
    "says-word": [
      { is: "on to the middle of the word", from: at(1.35), to: 1.401 },
      { is: "stays when it is past that", from: at(1.45), to: 1.45 },
    ],
  };
  for (const stage of END_STAGES) describe(stage.name, () => it.each(cases[stage.name])("$is", (c) => check(stage, GO, c)));
});

describe("the stages of a start", () => {
  /** Sam's "and", 2–2.2. */
  const AND: StartWord = { speaker: "sam", onset: 2, end: 2.2, prevEnd: null };
  const cases: Record<(typeof START_STAGES)[number]["name"], Case<StartWord>[]> = {
    word: [
      { is: "the tile's start", from: at(1.9), sam: { words: [{ s: 1.97, e: 2.2 }] }, to: 1.97 },
      { is: "with no tile, the quiet before it on its own track", from: at(1.5), sam: { level: level([1.95, 2.2]) }, to: [1.85, 2] },
      { is: "with no track, on the mix", from: at(1.5), mix: level([1.95, 2.2]), to: 1.94 },
      { is: "with nothing, where the transcript has it", from: at(1.9), to: 1.9 },
    ],
    guard: [
      { is: "in to the end of the word before", from: at(1.7), word: { prevEnd: 1.8 }, to: 1.8 },
      { is: "not into the kept word", from: at(1.7), word: { prevEnd: 2.1 }, to: 1.7 },
    ],
    retreat: [
      { is: "in to the quiet between the words", from: at(1.8), sam: { level: level([1.5, 1.85], [2, 2.2]) }, to: [1.84, 1.9] },
      { is: "stays when there is none", from: at(1.8), sam: { level: level([1.5, 2.2]) }, to: 1.8 },
    ],
    slide: [
      { is: "back to the last breath", from: at(2), sam: { level: level([1.8, 2.2]) }, to: [1.7, 1.8] },
      { is: "never past the word before", from: at(2), word: { prevEnd: 1.9 }, sam: { level: level([1.8, 2.2]) }, to: 2 },
      { is: "nor over the start of the other speaker's", from: at(2), sam: { level: level([1.8, 2.2]) }, pat: { words: [{ s: 1.9, e: 2.1 }] }, to: 2 },
    ],
    "at-word": [
      { is: "in to the quiet right before the word", from: at(1.5), sam: { level: level([2, 2.2]) }, to: [1.8, 1.96] },
      { is: "stays when what is before is as loud as the word", from: at(1.5), sam: { level: level([1.6, 1.7], [2, 2.2]) }, to: 1.5 },
      { is: "with tiles, stays when none of them is noise", from: at(1.5), sam: { level: level([2, 2.2]), words: [{ s: 2, e: 2.2 }] }, to: 1.5 },
    ],
    "says-word": [
      { is: "back to the middle of the word", from: at(2.15), to: 2.099 },
      { is: "stays when it is before that", from: at(2.05), to: 2.05 },
    ],
  };
  for (const stage of START_STAGES) describe(stage.name, () => it.each(cases[stage.name])("$is", (c) => check(stage, AND, c)));
});

it("two clips with no cut between them keep that edge; the ones around it are placed", () => {
  const a = audioClip(1, 2, { end: "plays-on" });
  const b = audioClip(2, 3);
  const words = [{ s: 0.95, e: 1.1 }, { s: 1.8, e: 1.9 }, { s: 2.1, e: 2.2 }, { s: 2.9, e: 3.05 }];
  const { clips, moved } = placeEdges([a, b], { recordings: new Map([["tape", { voices: new Map([["sam", { words }]]) }]]) });
  expect(clips).toMatchObject([{ offset: 0.95, end: "plays-on" }, { offset: 2 }]);
  expect(moved.map((m) => [m.kind, m.t0, m.t1])).toEqual([["start-expand", 0.95, 1], ["trail-carry", 3, 3.05]]);
});
