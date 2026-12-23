/**
 * heard-clips.test.ts — a finding about how a composition sounds is about a clip the listener
 * hears. Each rule is given the defect it looks for in a clip that plays, then in the same clip
 * struck through and in the same clip at gain 0, where nobody can hear it.
 *
 * The composition is `plain` in edit-table-fixtures.ts: four clips of one sequence, playing
 * 0–5, 5–10, 10–13 and 15–20 s of it. The defect is in the first unless the case says otherwise.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { trackMeta, type TrackEnergy } from "../lib/audio/resolve-energy.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { isHeard } from "../lib/heard.js";
import { runRule, type Rule } from "../lib/lint/index.js";
import type { LintSources } from "../lib/lint/inputs.js";
import { tauCrosstalkRule } from "../lib/lint/rules/tau-crosstalk.js";
import { tauCutSoundRule } from "../lib/lint/rules/tau-cut-sound.js";
import { tauFillerRule } from "../lib/lint/rules/tau-filler.js";
import { tauOverhangRule } from "../lib/lint/rules/tau-overhang.js";
import { tauSilenceRule } from "../lib/lint/rules/tau-silence.js";
import { tauSuspectGapRule } from "../lib/lint/rules/tau-suspect-gap.js";
import { tauSuspectSeamRule } from "../lib/lint/rules/tau-suspect-seam.js";
import { tauTrimCandidateRule } from "../lib/lint/rules/tau-trim-candidate.js";
import type { DescriptDocument, Tau } from "../lib/types.js";
import { clipsOf, FIXTURES, LENGTH, SEQ } from "./edit-table-fixtures.js";

const HZ = 100;
type Span = [number, number];
type How = "plays" | "struck" | "muted";

/** Loud over the spans, near silence elsewhere. */
function level(spans: Span[]): Float64Array {
  const rms = new Float64Array(LENGTH * HZ).fill(0.0001);
  for (const [a, b] of spans) rms.fill(0.3, Math.round(a * HZ), Math.round(b * HZ));
  return rms;
}
/** The two speakers' audio, each loud where the case says. */
function tracks(doc: DescriptDocument, host: Span[], guest: Span[]): TrackEnergy[] {
  const p = resolveProject(structuredClone(doc));
  return p.tracks.map((t, i) => ({ ...trackMeta(p, t, i)!, rms: level(i === 0 ? host : guest), hz: HZ, threshold: 0.01 }));
}
const words = (doc: DescriptDocument) => doc.mediaLibrary.mediaRefs.find((r) => r.id === SEQ)!.voiceover!.metadata!.alignment!;

const silence = (tau: Tau, how: How) => {
  if (how === "struck") tau.isBlocked = true;
  if (how === "muted") tau.audioSegment!.gain = 0;
};

let labels: string;
beforeAll(() => {
  labels = fs.mkdtempSync(path.join(os.tmpdir(), "heard-"));
  const tile = (kind: string, w: string, start: number, end: number) => ({ kind, w, start, end, startDb: 0, endDb: 0 });
  const write = (name: string, tiles: object[]) => fs.writeFileSync(path.join(labels, `${name}.labels.json`), JSON.stringify({ labels: tiles }));
  write("host", [tile("silence", "", 0, 1.2), tile("word", "um", 1.2, 1.8), tile("silence", "", 1.8, 19), tile("word", "oscar", 19, 20)]);
  write("guest", [tile("silence", "", 0, 19), tile("word", "tango", 19, 20)]);
  fs.writeFileSync(path.join(labels, "trim-candidates-a.json"), JSON.stringify({ candidates: [{ text: "bravo", srcStart: 1.2, srcEnd: 1.8 }] }));
});
afterAll(() => fs.rmSync(labels, { recursive: true }));

interface Case {
  rule: Rule;
  /** which clip holds the defect */
  clip?: number;
  /** what makes it: a change to the document, or the sources the rule reads */
  defect?: (doc: DescriptDocument) => void;
  sources?: (doc: DescriptDocument) => Omit<LintSources, "doc">;
}

/** How many findings the rule makes with the clip playing, struck or muted. */
function findings({ rule, clip = 0, defect, sources }: Case, how: How): number {
  const doc = FIXTURES.plain();
  defect?.(doc);
  silence(clipsOf(doc)[clip], how);
  return runRule(rule, doc, sources?.(doc) ?? {}).length;
}

