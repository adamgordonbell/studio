/**
 * silence-plan.test.ts — the silence trim as a reviewable plan (lib/audio/silence-plan.ts).
 *
 * One clip, a quiet middle: the planner lists the gap as an item with its own edits and a
 * word-gap identity; dismissing it keeps it listed but out of the batch; two gaps on one
 * clip are two items but ONE batch split (the op's shape).
 */

import { asRef, type RefT } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { makeTau } from "../lib/doc-helpers";
import { planSilence, wordGapAround, FRONT_PAD, BACK_PAD } from "../lib/audio/silence-plan";
import { mulberry32 } from "./fst-commit-fuzz-util.js";
import { combineOnSequenceClock, sceneSegsForTrack } from "../lib/audio/audio-energy.js";
import { trackMeta } from "../lib/audio/resolve-energy.js";
import { asSeq } from "../lib/clock-types.js";
import { buildFstEdits } from "../lib/fst/edits.js";
import { trackByName } from "../lib/id-types.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { ResolvedProject } from "../lib/types.js";
import { tierEdit } from "./ui-edit-slice.js";
import { buildWordTimingMap } from "../lib/audio/silence-plan.js";
import type { EnergyMap } from "../lib/audio/audio-energy";
import type { WordTimingMap } from "../lib/audio/trim-silence";

const REF = "ref-1";
const HZ = 100;

/** 100 Hz RMS: loud everywhere except the given quiet spans. */
function energy(totalS: number, quiet: [number, number][]): EnergyMap {
  const rms = new Float64Array(totalS * HZ).fill(0.5);
  for (const [a, b] of quiet) for (let i = a * HZ; i < b * HZ; i++) rms[i] = 0;
  return new Map([[REF, { rms, hz: HZ }]]);
}
const words = (...spans: [number, number][]): WordTimingMap =>
  new Map([[REF, spans.map(([startTime, endTime]) => ({ startTime: asRef(startTime), endTime: asRef(endTime) }))]]);
const clip = (id: string, offset: number, duration: number) => Object.assign(makeTau({ text: "words\n", mediaRefId: REF, offset: asRef(offset), duration }), { id });

const THR = 0.05; // explicit — the local threshold needs a real track's spread to settle

describe("wordGapAround", () => {
  /** Its definition: every word asked. */
  const scan = (ws: { startTime: RefT; endTime: RefT }[], s0: number, s1: number) => {
    const before = ws.filter((w) => w.endTime <= s0 + 0.001).map((w) => w.endTime);
    const after = ws.filter((w) => w.startTime >= s1 - 0.001).map((w) => w.startTime);
    return before.length && after.length ? [Math.max(...before), Math.min(...after)] : undefined;
  };
  it.each([["in order", false], ["out of order", true]])("finds by index what a scan finds: words %s", (_, shuffled) => {
    const rng = mulberry32(9);
    for (let trial = 0; trial < 200; trial++) {
      let t = 0;
      // on a tenth-second grid, so edges meet; some words outlast the next, some have no length
      const ws = Array.from({ length: Math.floor(rng() * 30) }, () => {
        t += Math.floor(rng() * 4) / 10;
        return { startTime: asRef(t), endTime: asRef(t + Math.floor(rng() * (rng() < 0.2 ? 20 : 4)) / 10) };
      });
      if (shuffled) ws.sort(() => rng() - 0.5);
      const s0 = Math.floor(rng() * 50) / 10, s1 = s0 + Math.floor(rng() * 10) / 10;
      expect(wordGapAround(new Map([[REF, ws]]), REF, s0, s1), `trial ${trial}`).toEqual(scan(ws, s0, s1));
    }
  });
});

