/**
 * clip-ref-kinds.test.ts — what the audio lint rules report for each kind of ref a clip can cite.
 *
 * Nearly every composition clip cites a sequence's combined ref. Two other cases reach the
 * rules: a clip citing one track's own ref (the duplicate-audio exception, whose offsets are
 * already that track's time), and a ref no sequence or track has. These tests pin what each
 * rule does with the same clips under all three, on a layout where the difference shows:
 *
 *   sequence SEQ  hh  plays its recording from 0
 *                 ii  5 s of silence first, so its source t plays at sequence t + 5
 *   sequence NAR  nn  a solo narration
 *
 * PINNED, NOT ENDORSED: under a clip citing hh's own ref, the rules also read ii (and offer to
 * mute it) at hh's seconds, although ii plays 5 s later. That is right only while the tracks of
 * the sequence have not drifted apart. A change to it should be a decision, not a side effect.
 */

import { tilesTo, type Written } from "./tiling-fixture.js";
import { describe, it, expect, vi, beforeAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ResolvedProject, Tau, DescriptDocument } from "../lib/types.js";
import type { TrackEnergy } from "../lib/audio/resolve-energy.js";
import { trackWords } from "../lib/audio/resolve-energy.js";
import { asTrackName } from "../lib/id-types";
import { runRule } from "../lib/lint/inputs.js";

const HZ = 100;
const LEN = 40;
const LAG = 5; // ii's lead-in silence
const II_CUT = [30, 31] as const; // a stretch of ii's recording its scene does not play

// What each track says in the crosstalk case (source seconds). It sits in the project too: the
// spread planner reads a track's words from there.
const SAID: Record<string, [number, number][]> = { hh: [[11, 13], [21, 23]], ii: [[11, 13], [16, 18]], nn: [[11, 13]] };
const wordsOf = (name: string) =>
  SAID[name].flatMap(([a, b]) => Array.from({ length: Math.round((b - a) / 0.5) }, (_, k): [string, number, number] => ["w", a + k * 0.5, a + k * 0.5 + 0.45]));

const audio = (ref: string, offset: number, duration: number) => ({ id: `st-${ref}-${offset}`, audioSegment: { mediaRefId: ref, offset, duration } });
const mkTrack = (ref: string, name: string, taus: unknown[]): ResolvedProject["tracks"][number] =>
  ({
    scene: { id: `scene-${ref}`, name: ref, timeline: { superTau: { taus } } },
    mediaRef: { id: ref, name: ref },
    formattedWords: wordsOf(name).map(([bare, startTime, endTime]) => ({ bare, startTime, endTime, speaker: { speakerId: `spk-${name}` } })),
  }) as unknown as ResolvedProject["tracks"][number];
const hT = mkTrack("srcH", "hh", [audio("srcH", 0, LEN)]);
const iT = mkTrack("srcI", "ii", [
  { id: "st-srcI-gap", audioSegment: { offset: 0, duration: LAG, gain: 0 } },
  audio("srcI", 0, II_CUT[0]),
  audio("srcI", II_CUT[1], LEN - II_CUT[1]),
]);
const nT = mkTrack("srcN", "nn", [audio("srcN", 0, LEN)]);
const PROJECT = {
  tracks: [hT, iT, nT],
  sequences: [
    { mediaRef: { id: "SEQ" }, tracks: [hT, iT] },
    { mediaRef: { id: "NAR" }, tracks: [nT] },
  ],
  voiceMap: { byId: new Map([["spk-hh", "hh"], ["spk-ii", "ii"], ["spk-nn", "nn"]]) },
  compositions: [],
  doc: { projectId: "test-clip-ref-kinds" }, // no .labels folder under this id
  mediaRefById: new Map(),
  sequenceWordsById: new Map(),
} as unknown as ResolvedProject;

vi.mock("../lib/doc-helpers.js", async (orig) => ({
  ...(await orig<typeof import("../lib/doc-helpers.js")>()),
  resolveProject: () => PROJECT,
}));
const { tauCrosstalkRule } = await import("../lib/lint/rules/tau-crosstalk.js");
const { tauSuspectSeamRule } = await import("../lib/lint/rules/tau-suspect-seam.js");
const { tauOverhangRule } = await import("../lib/lint/rules/tau-overhang.js");
const { tauCutSoundRule } = await import("../lib/lint/rules/tau-cut-sound.js");
const { tauFillerRule } = await import("../lib/lint/rules/tau-filler.js");

/** The three kinds of ref: hh's sequence, hh's own recording, and one the project lacks. */
const SEQ = "SEQ", OWN = "srcH", UNKNOWN = "gone";

