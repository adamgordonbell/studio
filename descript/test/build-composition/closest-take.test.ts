/**
 * Closest takes for ellipsis pieces. Fixture: episode 122 ("122 rebuild 2", draft7, 7:14 in the
 * composition) — the draft line "…You can pick which position you want. ... But ... this is all
 * the possible states…". Matched piece by piece, "... But" took the first "But" after the
 * previous piece (1056.43, a different sentence: "But like the playing…") while the tape has
 * "Yeah. But this is all the possible states" in one run at 1081.37.
 */

import type { RefT } from "../../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { chooseClosestTakes, exactOccurrences, FAR_FROM_ANCHOR_SECONDS } from "../../lib/build/closest-take";
import { makeGapOccupancy } from "../../lib/build/match-quote";
import { asAudioTime, asConfidence, type AlignmentWord, type MatchResult } from "../../lib/types";
import type { ScriptSegment } from "../../lib/script";

const ADAM = "adam", DON = "don";
const w = (word: string, startTime: number, endTime: number, speakerId = ADAM): AlignmentWord<RefT> =>
  ({ word, startTime: asAudioTime(startTime), endTime: asAudioTime(endTime), speaker: { speakerId } }) as AlignmentWord<RefT>;
const m = (s: number, e: number, confidence = 1): MatchResult => ({ startTime: asAudioTime(s), endTime: asAudioTime(e), confidence: asConfidence(confidence) });