describe("planSilence", () => {
  it("lists a gap as an item with its own edits, saving the gap minus the pads", () => {
    const taus = [clip("a", 0, 10)];
    const plan = planSilence(taus, energy(10, [[4, 7]]), words([0, 4], [7, 10]), { silenceThreshold: THR });
    expect(plan.regions).toHaveLength(1);
    expect(plan.items).toHaveLength(1);
    const it0 = plan.items[0];
    expect(it0.kind).toBe("split");
    expect(it0.tauId).toBe("a");
    expect(it0.saved).toBeCloseTo(3 - FRONT_PAD - BACK_PAD, 2);
    expect(it0.keep).toBeCloseTo(FRONT_PAD + BACK_PAD, 2);
    // identity: the removed span sits inside the aligned word gap, which is the run
    expect(it0.run).toEqual([4, 7]);
    expect(it0.srcStart).toBeGreaterThanOrEqual(4);
    expect(it0.srcEnd).toBeLessThanOrEqual(7);
    expect(it0.edits).toHaveLength(1);
    expect(it0.edits[0]).toMatchObject({ type: "replaceTau", tauId: "a" });
    // the batch is the same cut
    expect(plan.edits).toEqual(it0.edits);
    expect(plan.saved).toBeCloseTo(it0.saved, 6);
  });

  it("keeps a dismissed gap listed but out of the batch", () => {
    const taus = [clip("a", 0, 10)];
    const plan = planSilence(taus, energy(10, [[4, 7]]), words([0, 4], [7, 10]), {
      silenceThreshold: THR,
      isIgnored: ({ run }) => run?.[0] === 4,
    });
    expect(plan.items).toHaveLength(1);
    expect(plan.items[0].ignored).toBe(true);
    expect(plan.ignored).toBe(1);
    expect(plan.edits).toEqual([]);
    expect(plan.saved).toBe(0);
  });

  it("plans two gaps on one clip as two items but one batch split", () => {
    const taus = [clip("a", 0, 20)];
    const plan = planSilence(taus, energy(20, [[4, 7], [12, 15]]), words([0, 4], [7, 12], [15, 20]), { silenceThreshold: THR });
    expect(plan.items.map((i) => i.run)).toEqual([[4, 7], [12, 15]]);
    expect(plan.edits).toHaveLength(1); // one replaceTau carrying three keeps
    expect(plan.tauEdits[0]).toMatchObject({ type: "split" });
    expect((plan.tauEdits[0] as { keeps: unknown[] }).keeps).toHaveLength(3);
    expect(plan.saved).toBeCloseTo(plan.items[0].saved + plan.items[1].saved, 6);
  });

  it("drops a gap the pads consume", () => {
    const taus = [clip("a", 0, 10)];
    // 0.9 s quiet: over MIN_SILENCE, but 0.9 − 0.5 pads = 0.4 → under MIN_REMOVAL? (0.25) no —
    // so make it 0.7 s of removable under the clamp by a tighter word gap
    const plan = planSilence(taus, energy(10, [[4, 4.9]]), words([0, 4.3], [4.8, 10]), { silenceThreshold: THR });
    expect(plan.regions).toHaveLength(1);
    expect(plan.items).toHaveLength(0);
    expect(plan.edits).toEqual([]);
  });

  // ep122 at 41:07: a pause at the end of one clip, then a clip whose first words are said quietly
  // (-25 to -36 dB, under the local bar of -24). One "1.62 s silence" ran through "I think Snap", and
  // its trim took them.
  const QUIET_WORDS = {
    taus: [clip("a", 29.25, 2), clip("b", 32.85, 1.415), clip("c", 34.269, 1.843)],
    energy: energy(40, [[30.95, 34.1]]),
    words: words([29.6, 30.95], [33.149, 33.169], [33.189, 33.349], [33.389, 33.729], [34.089, 34.109], [34.109, 34.269], [34.349, 35.6]),
  };
  it("leaves words said too quietly to hear as sound", () => {
    const { taus, energy, words } = QUIET_WORDS;
    const plan = planSilence(taus, energy, words, { silenceThreshold: THR });
    // 0.6 s really is silent: less than a trim is worth, so nothing is listed as a silence
    expect(plan.items).toEqual([]);
    expect(plan.edits).toEqual([]);
  });

  it("trims the silence beside quiet words, and says how long that is", () => {
    const { taus, energy, words } = QUIET_WORDS;
    const longer = [clip("a", 29.25, 3.25), ...taus.slice(1)];
    const plan = planSilence(longer, energy, words, { silenceThreshold: THR });
    expect(plan.items).toHaveLength(1);
    const [it0] = plan.items;
    expect(it0.region.duration).toBeCloseTo(32.5 - 30.95 + (33.149 - 32.85), 2);
    expect(it0.edits.map((e) => "tauId" in e && e.tauId)).toEqual(["a"]);
    expect(it0.srcEnd).toBeLessThanOrEqual(33.149);
  });

  it("keeps the quiet words in the middle of a silence, and cuts on both sides of them", () => {
    const plan = planSilence([clip("a", 0, 20)], energy(20, [[4, 12]]), words([0, 4], [7, 7.4], [7.5, 8], [12, 20]), { silenceThreshold: THR });
    expect(plan.items.map((i) => i.run)).toEqual([[4, 7], [8, 12]]);
    expect(plan.tauEdits).toHaveLength(1);
    const { keeps } = plan.tauEdits[0] as { keeps: { offset: number; duration: number }[] };
    expect(keeps.some((k) => k.offset <= 7 && k.offset + k.duration >= 8)).toBe(true);
  });
});