type Loud = [from: number, to: number, amp: number];
/** A track quiet except over `loud` (source seconds), with these alignment words. */
function energy(name: string, loud: Loud[], words: [string, number, number][] = []): TrackEnergy {
  const rms = new Float64Array(LEN * HZ).fill(0.0001);
  for (const [a, b, amp] of loud) for (let i = Math.round(a * HZ); i < Math.round(b * HZ); i++) rms[i] = amp;
  return { speakerId: name, name: asTrackName(name), rms, hz: HZ, threshold: 0.01, words: trackWords(words.map(([w, t, e]) => ({ w, t, e }))) };
}
const clip = (ref: string, offset: number, end: number, text = "x"): Tau =>
  ({ id: `${ref}@${offset}`, text: { string: text }, audioSegment: { mediaRefId: ref, offset, duration: end - offset } }) as unknown as Tau;
const docOf = (taus: Tau[], mediaRefs: unknown[] = []) =>
  ({ mediaLibrary: { mediaRefs }, compositions: [{ name: "c", timeline: { superTau: { taus } } }] }) as unknown as DescriptDocument;
const round = (n: number) => Math.round(n * 100) / 100;

describe("tau-crosstalk", () => {
  // hh speaks at 11–13 and 21–23. ii speaks at source 11–13 (heard at 16–18, alone) and
  // 16–18 (heard at 21–23, over hh). nn speaks at 11–13.
  const tracks = ["hh", "ii", "nn"].map((n) => energy(n, SAID[n].map(([a, b]): Loud => [a, b, 0.3]), wordsOf(n)));
  const rows = (ref: string, on = tracks) => {
    const doc = docOf([clip(ref, 8, 14), clip(ref, 14, 20), clip(ref, 20, 24), clip(ref, 24, 28)]);
    return runRule(tauCrosstalkRule, doc, { tracks: on }).map((i) => ({
      at: Math.round(i.data.srcStart),
      mutes: i.data.mutes.map((m) => `${m.speaker} ${Math.round(m.s0)}-${Math.round(m.s1)}`),
      spreads: i.data.spreads.map((s) => `${s.first}>${s.second}`),
    }));
  };

  it("sequence ref: the overlap as heard, each mute on its own track's clock, spreads offered", () => {
    expect(rows(SEQ)).toEqual([{ at: 21, mutes: ["hh 21-23", "ii 16-18"], spreads: ["hh>ii", "ii>hh"] }]);
  });
  it("track's own ref: the sibling is read at this track's seconds, and no spread is offered", () => {
    expect(rows(OWN)).toEqual([{ at: 11, mutes: ["hh 11-13", "ii 11-13"], spreads: [] }]);
  });
  it("unknown ref: every track of the project, at the clip's own seconds", () => {
    expect(rows(UNKNOWN).map((r) => r.mutes)).toEqual([["hh 11-13", "ii 11-13"], ["hh 11-13", "nn 11-13"], ["ii 11-13", "nn 11-13"]]);
  });
  it("two of three people talking over each other is an overlap, the third silent", () => {
    expect(rows(UNKNOWN, [tracks[0], tracks[1], energy("nn", [])])).toEqual([{ at: 11, mutes: ["hh 11-13", "ii 11-13"], spreads: [] }]);
  });
});

describe("tau-suspect-seam", () => {
  // One cut, 12 → 15. Every track is loud across both edges at ITS OWN seconds 12 and 15, nn
  // most and hh least, so the speaker named is the loudest track the rule may read there. ii has
  // a word just past 12, which rules out moving that edge.
  const across = (amp: number): Loud[] => [[11.9, 12.1, amp], [14.9, 15.1, amp]];
  const tracks = [energy("hh", across(0.1)), energy("ii", across(0.3), [["um", 12.02, 12.2]]), energy("nn", across(0.9))];
  const rows = (ref: string) =>
    runRule(tauSuspectSeamRule, docOf([clip(ref, 10, 12), clip(ref, 15, 17), clip(ref, 17, 18), clip(ref, 18, 19)]), { tracks }).map((i) => ({
      speaker: i.data.speaker,
      move: i.data.moveEdge && `${i.data.moveEdge.edge} to ${round(i.data.moveEdge.toSrcTime).toFixed(1)}`,
    }));

  it("sequence ref: ii is quiet there as heard, so the join is hh's and its end can move out", () => {
    expect(rows(SEQ)).toEqual([{ speaker: "hh", move: "end to 12.1" }]);
  });
  it("track's own ref: the sibling's sound and words at this track's seconds count", () => {
    expect(rows(OWN)).toEqual([{ speaker: "ii", move: "start to 14.9" }]);
  });
  it("unknown ref: every track of the project counts", () => {
    expect(rows(UNKNOWN)).toEqual([{ speaker: "nn", move: "start to 14.9" }]);
  });
});