// The sequence's words, 1056–1082 s (Adam, with Don's two interjections).
const combined: AlignmentWord<RefT>[] = [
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
const donOccupied = makeGapOccupancy(combined.filter((x) => x.speaker?.speakerId === DON));

const seg = (text: string, more: Partial<ScriptSegment> = {}): ScriptSegment => ({ type: "speech", speaker: "adam", text, ...more });
const piece = (text: string, more: Partial<ScriptSegment> = {}) => seg(text, { continuesAsParagraph: true, ...more });

function choose(
  segs: ScriptSegment[],
  matches: Map<ScriptSegment, MatchResult>,
  corpus: AlignmentWord<RefT>[] = adam,
  occ = donOccupied,
  any = gapOccupied,
) {
  return chooseClosestTakes(segs, {
    matchOf: (s) => matches.get(s),
    corpusOf: () => corpus,
    gapOccupied: () => any,
    otherSpeakerOccupied: () => occ,
  });
}

describe("exactOccurrences", () => {
  it("every whole-word occurrence in the window, case and punctuation aside", () => {
    expect(exactOccurrences("but,", adam, 1000, 1100).map((r) => r.startTime)).toEqual([1056.429, 1076.989, 1081.369]);
    expect(exactOccurrences("But", adam, 1060, 1081.4)).toHaveLength(1); // ends by hi
    expect(exactOccurrences("yeah, but", adam, 1000, 1100).map((r) => r.startTime)).toEqual([1080.55]);
    expect(exactOccurrences("is", adam, 1000, 1100).map((r) => r.startTime)).toEqual([1075.89, 1081.65]); // not "this"
  });

  it("not an occurrence across the other speaker's words (the cascade's in-run rule)", () => {
    // Adam's own list reads "playing Yeah", 3.5 s apart with Don talking between
    const own = [w("playing", 1057.189, 1057.429), w("Yeah", 1060.9, 1061.0)];
    expect(exactOccurrences("playing yeah", own, 1000, 1100, gapOccupied)).toHaveLength(0);
    expect(exactOccurrences("playing yeah", own, 1000, 1100, makeGapOccupancy(own))).toHaveLength(1); // empty gap: one run
  });
});

describe("chooseClosestTakes — draft7 7:14", () => {
  const p1 = piece("right? So if we, if we play tic-tac-toe, you can pick which position you want.");
  const p2 = piece("... But");
  const p3 = seg("... this is all");

  it("moves the short piece to the take said in one run with the next piece", () => {
    const matches = new Map([[p1, m(1024.585, 1035.785)], [p2, m(1056.429, 1056.509)], [p3, m(1081.51, 1082.0)]]);
    const { moves, warnings } = choose([p1, p2, p3], matches);
    expect(moves).toHaveLength(1);
    expect(moves[0].seg).toBe(p2);
    expect(moves[0].to.startTime).toBeCloseTo(1081.369, 3);
    expect(moves[0].to.endTime).toBeCloseTo(1081.469, 3);
    expect(warnings).toEqual([]);
  });

  it("leaves a piece already said in one run with the next alone", () => {
    const matches = new Map([[p1, m(1024.585, 1035.785)], [p2, m(1081.369, 1081.469)], [p3, m(1081.51, 1082.0)]]);
    expect(choose([p1, p2, p3], matches).moves).toHaveLength(0);
  });

  it("several words, case and punctuation aside", () => {
    const yb = piece("yeah, but");
    const matches = new Map([[p1, m(1024.585, 1035.785)], [yb, m(1080.55, 1081.469)], [p3, m(1081.51, 1082.0)]]);
    expect(choose([p1, yb, p3], matches).moves).toHaveLength(0);
  });

  it("keeps a {@t}-pinned piece's take", () => {
    const pinned = piece("... But", { anchor: 1056.4 });
    const matches = new Map([[p1, m(1024.585, 1035.785)], [pinned, m(1056.429, 1056.509)], [p3, m(1081.51, 1082.0)]]);
    expect(choose([p1, pinned, p3], matches).moves).toHaveLength(0);
  });

  it("fixed pieces out of draft order: no path, per-piece matches kept and reported", () => {
    const matches = new Map([[p1, m(1081.6, 1090)], [p2, m(1056.429, 1056.509)], [p3, m(1081.51, 1082.0)]]);
    const { moves, warnings } = choose([p1, p2, p3], matches);
    expect(moves).toHaveLength(0);
    expect(warnings.map((x) => x.kind)).toEqual(["no-path"]);
  });

  it("only within one line: a piece that doesn't continue into the next segment keeps its own line", () => {
    const own = seg("But");
    const matches = new Map([[p1, m(1024.585, 1035.785)], [own, m(1056.429, 1056.509)], [p3, m(1081.51, 1082.0)]]);
    expect(choose([p1, own, p3], matches).moves).toHaveLength(0);
  });

  it("a chain of short pieces follows the anchor", () => {
    const a = piece("Yeah");
    const b = piece("... But");
    const matches = new Map([[a, m(1060.41, 1060.529)], [b, m(1076.989, 1077.13)], [p3, m(1081.51, 1082.0)]]);
    const { moves } = choose([a, b, p3], matches);
    expect(moves.map((x) => [x.seg, x.to.startTime])).toEqual([
      [a, asAudioTime(1080.55)],
      [b, asAudioTime(1081.369)],
    ]);
  });

  it("a fuzzy or LLM match is a fixed point, even when its words occur verbatim nearby", () => {
    const fuzzy = piece("... But");
    const llm = piece("... But");
    const m1 = new Map([[p1, m(1024.585, 1035.785)], [fuzzy, m(1056.429, 1056.509, 0.96)], [p3, m(1081.51, 1082.0)]]);
    expect(choose([p1, fuzzy, p3], m1).moves).toHaveLength(0);
    const m2 = new Map([[p1, m(1024.585, 1035.785)], [llm, { ...m(1056.429, 1056.509), llmSegments: [m(1056.429, 1056.509)] }], [p3, m(1081.51, 1082.0)]]);
    expect(choose([p1, llm, p3], m2).moves).toHaveLength(0);
  });
});

// A synthetic tape for the owner's shape: short ... long ... short ... short.
//   5  "the"   10 "But" (stray)   20 "But something long here now And so the"   40 "And"  41 "the"
const tape: AlignmentWord<RefT>[] = [
  w("the", 5.0, 5.1), w("But", 10.0, 10.2),
  w("But", 20.0, 20.2), w("something", 20.3, 20.7), w("long", 20.8, 21.0), w("here", 21.05, 21.2), w("now", 21.25, 21.5),
  w("And", 21.7, 21.85), w("so", 22.0, 22.1), w("the", 22.3, 22.4),
  w("And", 40.0, 40.2), w("the", 41.0, 41.1),
];

describe("chooseClosestTakes — shape and guards", () => {
  it("short ... long ... short ... short: every short piece hugs the long one", () => {
    const a = piece("But"), b = piece("... something long here now"), c = piece("... And"), d = seg("... the");
    // what first-occurrence-after-the-previous-piece would give
    const matches = new Map([[a, m(10.0, 10.2)], [b, m(20.3, 21.5)], [c, m(21.7, 21.85)], [d, m(41.0, 41.1)]]);
    const { moves, warnings } = choose([a, b, c, d], matches, tape, undefined, undefined);
    expect(moves.map((x) => [x.seg, x.to.startTime])).toEqual([
      [a, asAudioTime(20.0)],
      [d, asAudioTime(22.3)],
    ]);
    expect(warnings).toEqual([]);
  });

  it("monotonic: a piece never takes an occurrence before the previous piece's end", () => {
    // "the" at 5.0 is closer to nothing that matters; it must come after "And" (21.85)
    const b = piece("something long here now"), c = piece("... And"), d = seg("... the");
    const matches = new Map([[b, m(20.3, 21.5)], [c, m(40.0, 40.2)], [d, m(5.0, 5.1)]]);
    const { moves } = choose([b, c, d], matches, tape, undefined, undefined);
    expect(moves.map((x) => [x.seg, x.to.startTime])).toEqual([
      [c, asAudioTime(21.7)],
      [d, asAudioTime(22.3)],
    ]);
  });

  it("draft order across lines: no candidate before the previous line's match", () => {
    const prev = seg("unrelated earlier line");
    const a = piece("But"), b = seg("... something long here now");
    // the previous line ends at 15 s, so "But" at 10 is out; 20.0 is the take
    const matches = new Map([[prev, m(12, 15)], [a, m(10.0, 10.2)], [b, m(20.3, 21.5)]]);
    // prev ends after a's own match: out of order with the line, so that side isn't a bound —
    // the reach still applies and the closest take wins anyway
    expect(choose([prev, a, b], matches, tape, undefined, undefined).moves.map((x) => x.to.startTime)).toEqual([20.0]);
  });

  it("a pinned piece stays put while the others still re-choose around it", () => {
    const a = piece("But", { anchor: 10 }), b = piece("... something long here now"), d = seg("... the");
    const matches = new Map([[a, m(10.0, 10.2)], [b, m(20.3, 21.5)], [d, m(41.0, 41.1)]]);
    const { moves } = choose([a, b, d], matches, tape, undefined, undefined);
    expect(moves.map((x) => [x.seg, x.to.startTime])).toEqual([[d, asAudioTime(22.3)]]);
  });

  it("cross-speaker penalty: the take that crosses the other speaker once beats one that crosses twice", () => {
    // A 10–11 | "so" 11.9 | "so" 13.8 | B 15–16; Don talks at 11.5 and at 13.0
    const t = [w("one", 10.0, 10.3), w("two", 10.3, 10.6), w("three", 10.6, 10.8), w("four", 10.8, 11.0),
      w("so", 11.9, 12.1), w("so", 13.8, 14.0),
      w("five", 15.0, 15.3), w("six", 15.3, 15.6), w("seven", 15.6, 15.8), w("eight", 15.8, 16.0)];
    const a = piece("one two three four"), b = piece("... so"), c = seg("... five six seven eight");
    const matches = new Map([[a, m(10.0, 11.0)], [b, m(11.9, 12.1)], [c, m(15.0, 16.0)]]);
    // closeness alone: 11.9 (√0.9 + √2.9 = 2.65) beats 13.8 (√2.8 + √1.0 = 2.67)
    expect(choose([a, b, c], matches, t, makeGapOccupancy([]), undefined).moves).toHaveLength(0);
    // with Don: 11.9 crosses him in both junctions (+4), 13.8 only in the first (+2) → 13.8
    const don = makeGapOccupancy([w("hm", 11.4, 11.6, DON), w("hm", 12.9, 13.1, DON)]);
    expect(choose([a, b, c], matches, t, don, undefined).moves.map((x) => x.to.startTime)).toEqual([13.8]);
  });

  it("ties go to the earliest take, with a warning", () => {
    const t = [
      w("first", 9.0, 9.5), w("long", 9.5, 9.8), w("piece", 9.8, 10.0),
      w("so", 10.25, 10.45), w("so", 19.55, 19.75),
      w("second", 20.0, 20.5), w("long", 20.5, 20.8), w("piece", 20.8, 21.0),
    ];
    const a = piece("first long piece"), b = piece("... so"), c = seg("... second long piece");
    const matches = new Map([[a, m(9.0, 10.0)], [b, m(19.55, 19.75)], [c, m(20.0, 21.0)]]);
    const { moves, warnings } = choose([a, b, c], matches, t, undefined, undefined);
    expect(moves.map((x) => x.to.startTime)).toEqual([10.25]);
    expect(warnings.map((x) => x.kind)).toEqual(["tie"]);
  });

  it("ambiguity guard: short common pieces with no anchor keep their matches and are reported", () => {
    const a = piece("But"), b = seg("... the");
    const t = [w("But", 1, 1.1), w("the", 2, 2.1), w("But", 3, 3.1), w("the", 4, 4.1), w("But", 5, 5.1), w("the", 6, 6.1)];
    const matches = new Map([[a, m(1, 1.1)], [b, m(4, 4.1)]]);
    const { moves, warnings } = choose([a, b], matches, t, undefined, undefined);
    expect(moves).toHaveLength(0);
    expect(warnings.map((x) => x.kind)).toEqual(["ambiguous"]);
    expect(warnings[0].message).toMatch(/\{@t\}/);
  });

  it("far from the anchor: still chosen, and reported", () => {
    const t = [w("one", 100, 100.2), w("two", 100.2, 100.4), w("three", 100.4, 100.6), w("four", 100.6, 101),
      w("right", 130, 130.2), w("right", 140, 140.2)];
    const a = piece("one two three four"), b = seg("... right");
    const matches = new Map([[a, m(100, 101)], [b, m(140, 140.2)]]);
    const { moves, warnings } = choose([a, b], matches, t, undefined, undefined);
    expect(moves.map((x) => x.to.startTime)).toEqual([130]);
    expect(warnings.map((x) => x.kind)).toEqual(["far"]);
    expect(129 - 101).toBeGreaterThan(FAR_FROM_ANCHOR_SECONDS);
  });
});
