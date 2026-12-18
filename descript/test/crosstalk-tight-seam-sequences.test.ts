/**
 * crosstalk-tight-seam-sequences.test.ts — tau-crosstalk / tau-continuer / tau-tight-seam
 * compare only tracks of ONE sequence (trackNamesByRef, lib/audio/track-clock.ts).
 *
 * ep125 draft6 plays from two sequences — interview (two tracks) and solo narration — each
 * on its own clock. tau-crosstalk required EVERY track voiced, so real interview crosstalk
 * (narrator silent at those seconds on HIS clock) never surfaced, and the rows it did make
 * needed the narrator "voiced" at an interview time. tau-tight-seam returned [] for any
 * track count but 2. Same family as b6e4e64 (tau-energy-cut) and 1c5eaf6 (remove-fillers).
 *
 * Hand-built ResolvedProject (resolveProject mocked), identity track clocks, so all three
 * tracks' seconds coincide exactly — the worst case. Track names have no .labels file, so
 * the spread planner runs label-free (as on any project without labels).
 */

import { describe, it, expect, vi } from "vitest";
import type { ResolvedProject, Tau, DescriptDocument } from "../lib/types.js";
import type { TrackEnergy } from "../lib/audio/resolve-energy.js";
import { trackWords } from "../lib/audio/resolve-energy.js";
import { asTrackName } from "../lib/id-types";
import { lintInputs, runRule } from "../lib/lint/inputs.js";

const HZ = 100;
const LEN = 40;
const QUIET = 0.0001;
const LOUD = 0.3;

// Speech spans per track (source seconds). Interview: xa and xb talk over each other 11–13
// (real crosstalk, several words each); a tight turn at 26 (xa ends 26.0, xb starts 26.15).
// All three are loud 2–6 on their own clocks (the narration clips' seconds): unrelated audio.
const SPANS: Record<string, [number, number][]> = {
  xa: [[2, 6], [11, 13], [25, 26]],
  xb: [[2, 6], [11, 13], [26.15, 27.5]],
  "xa narration": [[2, 6]],
};
const wordsOf = (spans: [number, number][]) => {
  const out: { t: number; e: number }[] = [];
  for (const [a, b] of spans) for (let t = a; t < b - 1e-9; t += 0.5) out.push({ t, e: Math.min(b, t + 0.45) });
  return out.sort((x, y) => x.t - y.t);
};
const SPK: Record<string, string> = { sA: "xa", sB: "xb", sN: "xa narration" };

const mkTrack = (ref: string, speakerId: string): ResolvedProject["tracks"][number] =>
  ({
    scene: { id: `scene-${ref}`, name: ref, timeline: { superTau: { taus: [{ id: `st-${ref}`, audioSegment: { mediaRefId: ref, offset: 0, duration: LEN } }] } } },
    mediaRef: { id: ref, name: ref },
    formattedWords: wordsOf(SPANS[SPK[speakerId]]).map((w) => ({ bare: "w", startTime: w.t, endTime: w.e, speaker: { speakerId } })),
  }) as unknown as ResolvedProject["tracks"][number];

const aT = mkTrack("srcA", "sA");
const bT = mkTrack("srcB", "sB");
const nT = mkTrack("srcN", "sN");
const TWO_SEQ = {
  tracks: [aT, bT, nT],
  sequences: [
    { mediaRef: { id: "INT" }, tracks: [aT, bT] },
    { mediaRef: { id: "NAR" }, tracks: [nT] },
  ],
  voiceMap: { byId: new Map([["sA", "xa"], ["sB", "xb"], ["sN", "xa narration"]]) },
  compositions: [],
  // labels are per project (.labels/<projectId>/); no folder exists for this id, so the
  // spread planner runs label-free
  doc: { projectId: "test-two-sequences" },
  mediaRefById: new Map(),
  sequenceWordsById: new Map(),
} as unknown as ResolvedProject;
let PROJECT: ResolvedProject = TWO_SEQ;

vi.mock("../lib/doc-helpers.js", async (orig) => ({
  ...(await orig<typeof import("../lib/doc-helpers.js")>()),
  resolveProject: () => PROJECT,
}));
const { tauCrosstalkRule, tauContinuerRule } = await import("../lib/lint/rules/tau-crosstalk.js");
const { computeTightSeams } = await import("../lib/lint/rules/tau-tight-seam.js");

/** LOUD over each span, one word per 0.5s inside it, QUIET elsewhere. */
function energy(name: string): TrackEnergy {
  const rms = new Float64Array(LEN * HZ).fill(QUIET);
  for (const [a, b] of SPANS[name]) for (let i = Math.round(a * HZ); i < Math.round(b * HZ); i++) rms[i] = LOUD;
  return { speakerId: name, name: asTrackName(name), rms, hz: HZ, threshold: 0.01, words: trackWords(wordsOf(SPANS[name]).map((w) => ({ ...w, w: "w" }))) };
}