describe("tau-overhang", () => {
  // The clip 10–20 ends in a word claiming 10.5–20, so everything past 12.55 is overshoot. The
  // kept speaker is the loudest just before it: hh and nn stay loud after it, ii falls quiet.
  const tracks = [energy("hh", [[12.2, 20, 0.1]]), energy("ii", [[12.2, 12.55, 0.3]]), energy("nn", [[12.2, 20, 0.9]])];
  const rows = (ref: string) => {
    const alignment = [{ word: "a", startTime: 10, endTime: 10.4 }, { word: "b", startTime: 10.5, endTime: 20 }];
    const doc = docOf([clip(ref, 10, 20, "a b")], [{ id: ref, voiceover: { metadata: { alignment } } }]);
    return runRule(tauOverhangRule, doc, { tracks }).map((i) => /\[kept .*?\]/.exec(i.message)?.[0]);
  };

  it("sequence ref: hh is the kept speaker, and loud past its text", () => {
    expect(rows(SEQ)).toEqual(["[kept hh -20dB in overshoot — genuine, mute won't fix]"]);
  });
  it("track's own ref: the sibling is taken for the kept speaker, and its silence hides the row", () => {
    expect(rows(OWN)).toEqual([]);
  });
  it("unknown ref: every track of the project is a candidate", () => {
    expect(rows(UNKNOWN)).toEqual(["[kept nn -1dB in overshoot — genuine, mute won't fix]"]);
  });
});

describe("the rules that read word labels", () => {
  // One filler on each track, all at source 12.0–12.3, and one of ii's in the stretch its scene
  // has cut. ii's first is heard at 17.
  const um = (start: number) => ({ kind: "word", w: "um", start, end: start + 0.3, startKind: "silence", endKind: "silence", startDb: 0, endDb: 0, sttOk: true });
  const end = { kind: "word", w: "end", start: LEN - 1, end: LEN };
  const LABELS: Record<string, Written[]> = { hh: [um(12), end], ii: [um(12), um(30.3), end], nn: [um(12), end] };
  let labelsDir: string;
  beforeAll(() => {
    labelsDir = fs.mkdtempSync(path.join(os.tmpdir(), "clip-ref-kinds-"));
    for (const [name, labels] of Object.entries(LABELS)) fs.writeFileSync(path.join(labelsDir, `${name}.labels.json`), JSON.stringify({ labels: tilesTo(LEN, ...labels) }));
  });
  const four = (ref: string) => [clip(ref, 10, 14), clip(ref, 14, 20), clip(ref, 28, 33), clip(ref, 33, 35)];

  describe("tau-filler", () => {
    const tracks = ["hh", "ii", "nn"].map((n) => energy(n, []));
    const rows = (taus: Tau[]) =>
      runRule(tauFillerRule, docOf(taus), { tracks, labelsDir }).map(({ data: d }) => d && `${d.speaker} ${round(d.runStart)} in ${d.tauId}, cut from ${round(d.seqStart)}`);

    it("sequence ref: each of its tracks' fillers where it is heard", () => {
      expect(rows(four(SEQ))).toEqual(["hh 12 in SEQ@10, cut from 12", "ii 12 in SEQ@14, cut from 17"]);
    });
    it("track's own ref: the sibling's fillers too, at this track's seconds", () => {
      expect(rows(four(OWN))).toEqual(["hh 12 in srcH@10, cut from 12", "ii 12 in srcH@10, cut from 12", "ii 30.3 in srcH@28, cut from 30.3"]);
    });
    it("unknown ref: every track's fillers, at the clip's own seconds", () => {
      expect(rows(four(UNKNOWN))).toEqual(["hh 12 in gone@10, cut from 12", "ii 12 in gone@10, cut from 12", "nn 12 in gone@10, cut from 12", "ii 30.3 in gone@28, cut from 30.3"]);
    });
    it("one clip on a sequence anywhere drops a filler its scene has cut from the direct clips too", () => {
      const withSeq = [...four(OWN), clip(SEQ, 36, 38)];
      expect(rows(withSeq)).toEqual(["hh 12 in srcH@10, cut from 12", "ii 12 in srcH@10, cut from 12"]);
    });
  });

  it("tau-cut-sound: only a clip on a sequence is judged", () => {
    const tracks = ["hh", "ii", "nn"].map((n) => energy(n, [[12, 12.3, 0.3]]));
    const rows = (ref: string) =>
      runRule(tauCutSoundRule, docOf([clip(ref, 10, 12.15, "x"), clip(ref, 14, 17.15, "x"), clip(ref, 20, 21), clip(ref, 22, 23)]), { tracks, labelsDir }).map((i) => `${i.data.tauId} ${i.data.kind} ${i.data.speaker}`);
    expect(rows(SEQ).sort()).toEqual(["SEQ@10 end hh", "SEQ@14 end ii"]);
    expect(rows(OWN)).toEqual([]);
    expect(rows(UNKNOWN)).toEqual([]);
  });
});