const CASES: Case[] = [
  { rule: tauFillerRule as Rule, sources: (doc) => ({ tracks: tracks(doc, [[1.2, 1.8]], []), labelsDir: labels }) },
  // both talk from 1 to 2 s
  { rule: tauCrosstalkRule as Rule, sources: (doc) => ({ tracks: tracks(doc, [[0, 5]], [[1, 2]]) }) },
  // the words at 1, 2 and 3 s are gone, and the audio plays on
  { rule: tauSuspectGapRule as Rule, defect: (doc) => void words(doc).splice(1, 3) },
  // the clip's last word runs on to 9 s
  { rule: tauOverhangRule as Rule, defect: (doc) => void (words(doc).splice(2, 3), (words(doc)[1].endTime = 9)) },
  { rule: tauTrimCandidateRule as Rule, sources: () => ({ labelsDir: labels }) },
  // quiet from 1.5 to 4 s
  { rule: tauSilenceRule as Rule, defect: (doc) => void words(doc).splice(1, 3), sources: () => ({ mix: new Map([[SEQ, { rms: level([[0, 1.5], [4, LENGTH]]), hz: HZ }]]) }) },
  // the third clip ends, and the fourth starts, on the host's voice
  { rule: tauSuspectSeamRule as Rule, clip: 2, sources: (doc) => ({ tracks: tracks(doc, [[12.8, 13], [15, 15.2]], []) }) },
  { rule: tauSuspectSeamRule as Rule, clip: 3, sources: (doc) => ({ tracks: tracks(doc, [[12.8, 13], [15, 15.2]], []) }) },
  { rule: tauCutSoundRule as Rule, clip: 2, sources: (doc) => ({ tracks: tracks(doc, [[12.8, 13.2]], []), labelsDir: labels }) },
];

describe("a defect in a clip nobody hears is not a finding", () => {
  it.each(CASES.map((c) => [c.rule.name, c] as const))("%s", (_name, c) => {
    expect({ plays: findings(c, "plays"), struck: findings(c, "struck"), muted: findings(c, "muted") }).toEqual({ plays: 1, struck: 0, muted: 0 });
  });
});

// The app leaves a struck clip out, time and all, so what is either side of it plays back to back.
describe("a strike is a cut", () => {
  /** `plain` with one clip struck; the second and third run on from the one before. */
  const strike = (clip: number): DescriptDocument => {
    const doc = FIXTURES.plain();
    clipsOf(doc)[clip].isBlocked = true;
    return doc;
  };

  it("tau-suspect-seam: the join over it is heard, and no edge is offered into it", () => {
    const doc = strike(2); // 10–13 s, between 5–10 and 15–20
    const [seam, ...rest] = runRule(tauSuspectSeamRule, doc, { tracks: tracks(doc, [[9.8, 10], [15, 15.2]], []) });
    expect(rest).toEqual([]);
    expect(seam.data).toMatchObject({ gap: 5, srcStart: 10, srcEnd: 15, usableNotch: true });
    expect(seam.data.moveEdge).toBeUndefined();
  });

  it("tau-cut-sound: an edge beside it that lands on sound is heard, and closing the seam is not offered", () => {
    const doc = strike(1); // 5–10 s
    const rows = runRule(tauCutSoundRule, doc, { tracks: tracks(doc, [[4.8, 5.2]], []), labelsDir: labels });
    expect(rows.map((r) => [r.data.tauId, r.data.kind])).toEqual([["cut-1", "end"]]);
    expect(rows[0].data.seamGap).toBeUndefined();
    // the quiet 0.2 s further on is inside the struck clip: only the way in is offered
    expect(rows[0].data.moveEdge?.toSrcTime).toBeLessThan(5);
  });

  it("tau-trim-candidate: found in the clip that plays it, not in a struck copy before it", () => {
    const doc = strike(0);
    const copy = { ...structuredClone(clipsOf(doc)[0]), id: "again", isBlocked: false };
    clipsOf(doc).push(copy);
    expect(runRule(tauTrimCandidateRule, doc, { labelsDir: labels }).map((r) => r.data.compTime)).toEqual([expect.closeTo(18 + 1.5, 6)]);
  });
});

describe("isHeard", () => {
  const clip = { audioSegment: { mediaRefId: "r" } };
  it.each<[string, Parameters<typeof isHeard>[0], boolean]>([
    ["a clip of a recording, no gain stored", clip, true],
    ["turned down", { audioSegment: { mediaRefId: "r", gain: 0.1 } }, true],
    ["gain 0", { audioSegment: { mediaRefId: "r", gain: 0 } }, false],
    ["struck", { ...clip, isBlocked: true }, false],
    ["a silence", { audioSegment: { gain: 1 } }, false],
    ["text with no recording", {}, false],
  ])("%s", (_name, tau, heard) => expect(isHeard(tau)).toBe(heard));
});
