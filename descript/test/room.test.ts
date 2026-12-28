/** Holes and noise in the room behind the voices (lib/audio/room.ts), on made-up audio, and where a row puts them. */
import { describe, expect, it } from "vitest";
import { asRef } from "../lib/clock-types.js";
import { makeTau } from "../lib/doc-helpers.js";
import { roomOf } from "../lib/audio/room.js";
import { runRule } from "../lib/lint/index.js";
import { tauRoomHoleRule } from "../lib/lint/rules/tau-room-hole.js";
import { tauRoomNoiseRule } from "../lib/lint/rules/tau-room-noise.js";
import { findingTier } from "../lib/fst/tier.js";
import type { DescriptDocument } from "../lib/types.js";
import { mulberry32 } from "./fst-commit-fuzz-util.js";

const HZ = 100, REF = "rec", LENGTH = 60;
type Planted = { from: number; to: number; db: number };
/** A minute of talk: 1.4 s of voice at -16 dB, dying away into 0.6 s of quiet at `room`, over and over. `by`: all of it so much louder. */
function talk(room: number, planted: Planted[] = [], by = 0): Float64Array {
  const r = mulberry32(5);
  return Float64Array.from({ length: LENGTH * HZ }, (_, i) => {
    const t = (i + 0.5) / HZ, k = i % 200, at = planted.find((p) => t >= p.from && t < p.to);
    const db = at ? at.db : k < 140 ? -20 + r() * 6 : Math.max(room + r() * 2, -20 - (k - 139) * 6);
    return db <= -120 ? 0 : 10 ** ((db + by) / 20);
  });
}
const spans = (xs: { start: number; end: number }[]) => xs.map((x) => [x.start, x.end].map((t) => +t.toFixed(2)));
const HOLE = { from: 21.65, to: 21.95, db: -120 }, NOISE = { from: 31.42, to: 32, db: -44 };

describe("the room behind the voices", () => {
  it("a stretch of silence in a room you can hear is a hole, however loud the file", () => {
    for (const by of [0, -15, 6]) {
      const r = roomOf(talk(-60, [HOLE], by), HZ);
      expect(spans(r.holes)).toEqual([[21.65, 21.95]]);
      expect(r.noise).toEqual([]);
      expect(r.level).toBeCloseTo(-44, -1);
    }
  });
  it("a gated track is silent between all its words, and has none", () => {
    for (const planted of [[], [HOLE]]) expect(roomOf(talk(-120, planted), HZ)).toMatchObject({ holes: [], noise: [] });
  });
  it("one shorter than 0.15 s, or that fades in and out, is none", () => {
    expect(roomOf(talk(-60, [{ ...HOLE, to: 21.75 }]), HZ).holes).toEqual([]);
    const soft = Array.from({ length: 30 }, (_, i) => ({ from: 21.62 + i / HZ, to: 21.63 + i / HZ, db: -60 - 5 * Math.min(i, 29 - i, 9) }));
    expect(roomOf(talk(-60, soft), HZ).holes).toEqual([]);
  });
  it("a steady background far over the usual quiet is noise", () => {
    const r = roomOf(talk(-60, [NOISE]), HZ);
    expect(spans(r.noise)).toEqual([[31.42, 32]]);
    expect(r.holes).toEqual([]);
  });
  it("music is not talk, and nothing is looked for in it", () =>
    expect(roomOf(talk(-60, [HOLE, NOISE]), HZ, (t) => t > 20 && t < 35)).toMatchObject({ holes: [], noise: [] }));
  it("no audio, or nobody talking: nothing found and nothing said", () => {
    for (const rms of [new Float64Array(0), new Float64Array(6000)]) expect(roomOf(rms, HZ)).toMatchObject({ holes: [], noise: [] });
  });
});

describe("the rows", () => {
  /** The minute in four clips, from 100 s on in the recording, with `gap` s of nothing after the first (at 15.6 s). */
  function doc(gap: number, gain?: number): DescriptDocument {
    const cuts = [0, 15.6, 30, 45, 60];
    const taus = cuts.slice(1).map((end, i) => Object.assign(makeTau({ text: "words", offset: asRef(100 + cuts[i]), duration: end - cuts[i], mediaRefId: REF }), { id: `clip${i}` }));
    const pause = { ...structuredClone(taus[0]), id: "pause", text: { string: "" }, audioSegment: { id: "pa", offset: 0, duration: gap, ...(gain === undefined ? {} : { gain }) } };
    if (gap > 0) taus.splice(1, 0, pause as never);
    return {
      documentVersion: "134.0.0", projectId: "p", sequenceScenes: [], transcripts: [],
      mediaLibrary: { mediaRefs: [{ id: REF, audio: { duration: 200 }, voiceover: { metadata: { alignment: [{ word: "words", startTime: 100, endTime: 101 }] } } }] },
      compositions: [{ id: "c", name: "draft", timeline: { id: "tl", superTau: { id: "st", taus } } }],
    } as unknown as DescriptDocument;
  }
  const mix = (...planted: Planted[]) => {
    const rms = new Float64Array(200 * HZ);
    rms.set(talk(-60, planted), 100 * HZ);
    return { mix: new Map([[REF, { rms, hz: HZ }]]) };
  };
  it("a hole is at its place in the composition, with the clip it is in and its place on the recording", () => {
    const [row, ...more] = runRule(tauRoomHoleRule, doc(0), mix(HOLE));
    expect(more).toEqual([]);
    expect(row).toMatchObject({ severity: "warn", subject: { id: "clip1" }, data: { addedGap: false, spanClock: "seq" } });
    expect([row.data.compTime, row.data.compTimeEnd, row.data.srcStart, row.data.srcEnd].map((t) => +t.toFixed(2))).toEqual([21.65, 21.95, 121.65, 121.95]);
    expect(findingTier({ rule: row.rule, ...row.data })).toBe("check");
  });
  it("a pause that was put in says so and comes lower on the list, the app's own gap clip too", () => {
    for (const gain of [0, undefined]) {
      const [row, ...more] = runRule(tauRoomHoleRule, doc(0.3, gain), mix());
      expect(more).toEqual([]);
      expect(row.message).toMatch(/put in: filled at export/);
      expect(row).toMatchObject({ subject: { id: "pause" }, data: { addedGap: true } });
      expect([row.data.compTime, row.data.compTimeEnd, row.data.srcStart, row.data.srcEnd].map((t) => +t.toFixed(2))).toEqual([15.6, 15.9, 115.6, 115.6]);
      expect(findingTier({ rule: row.rule, ...row.data })).toBe("info");
    }
  });
  it("noise is at its place too", () => {
    const [row] = runRule(tauRoomNoiseRule, doc(0), mix(NOISE));
    expect([row.data.compTime, row.data.compTimeEnd, row.data.srcStart].map((t) => +t.toFixed(2))).toEqual([31.42, 32, 131.42]);
  });
});
