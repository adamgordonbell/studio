/**
 * pause-piece.test.ts — the three tests that make a wordless clip a piece of a pause
 * (lib/pause-piece.ts), and what the sliver rule does with the verdict
 * (lib/lint/rules/tau-suspect-sliver.ts).
 *
 * Two speakers on one sequence, both co-timed with it (identity clocks). Adam ends "I know."
 * at 11 s; the composition plays a wordless piece of the pause after it, then cuts to the
 * next clip at 19.9 s.
 */

import { describe, it, expect } from "vitest";
import { pauseJudge } from "../lib/pause-piece.js";
import { computeSlivers } from "../lib/lint/rules/tau-suspect-sliver.js";
import { compViews } from "../lib/lint/comp-view.js";
import { trackLabel, type TileLabel } from "../lib/labels.js";
import { asTrackName, type TrackName } from "../lib/id-types.js";
import type { TrackSeg } from "../lib/coordinate-clock.js";
import type { DescriptDocument, ResolvedProject, Tau } from "../lib/types.js";

const slivers = (doc: DescriptDocument, judge?: Parameters<typeof computeSlivers>[1]) => computeSlivers(compViews(doc), judge);

const SEQ = "seq-ref";
const LEN = 100;
const ID: TrackSeg[] = [{ outStart: 0, refId: "", srcStart: 0, srcEnd: Infinity, speed: 1 } as unknown as TrackSeg];

type W = [string, number, number];
function track(speakerId: string, ref: string, words: W[]) {
  return {
    mediaRef: { id: ref, audio: { duration: LEN } },
    alignment: [{ speaker: { speakerId } }],
    formattedWords: words.map(([bare, startTime, endTime]) => ({ bare, startTime, endTime, speaker: { speakerId } })),
    scene: { timeline: { superTau: { taus: [] } } },
  };
}

/** The project: each speaker's track words (cut ones too), and the sequence's words. */
function project(adamWords: W[], donWords: W[], seqWords: [string, number, number, string][]) {
  const a = track("sa", "ref-adam", adamWords);
  const d = track("sd", "ref-don", donWords);
  const seq = seqWords.map(([bare, startTime, endTime, who]) => ({ bare, startTime, endTime, speaker: { speakerId: who } }));
  return {
    tracks: [a, d],
    sequences: [{ mediaRef: { id: SEQ }, tracks: [a, d] }],
    voiceMap: { byId: new Map([["sa", "Adam"], ["sd", "Don"]]) },
    sequenceWordsById: new Map([[SEQ, seq]]),
  } as unknown as ResolvedProject;
}
const clocks = new Map<TrackName, TrackSeg[]>([[asTrackName("adam"), ID], [asTrackName("don"), ID]]);

/** A labeling that tiles the whole track: the given tiles, silence everywhere else. */
function labels(...tiles: [string, number, number, string?][]): TileLabel[] {
  const out: TileLabel[] = [];
  let at = 0;
  for (const [kind, start, end, w] of [...tiles].sort((x, y) => x[1] - y[1])) {
    if (start > at) out.push(trackLabel({ kind: "silence", w: "", start: at, end: start }));
    out.push(trackLabel({ kind, w: w ?? "", start, end }));
    at = end;
  }
  out.push(trackLabel({ kind: "silence", w: "", start: at, end: LEN }));
  return out;
}

let n = 0;
const clip = (offset: number, duration: number, text: string): Tau =>
  ({ id: `c${++n}`, text: { string: text, attributes: [] }, audioSegment: { mediaRefId: SEQ, offset, duration } }) as unknown as Tau;
/** "I know." (adam, to 12 s), the piece [12, 12 + dur), then the next clip from 19.9 s. */
const comp = (pieceAt = 12, dur = 0.3) => [clip(9, 3, "I know.\n"), clip(pieceAt, dur, "\n"), clip(19.9, 2.1, "I mean,\n")];

const SEQ_WORDS: [string, number, number, string][] = [["I", 10, 10.4, "sa"], ["know", 10.5, 11, "sa"], ["I", 20, 20.3, "sd"], ["mean", 20.4, 21, "sd"]];
const ADAM: W[] = [["I", 10, 10.4], ["know", 10.5, 11]];
const DON: W[] = [["I", 20, 20.3], ["mean", 20.4, 21]];
const adamLabels = () => labels(["word", 10, 10.4, "I"], ["word", 10.5, 11, "know"]);
const donLabels = () => labels(["word", 20, 20.3, "I"], ["word", 20.4, 21, "mean"]);

function judgeWith(p: ResolvedProject, byName: Record<string, TileLabel[] | null>) {
  return pauseJudge(p, clocks, (name) => byName[name] ?? null);
}

