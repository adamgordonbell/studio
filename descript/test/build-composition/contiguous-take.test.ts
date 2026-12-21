/**
 * Contiguous take for ellipsis pieces. Fixture: episode 122 ("122 rebuild 2", draft7, 7:14 in the
 * composition) — the draft line "…You can pick which position you want. ... But ... this is all
 * the possible states…". Matched piece by piece, "... But" took the first "But" after the
 * previous piece (1056.43, a different sentence: "But like the playing…") while the tape has
 * "Yeah. But this is all the possible states" in one run at 1081.37.
 */

import { describe, it, expect } from "vitest";
import { contiguousTakeBefore, preferContiguousPieces } from "../../lib/build/contiguous-take";
import { makeGapOccupancy } from "../../lib/build/match-quote";
import { asAudioTime, asConfidence, type AlignmentWord, type MatchResult } from "../../lib/types";
import type { ScriptSegment } from "../../lib/script";

const ADAM = "adam", DON = "don";
const w = (word: string, startTime: number, endTime: number, speakerId = ADAM): AlignmentWord =>
  ({ word, startTime: asAudioTime(startTime), endTime: asAudioTime(endTime), speaker: { speakerId } }) as AlignmentWord;
const m = (s: number, e: number): MatchResult => ({ startTime: asAudioTime(s), endTime: asAudioTime(e), confidence: asConfidence(1) });

// The sequence's words, 1056–1082 s (Adam, with Don's two interjections).
const combined: AlignmentWord[] = [
  w("But", 1056.429, 1056.509), w("like", 1056.57, 1056.75), w("the", 1056.789, 1056.869), w("playing", 1057.189, 1057.429),
  w("because", 1057.737, 1057.937, DON), w("it's", 1057.957, 1058.137, DON), w("being", 1058.178, 1058.397, DON),
  w("played", 1058.417, 1058.637, DON), w("as", 1058.677, 1058.797, DON), w("if", 1058.818, 1058.937, DON),
  w("it's", 1058.977, 1059.117, DON), w("a", 1059.117, 1059.197, DON), w("mirror", 1059.217, 1059.437, DON),
  w("Yeah", 1060.41, 1060.529), w("so", 1060.669, 1060.73),
  w("This", 1075.729, 1075.85), w("is", 1075.89, 1075.97), w("getting", 1076.01, 1076.19), w("hard", 1076.209, 1076.35),
  w("to", 1076.369, 1076.45), w("read", 1076.489, 1076.67), w("But", 1076.989, 1077.13), w("you", 1077.689, 1078.249),
  w("can", 1078.289, 1078.43), w("pick", 1078.489, 1078.889),
  w("It's", 1079.641, 1079.661, DON), w("pretty", 1079.661, 1079.781, DON), w("expensive", 1079.842, 1080.321, DON),
  w("Yeah", 1080.55, 1080.789), w("But", 1081.369, 1081.469), w("this", 1081.51, 1081.63), w("is", 1081.65, 1081.835),
  w("all", 1081.86, 1082.0),
];
const adam = combined.filter((x) => x.speaker?.speakerId === ADAM);
const gapOccupied = makeGapOccupancy(combined);

const seg = (text: string, more: Partial<ScriptSegment> = {}): ScriptSegment => ({ type: "speech", speaker: "adam", text, ...more });

