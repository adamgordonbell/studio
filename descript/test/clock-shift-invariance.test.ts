/**
 * clock-shift-invariance.test.ts — the lint rules and the spread planner on a recording
 * whose TRACK time and SEQUENCE time have been pulled apart.
 *
 * Every other fixture has identity track clocks (sequence time == track time), which is the
 * one layout where mixing the two clocks is invisible. Here the same two-speaker recording
 * is laid out twice: unshifted, and with SHIFT seconds of silence inserted into both tracks
 * at a point where nobody is speaking (what a run of spreads does to a real episode — 185 s
 * on ep122). Nothing about the audio changed, so every finding must be the same finding:
 * same composition time, same nudge size, and a sequence position exactly SHIFT later.
 *
 * Hand-built ResolvedProject (resolveProject mocked). The tracks have no .labels file, so
 * the spread planner runs label-free.
 */

import { describe, it, expect, vi } from "vitest";
import { asSeq } from "../lib/clock-types";
import type { ResolvedProject, Tau, DescriptDocument } from "../lib/types.js";
import type { TrackEnergy } from "../lib/audio/resolve-energy.js";
import { trackWords } from "../lib/audio/resolve-energy.js";
import { asTrackName } from "../lib/id-types";
import { lintInputs, runRule } from "../lib/lint/inputs.js";

const HZ = 100;
const LEN = 40; // seconds of audio per track
const CUT = 8; // track second where the silence goes (nobody speaks before 11)
const SHIFT = 30;
const QUIET = 0.0001;
const LOUD = 0.3;

// Track seconds. xa holds the floor from 9, xb talks over it 11–13; a tight turn at 26
// (xa ends ~26.0, xb starts 26.15).
const SPANS: Record<string, [number, number][]> = {
  xa: [[9, 10.5], [11, 13], [25, 26]],
  xb: [[11, 13], [26.15, 27.5]],
};
const wordsOf = (spans: [number, number][]) => {
  const out: { t: number; e: number }[] = [];
  for (const [a, b] of spans) for (let t = a; t < b - 1e-9; t += 0.5) out.push({ t, e: Math.min(b, t + 0.45) });
  return out.sort((x, y) => x.t - y.t);
};
const SPK: Record<string, string> = { sA: "xa", sB: "xb" };

/** Energy and words are on the TRACK clock — identical in both layouts. */
function energy(name: string): TrackEnergy {
  const rms = new Float64Array(LEN * HZ).fill(QUIET);
  for (const [a, b] of SPANS[name]) for (let i = Math.round(a * HZ); i < Math.round(b * HZ); i++) rms[i] = LOUD;
  return { speakerId: name, name: asTrackName(name), rms, hz: HZ, threshold: 0.01, words: trackWords(wordsOf(SPANS[name]).map((w) => ({ ...w, w: "w" }))) };
}
const TRACKS = [energy("xa"), energy("xb")];

function build(shift: number): { project: ResolvedProject; doc: DescriptDocument } {
  const mkTrack = (ref: string, speakerId: string): ResolvedProject["tracks"][number] => {
    const taus = shift
      ? [
          { id: `st-${ref}-a`, audioSegment: { mediaRefId: ref, offset: 0, duration: CUT } },
          { id: `st-${ref}-gap`, audioSegment: { offset: 0, duration: shift, gain: 0 } },
          { id: `st-${ref}-b`, audioSegment: { mediaRefId: ref, offset: CUT, duration: LEN - CUT } },
        ]
      : [{ id: `st-${ref}`, audioSegment: { mediaRefId: ref, offset: 0, duration: LEN } }];
    return {
      scene: { id: `scene-${ref}`, name: ref, timeline: { superTau: { taus } } },
      mediaRef: { id: ref, name: ref },
      formattedWords: wordsOf(SPANS[SPK[speakerId]]).map((w) => ({ bare: "w", startTime: w.t, endTime: w.e, speaker: { speakerId } })),
    } as unknown as ResolvedProject["tracks"][number];
  };
  const aT = mkTrack("srcA", "sA");
  const bT = mkTrack("srcB", "sB");
  const clip = (offset: number, duration: number): Tau => ({ id: `INT@${offset}`, audioSegment: { mediaRefId: "INT", offset, duration } }) as unknown as Tau;
  // one composition playing the whole sequence after the inserted silence, in four clips
  // (tau-crosstalk skips compositions with fewer)
  const clips = [clip(CUT + shift, 7), clip(CUT + shift + 7, 7), clip(CUT + shift + 14, 7), clip(CUT + shift + 21, LEN - CUT - 21)];
  const doc = { projectId: "test-clock-shift", compositions: [{ name: "c", timeline: { superTau: { taus: clips } } }] } as unknown as DescriptDocument;
  const project = {
    tracks: [aT, bT],
    sequences: [{ mediaRef: { id: "INT" }, tracks: [aT, bT] }],
    voiceMap: { byId: new Map([["sA", "xa"], ["sB", "xb"]]) },
    compositions: [],
    doc,
    mediaRefById: new Map(),
    sequenceWordsById: new Map(),
  } as unknown as ResolvedProject;
  return { project, doc };
}