describe("pauseJudge", () => {
  it("a piece in source order, silent on every track, with no word: a pause", () => {
    const j = judgeWith(project(ADAM, DON, SEQ_WORDS), { adam: adamLabels(), don: donLabels() });
    expect(j.judge(comp(), 1)).toEqual({ pause: true });
  });

  it("fails test 1 when its source steps back from the clip before", () => {
    const j = judgeWith(project(ADAM, DON, SEQ_WORDS), { adam: adamLabels(), don: donLabels() });
    const v = j.judge(comp(5, 0.3), 1);
    expect(v).toMatchObject({ pause: false });
    expect(v && !v.pause && v.why).toContain("clip before");
  });

  it("passes noise on the other mic too (a laugh, an untranscribed reaction)", () => {
    // Adam on both sides; Don laughs in the piece
    const seq: [string, number, number, string][] = [["I", 10, 10.4, "sa"], ["know", 10.5, 11, "sa"], ["so", 20, 20.3, "sa"]];
    const j = judgeWith(project([...ADAM, ["so", 20, 20.3]], [], seq), { adam: labels(["word", 10, 11, "know"], ["word", 20, 20.3, "so"]), don: labels(["noise", 12.1, 12.17]) });
    const v = j.judge(comp(), 1);
    expect(v).toEqual({ pause: true });
  });

  it("passes noise on the track of a speaker either side of the pause (their breath)", () => {
    // Don speaks next and breathes in inside the piece
    const j = judgeWith(project(ADAM, DON, SEQ_WORDS), { adam: adamLabels(), don: labels(["noise", 12.15, 12.25], ["word", 20, 21, "mean"]) });
    expect(j.judge(comp(), 1)).toEqual({ pause: true });
  });

  it("fails test 3 on a track word the composition cut, even where the labels say silence (draft7 60:11)", () => {
    // Adam's "And" starts inside the piece on his own track; the sequence's words don't carry it
    const j = judgeWith(project([...ADAM, ["And", 12.2, 12.5]], DON, SEQ_WORDS), { adam: adamLabels(), don: donLabels() });
    expect(j.judge(comp(), 1)).toEqual({ pause: false, why: `adam's word "And" is in it` });
  });

  it("fails test 2 on a word tile on any track", () => {
    const j = judgeWith(project(ADAM, DON, SEQ_WORDS), { adam: labels(["word", 12.1, 12.4, "And"]), don: donLabels() });
    expect(j.judge(comp(), 1)).toMatchObject({ pause: false, why: `the word "And" on adam's track` });
  });

  it("no verdict without labels for every track, or with labels short of the recording", () => {
    const p = project(ADAM, DON, SEQ_WORDS);
    expect(judgeWith(p, { adam: adamLabels() }).judge(comp(), 1)).toBeUndefined();
    const short = adamLabels().filter((l) => l.end <= 30);
    expect(judgeWith(p, { adam: short, don: donLabels() }).judge(comp(), 1)).toBeUndefined();
  });

  it("the composition's first or last clip passes test 1 on that side", () => {
    const j = judgeWith(project(ADAM, DON, SEQ_WORDS), { adam: adamLabels(), don: donLabels() });
    const taus = comp();
    expect(j.judge(taus.slice(0, 2), 1)).toEqual({ pause: true });
  });
});

describe("tau-suspect-sliver with a pause verdict", () => {
  const doc = (taus: Tau[]) => ({ compositions: [{ name: "draft7", timeline: { superTau: { taus } } }] }) as unknown as DescriptDocument;
  const good = () => judgeWith(project(ADAM, DON, SEQ_WORDS), { adam: adamLabels(), don: donLabels() });
  const cutWord = () => judgeWith(project([...ADAM, ["And", 12.05, 12.5]], DON, SEQ_WORDS), { adam: adamLabels(), don: donLabels() });

  it("files a short pause piece as one (info), and leaves a long one unreported", () => {
    const short = slivers(doc(comp(12, 0.15)), good);
    expect(short).toHaveLength(1);
    expect(short[0].data).toMatchObject({ pause: true });
    expect(short[0].message).toContain("piece of a pause");
    expect(slivers(doc(comp(12, 1.3)), good)).toHaveLength(0);
  });

  it("files a wordless clip that fails the tests as not a pause, short or long", () => {
    for (const dur of [0.15, 1.3]) {
      const issues = slivers(doc(comp(12, dur)), cutWord);
      expect(issues).toHaveLength(1);
      expect(issues[0].data).toMatchObject({ pause: false, pauseWhy: `adam's word "And" is in it` });
      expect(issues[0].message).toContain("not a clean pause");
    }
  });

  it("without a verdict, does what it always did: short ones with no verdict, long ones not at all", () => {
    const none = () => undefined;
    const short = slivers(doc(comp(12, 0.15)), none);
    expect(short).toHaveLength(1);
    expect(short[0].data.pause).toBeUndefined();
    expect(slivers(doc(comp(12, 1.3)), none)).toHaveLength(0);
  });

  it("asks for no verdict when no clip is wordless", () => {
    let asked = 0;
    slivers(doc([clip(9, 3, "I know.\n")]), () => (asked++, good()));
    expect(asked).toBe(0);
  });
});