describe("contiguousTakeBefore", () => {
  it("finds the 'But' said right before 'this', not an earlier one", () => {
    const r = contiguousTakeBefore("But", adam, 1081.51, gapOccupied);
    expect(r?.startTime).toBeCloseTo(1081.369, 3);
    expect(r?.endTime).toBeCloseTo(1081.469, 3);
  });

  it("matches several words, case and punctuation aside", () => {
    expect(contiguousTakeBefore("yeah, but", adam, 1081.51, gapOccupied)?.startTime).toBeCloseTo(1080.55, 3);
  });

  it("null when the words before the next piece are different", () => {
    expect(contiguousTakeBefore("So", adam, 1081.51, gapOccupied)).toBeNull();
  });

  it("null across a pause longer than one run", () => {
    // "pick" (ends 1078.889) → Adam's next word "Yeah" (1080.55): 1.7 s, with Don in between
    expect(contiguousTakeBefore("can pick", adam, 1080.55, gapOccupied)).toBeNull();
  });

  it("null across the other speaker's words, even in a short gap", () => {
    // Adam "playing" (1057.43) → "Yeah" (1060.41) on Adam's own list, Don talking between
    const tight = [w("playing", 1057.189, 1057.429), w("Yeah", 1057.9, 1058.0)];
    const occ = makeGapOccupancy([...tight, w("because", 1057.5, 1057.8, DON)]);
    expect(contiguousTakeBefore("playing", tight, 1057.9, occ)).toBeNull();
  });

  it("null when nextStart is not a word onset", () => {
    expect(contiguousTakeBefore("But", adam, 1081.55, gapOccupied)).toBeNull();
  });
});

describe("preferContiguousPieces", () => {
  // the draft line, split on its ellipses
  const p1 = seg("right? So if we, if we play tic-tac-toe, you can pick which position you want.", { continuesAsParagraph: true });
  const p2 = seg("... But", { continuesAsParagraph: true });
  const p3 = seg("... this is all");
  const run = (matches: Map<ScriptSegment, MatchResult>, segs = [p1, p2, p3]) =>
    preferContiguousPieces(segs, { matchOf: (s) => matches.get(s), corpusOf: () => adam, gapOccupied });

  it("moves the short piece to the take said in one run with the next piece (draft7 7:14)", () => {
    const matches = new Map([[p1, m(1024.585, 1035.785)], [p2, m(1056.429, 1056.509)], [p3, m(1081.51, 1082.0)]]);
    const moves = run(matches);
    expect(moves).toHaveLength(1);
    expect(moves[0].seg).toBe(p2);
    expect(moves[0].to.startTime).toBeCloseTo(1081.369, 3);
    expect(moves[0].to.endTime).toBeCloseTo(1081.469, 3);
  });

  it("leaves a piece already contiguous with the next one alone", () => {
    const matches = new Map([[p1, m(1024.585, 1035.785)], [p2, m(1081.369, 1081.469)], [p3, m(1081.51, 1082.0)]]);
    expect(run(matches)).toHaveLength(0);
  });

  it("keeps a {@t}-anchored piece's take", () => {
    const pinned = seg("... But", { continuesAsParagraph: true, anchor: 1056.4 });
    const matches = new Map([[p1, m(1024.585, 1035.785)], [pinned, m(1056.429, 1056.509)], [p3, m(1081.51, 1082.0)]]);
    expect(run(matches, [p1, pinned, p3])).toHaveLength(0);
  });

  it("never moves a piece before the previous segment's match (draft order)", () => {
    const matches = new Map([[p1, m(1081.6, 1090)], [p2, m(1056.429, 1056.509)], [p3, m(1081.51, 1082.0)]]);
    expect(run(matches)).toHaveLength(0);
  });

  it("only within one line: a piece that doesn't continue into the next segment is not moved", () => {
    const own = seg("But");
    const matches = new Map([[p1, m(1024.585, 1035.785)], [own, m(1056.429, 1056.509)], [p3, m(1081.51, 1082.0)]]);
    expect(run(matches, [p1, own, p3])).toHaveLength(0);
  });

  it("a chain follows its last piece, right to left", () => {
    const a = seg("Yeah", { continuesAsParagraph: true });
    const b = seg("... But", { continuesAsParagraph: true });
    const matches = new Map([[a, m(1060.41, 1060.529)], [b, m(1076.989, 1077.13)], [p3, m(1081.51, 1082.0)]]);
    const moves = run(matches, [a, b, p3]);
    expect(moves.map((x) => [x.seg, x.to.startTime])).toEqual([
      [b, asAudioTime(1081.369)],
      [a, asAudioTime(1080.55)],
    ]);
  });
});