const clip = (ref: string, offset: number, duration: number): Tau =>
  ({ id: `${ref}@${offset}`, audioSegment: { mediaRefId: ref, offset, duration } }) as unknown as Tau;
// Narration clips [0,4) [4,8); interview clips [10,15) [15,20) [25,30).
const DOC = {
  compositions: [{ name: "draft6", timeline: { superTau: { taus: [clip("NAR", 0, 4), clip("NAR", 4, 4), clip("INT", 10, 5), clip("INT", 15, 5), clip("INT", 25, 5)] } } }],
} as unknown as DescriptDocument;

const xa = energy("xa");
const xb = energy("xb");
const xn = energy("xa narration");

const rows = (tracks: TrackEnergy[]) =>
  [...runRule(tauCrosstalkRule, DOC, { tracks }), ...runRule(tauContinuerRule, DOC, { tracks })].map((i) => {
    const d = i.data as { compTime: number; mutes: { speaker: string }[] };
    return { rule: i.rule, t: Math.round(d.compTime), mutes: d.mutes.map((m) => m.speaker) };
  });

describe("tau-crosstalk — two sequences, same seconds", () => {
  it("finds the interview crosstalk the narration track used to veto, with interview-only mutes", () => {
    const r = rows([xa, xb, xn]);
    // INT@10 sits at comp 8, so source 11 → comp 9.
    expect(r.filter((x) => x.rule === "tau-crosstalk").map((x) => x.t)).toEqual([9]);
    for (const x of r) expect(x.mutes.sort()).toEqual(["xa", "xb"]);
  });

  it("never flags a narration clip (a solo sequence can't talk over itself)", () => {
    // all three loud 2–6: the old every-track scan flagged comp 2–6 as crosstalk.
    expect(rows([xa, xb, xn]).filter((x) => x.t < 8)).toEqual([]);
  });

  it("single sequence: every clip is scanned against both tracks, as before", () => {
    PROJECT = { ...TWO_SEQ, tracks: [aT, bT], sequences: [{ mediaRef: { id: "INT" }, tracks: [aT, bT] }] } as unknown as ResolvedProject;
    const one = { compositions: [{ name: "c", timeline: { superTau: { taus: [clip("INT", 0, 4), clip("INT", 4, 4), clip("INT", 10, 5), clip("INT", 15, 5), clip("INT", 25, 5)] } } }] } as unknown as DescriptDocument;
    const r = runRule(tauCrosstalkRule, one, { tracks: [xa, xb] }).map((i) => (i.data as { srcStart: number }).srcStart);
    PROJECT = TWO_SEQ;
    // 2–6 and 11–13 both surface; nothing is scoped away. 2–6 runs across two clips that
    // are contiguous in the source (0–4, 4–8): it is one overlap, so one row, not one per clip.
    expect(r.map(Math.round).sort((a, b) => a - b)).toEqual([2, 11]);
  });
});

describe("tau-tight-seam — three tracks, two sequences", () => {
  it("runs per two-track sequence instead of returning [] for three tracks", () => {
    const seams = computeTightSeams(lintInputs({ doc: DOC, tracks: [xa, xb, xn] }));
    // xa's last word ends 25.95, xb starts 26.15: a 0.20s seam.
    expect(seams.map((i) => [i.location, (i.data as { seqTime: number }).seqTime])).toEqual([["sequence tracks xa+xb", 25.95]]);
    // …and it is exactly what the two interview tracks alone produce.
    expect(JSON.stringify(seams)).toBe(JSON.stringify(computeTightSeams(lintInputs({ doc: DOC, tracks: [xa, xb] }))));
  });

  it("two tracks (single sequence): the one pass, never scoped away", () => {
    // tracks.length === 2 takes the old path regardless of how sequences map refs.
    PROJECT = { ...TWO_SEQ, sequences: [] } as unknown as ResolvedProject;
    const r = computeTightSeams(lintInputs({ doc: DOC, tracks: [xa, xb] }));
    PROJECT = TWO_SEQ;
    expect(r.map((i) => (i.data as { seqTime: number }).seqTime)).toEqual([25.95]);
  });

  it("a planner FAILURE keeps the seam as a manual row (only a refusal drops a direction)", () => {
    // No project id → the label lookup throws. Before SpreadRefusal that throw read as
    // "wrong direction" for both, and the seam vanished from FST with no trace.
    PROJECT = { ...TWO_SEQ, doc: {} } as unknown as ResolvedProject;
    const r = computeSpreadless();
    PROJECT = TWO_SEQ;
    expect(r.map((i) => (i.data as { seqTime: number }).seqTime)).toEqual([25.95]);
    const d = r[0].data as { spreads: unknown[]; blocked?: string };
    expect(d.spreads).toEqual([]);
    expect(d.blocked).toMatch(/spread planner failed \(labelsDirFor: no project id/);
    expect(r[0].message).toMatch(/resolve manually/);
  });
});

const computeSpreadless = () => computeTightSeams(lintInputs({ doc: DOC, tracks: [xa, xb] }));