let PROJECT: ResolvedProject = build(0).project;
vi.mock("../lib/doc-helpers.js", async (orig) => ({
  ...(await orig<typeof import("../lib/doc-helpers.js")>()),
  resolveProject: () => PROJECT,
}));
const { tauCrosstalkRule, tauContinuerRule } = await import("../lib/lint/rules/tau-crosstalk.js");
const { computeTightSeams } = await import("../lib/lint/rules/tau-tight-seam.js");
const { spreadPlanner } = await import("../lib/spread-edits.js");

type Finding = { rule: string; seq0: number; seq1: number; comp: number; spreads: { first: string; second: string; d: number }[]; rest: string };
/** Everything a finding carries that is NOT a sequence or composition position — turn class,
 *  who interrupted whom, loudness, and the mutes, which are TRACK-time spans. None of it may
 *  move when silence is inserted. Numbers rounded to the millisecond. */
const POSITIONS = new Set(["seqTime", "srcStart", "srcEnd", "compTime", "compTimeEnd", "spreads"]);
const clockFree = (data: Record<string, unknown>): string =>
  JSON.stringify(Object.fromEntries(Object.entries(data).filter(([k]) => !POSITIONS.has(k))), (_k, v) => (typeof v === "number" ? Math.round(v * 1000) / 1000 : v));
function findings(shift: number): Finding[] {
  const { project, doc } = build(shift);
  PROJECT = project;
  const issues = [...runRule(tauCrosstalkRule, doc, { tracks: TRACKS }), ...runRule(tauContinuerRule, doc, { tracks: TRACKS }), ...computeTightSeams(lintInputs({ doc, tracks: TRACKS }))];
  return issues
    .map((i) => {
      const d = i.data as { srcStart: number; srcEnd: number; compTime?: number; seqTime?: number; spreads?: { first: string; second: string; d: number }[] };
      return { rule: i.rule, seq0: d.srcStart, seq1: d.srcEnd, comp: (d.compTime ?? d.seqTime)!, spreads: (d.spreads ?? []).map((s) => ({ first: s.first, second: s.second, d: s.d })), rest: clockFree(i.data as Record<string, unknown>) };
    })
    .sort((a, b) => a.seq0 - b.seq0 || a.rule.localeCompare(b.rule));
}

describe("clocks pulled apart: findings do not change", () => {
  const base = findings(0);
  const moved = findings(SHIFT);

  it("the fixture produces findings to compare (crosstalk and a tight seam)", () => {
    expect(base.map((f) => f.rule)).toContain("tau-crosstalk");
    expect(base.map((f) => f.rule)).toContain("tau-tight-seam");
  });

  it("same rules fire, at sequence positions exactly SHIFT later", () => {
    expect(moved.map((f) => f.rule)).toEqual(base.map((f) => f.rule));
    moved.forEach((f, i) => {
      expect(f.seq0).toBeCloseTo(base[i].seq0 + SHIFT, 6);
      expect(f.seq1).toBeCloseTo(base[i].seq1 + SHIFT, 6);
    });
  });

  it("same composition time (the composition plays the same audio)", () => {
    // tau-tight-seam is a SEQUENCE-scope rule: it files `seqTime`, a sequence time, so it
    // moves with the shift. The composition-scope rules must not move at all.
    moved.forEach((f, i) => expect(f.comp).toBeCloseTo(base[i].comp + (f.rule === "tau-tight-seam" ? SHIFT : 0), 6));
  });

  it("everything else on the finding is unchanged — turn, speakers, loudness, track-time mutes", () => {
    moved.forEach((f, i) => expect(f.rest).toEqual(base[i].rest));
  });

  it("same priced spreads, to the millisecond", () => {
    moved.forEach((f, i) => {
      expect(f.spreads.map((s) => `${s.first}→${s.second}`)).toEqual(base[i].spreads.map((s) => `${s.first}→${s.second}`));
      f.spreads.forEach((s, k) => expect(s.d).toBeCloseTo(base[i].spreads[k].d, 3));
    });
  });

  it("the spread planner lands the same nudge, SHIFT later", () => {
    const plan = (shift: number) => {
      const { project } = build(shift);
      PROJECT = project;
      return spreadPlanner(project).plan({ first: "xa", second: "xb", s0: asSeq(11 + shift), s1: asSeq(13 + shift)});
    };
    const a = plan(0);
    const b = plan(SHIFT);
    expect(b.d).toBeCloseTo(a.d, 6);
    expect(b.pFirst).toBeCloseTo(a.pFirst + SHIFT, 6);
    expect(b.pSecond).toBeCloseTo(a.pSecond + SHIFT, 6);
  });
});
