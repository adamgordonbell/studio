/**
 * tau-cut-sound.test.ts — the general "this cut slices a sound" check.
 *
 * A row exists because the AUDIO at a clip's kept edge is above a limit; the word labels then
 * say what was sliced (the clip's own speaker off a tile boundary, two touching words, the other
 * speaker's word) and whether moving this one edge lands it in quiet with no word gained or lost.
 *
 * The project is hand-built (resolveProject mocked) with identity track clocks, so sequence
 * seconds are track seconds; the labels are written to a temporary folder.
 */

import { describe, it, expect, vi, beforeAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ResolvedProject, Tau, DescriptDocument } from "../lib/types.js";
import type { TrackEnergy } from "../lib/audio/resolve-energy.js";
import { asTrackName } from "../lib/id-types";
import { runRule } from "../lib/lint/inputs.js";

const HZ = 100;
const LEN = 30; // s
const QUIET = 0.0001; // -80 dB
const LOUD = 0.3; // about -10 dB

const mkTrack = (ref: string, speakerId: string): ResolvedProject["tracks"][number] =>
  ({
    scene: { id: `scene-${ref}`, name: ref, timeline: { superTau: { taus: [{ id: `st-${ref}`, audioSegment: { mediaRefId: ref, offset: 0, duration: LEN } }] } } },
    mediaRef: { id: ref, name: ref },
    formattedWords: [{ bare: "x", startTime: 0, endTime: 1, speaker: { speakerId } }],
  }) as unknown as ResolvedProject["tracks"][number];
const adamT = mkTrack("srcA", "sA");
const donT = mkTrack("srcD", "sD");
const PROJECT = {
  tracks: [adamT, donT],
  sequences: [{ mediaRef: { id: "SEQ" }, tracks: [adamT, donT] }],
  voiceMap: { byId: new Map([["sA", "adam"], ["sD", "don"]]) },
} as unknown as ResolvedProject;

vi.mock("../lib/doc-helpers.js", async (orig) => ({
  ...(await orig<typeof import("../lib/doc-helpers.js")>()),
  resolveProject: () => PROJECT,
}));
// The spread planner reads a real project's scenes and label files; here it has no spread to
// offer (its own tests cover planning), so the "other speaker" row is judged without one.
vi.mock("../lib/spread-edits.js", async (orig) => {
  const real = await orig<typeof import("../lib/spread-edits.js")>();
  return { ...real, spreadPlanner: () => ({ plan: () => { throw new real.SpreadRefusal("no spread in this fixture"); }, ctx: () => { throw new Error("unused"); } }) };
});
const { tauCutSoundRule } = await import("../lib/lint/rules/tau-cut-sound.js");

type W = [string, number, number];
/** A track that is LOUD over each word and QUIET elsewhere. */
function energy(name: string, words: W[]): TrackEnergy {
  const rms = new Float64Array(LEN * HZ).fill(QUIET);
  for (const [, a, b] of words) for (let i = Math.round(a * HZ); i < Math.round(b * HZ); i++) rms[i] = LOUD;
  return { speakerId: name, name: asTrackName(name), rms, hz: HZ, threshold: 0.01, words: [] };
}
const ADAM: W[] = [["bonkers", 4.0, 5.0], ["like", 5.1, 5.6], ["a", 10, 11], ["b", 11, 12], ["hello", 15.05, 16.0], ["it", 24.0, 24.3], ["it", 24.3, 24.6]];
const DON: W[] = [["yeah", 14.6, 15.3]];

const clip = (id: string, offset: number, end: number, text: string): Tau =>
  ({ id, text: { string: text }, audioSegment: { mediaRefId: "SEQ", offset, duration: end - offset } }) as unknown as Tau;
const DOC = {
  compositions: [
    {
      name: "cut",
      timeline: {
        superTau: {
          taus: [
            clip("off-tile", 3.5, 5.2, "gone the bonkers."), // ends 100 ms into the removed "like"
            clip("touching", 9.5, 11.0, "a"), // ends on the tile boundary between "a" and "b"
            clip("bleed", 15.0, 16.2, "hello"), // starts clean on adam, inside don's "yeah"
            clip("clean", 20, 21, "x"),
            clip("repeat", 24.3, 24.9, "it works"), // starts on the SECOND of two back-to-back "it"s
          ],
        },
      },
    },
  ],
} as unknown as DescriptDocument;

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cut-sound-"));
  const write = (name: string, ws: W[]) => fs.writeFileSync(path.join(dir, `${name}.labels.json`), JSON.stringify({ labels: ws.map(([w, start, end]) => ({ kind: "word", w, start, end })) }));
  write("adam", ADAM);
  write("don", DON);
});

const run = () =>
  runRule(tauCutSoundRule, DOC, { tracks: [energy("adam", ADAM), energy("don", DON)], labelsDir: dir }).map((i) => {
    const d = i.data;
    return { clip: d.tauId, edge: d.kind, speaker: d.speaker, what: d.category, move: d.moveEdge };
  });

describe("tau-cut-sound", () => {
  it("reports every cut that lands on sound, and nothing else", () => {
    expect(run().map((r) => `${r.clip} ${r.edge}`).sort()).toEqual(["bleed start", "off-tile end", "repeat start", "touching end"]);
  });

  it("a cut inside the removed neighbour's word tile moves in to the quiet before it, keeping the clip's own word", () => {
    const r = run().find((x) => x.clip === "off-tile")!;
    expect(r).toMatchObject({ speaker: "adam", what: "own-off-tile" });
    expect(r.move).toMatchObject({ tauId: "off-tile", edge: "end" });
    expect(r.move!.toSrcTime).toBeGreaterThan(5.0); // "bonkers" (ends 5.0) stays whole
    expect(r.move!.toSrcTime).toBeLessThanOrEqual(5.12); // and the edge is out of "like" (starts 5.1)
  });

  it("two words spoken with no gap: reported, with no move on offer", () => {
    const r = run().find((x) => x.clip === "touching")!;
    expect(r).toMatchObject({ speaker: "adam", what: "own-touching" });
    expect(r.move).toBeUndefined();
  });

  it("a repeated word: the clip's own is the nearer one, so no move out through the first", () => {
    const r = run().find((x) => x.clip === "repeat")!;
    expect(r).toMatchObject({ speaker: "adam", what: "own-touching" });
    expect(r.move).toBeUndefined(); // 0.3 s out is quiet, but it would play the first "it"
  });

  it("the other speaker's word at a cut that is clean on the clip's speaker: theirs, and no move of this edge", () => {
    const r = run().find((x) => x.clip === "bleed")!;
    expect(r).toMatchObject({ speaker: "don", what: "other-word", edge: "start" });
    expect(r.move).toBeUndefined();
  });
});
