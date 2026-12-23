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
import { tauFillerRule } from "../lib/lint/rules/tau-filler.js";
import type { DescriptDocument, Tau } from "../lib/types.js";
import { clipsOf, FIXTURES, LENGTH } from "./edit-table-fixtures.js";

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
];

describe("a defect in a clip nobody hears is not a finding", () => {
  it.each(CASES.map((c) => [c.rule.name, c] as const))("%s", (_name, c) => {
    expect({ plays: findings(c, "plays"), struck: findings(c, "struck"), muted: findings(c, "muted") }).toEqual({ plays: 1, struck: 0, muted: 0 });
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