// A filler is taken out by silencing it on its speaker's own track. Its time stays, so the pause is then the one
// before it, the word, and the one after: each too short to trim by itself, and together too long.
describe("the pause a muted filler leaves", () => {
  /** Loud where a track has a word and plays it, as the audio of the sequence is. */
  const heard = (p: ResolvedProject): EnergyMap => {
    const [seq] = p.sequences;
    const laid = p.tracks.map((t, i) => {
      const rms = new Float64Array(1100 * HZ).fill(1e-4);
      for (const w of trackMeta(p, t, i)!.words) for (let k = Math.round(w.t * HZ); k < Math.round(w.e * HZ); k++) rms[k] = 0.3;
      return { rms, segs: sceneSegsForTrack(t, rms.length).segs };
    });
    return new Map([[seq.mediaRef.id, { rms: combineOnSequenceClock(laid, 1100), hz: HZ }]]);
  };
  it("is trimmed to a pause of the usual length; one muted in the composition, as a patched word is, is not", () => {
    const p = tierEdit(), [seq] = p.sequences, at = seq.formattedWords.findIndex((w) => w.bare === "um" && w.startTime > 1024);
    const [before, um, after] = seq.formattedWords.slice(at - 1, at + 2);
    const who = p.tracks.map((t, i) => trackMeta(p, t, i)!).find((m) => m.speakerId === um.speaker!.speakerId)!.name;
    const muted = applyEdits(p, buildFstEdits(p, { op: "redact", clock: "seq", track: trackByName(who), s0: um.startTime, s1: um.endTime }));
    const piece = (id: string, from: RefT, to: RefT, more = {}) => Object.assign(makeTau({ text: "words", mediaRefId: seq.mediaRef.id, offset: from, duration: to - from, ...more }), { id });
    const [from, to] = [asSeq(1020), asSeq(1030)], whole = [piece("a", from, to)];
    const inPause = (taus: ReturnType<typeof piece>[], project: ResolvedProject) =>
      planSilence(taus, heard(project), buildWordTimingMap(project), { silenceThreshold: THR }).items.filter((i) => i.srcStart >= before.endTime && i.srcEnd <= after.startTime);
    expect(inPause(whole, p)).toEqual([]);
    const [trim] = inPause(whole, muted);
    expect(after.startTime - before.endTime - trim.saved).toBeCloseTo(FRONT_PAD + BACK_PAD, 1);
    // the same word made silent in the composition alone: someone else's words or picture are laid over it
    const patched = [piece("a", from, um.startTime), piece("p", um.startTime, um.endTime, { gain: 0 }), piece("b", um.endTime, to)];
    expect(inPause(patched, p).map((i) => i.tauId)).not.toContain("p");
    expect(inPause(patched, p).flatMap((i) => i.edits).filter((e) => "tauId" in e && e.tauId === "p")).toEqual([]);
  });
});
