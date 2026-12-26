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

import { tilesTo, tilingTo } from "./tiling-fixture.js";
import { describe, it, expect, vi, beforeAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ResolvedProject, Tau, DescriptDocument } from "../lib/types.js";
import type { TrackEnergy } from "../lib/audio/resolve-energy.js";
import { asTrackName } from "../lib/id-types";
import { runRule } from "../lib/lint/inputs.js";
import { trackWords } from "../lib/audio/resolve-energy.js";
import { asTrack } from "../lib/clock-types.js";
import { roughJoinLines, roughJoins } from "../lib/lint/rough-joins.js";
import { joinCuts, reasons } from "../lib/fst/cut-rows.js";
import type { LintRow } from "../lib/fst/routes.js";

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
// don's track plays nothing from 2.8 to 6.5 s (a muted stretch, as a redact leaves): a track with
// no scene across an edge move is quiet there, not a wall
(donT.scene.timeline!.superTau!.taus as unknown) = [
  { id: "st-srcD-a", audioSegment: { mediaRefId: "srcD", offset: 0, duration: 2.8 } },
  { id: "st-srcD-m", audioSegment: { mediaRefId: "srcD", offset: 2.8, duration: 3.7, gain: 0 } },
  { id: "st-srcD-b", audioSegment: { mediaRefId: "srcD", offset: 6.5, duration: LEN - 6.5 } },
];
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
const { tauCutSoundRule, grazesKeptWord } = await import("../lib/lint/rules/tau-cut-sound.js");
const { tauSuspectSeamRule } = await import("../lib/lint/rules/tau-suspect-seam.js");

type W = [string, number, number];
const SOFT = 0.008; // about -42 dB: under the track's floor (0.01), not yet quiet (-45 dB)
/** A track that is LOUD over each word, SOFT over each `soft` span and QUIET elsewhere;
 *  `aligned` are its alignment words (the rule's `tr.words`). */
function energy(name: string, words: W[], soft: [number, number][] = [], aligned: W[] = []): TrackEnergy {
  const rms = new Float64Array(LEN * HZ).fill(QUIET);
  for (const [a, b] of soft) for (let i = Math.round(a * HZ); i < Math.round(b * HZ); i++) rms[i] = SOFT;
  for (const [, a, b] of words) for (let i = Math.round(a * HZ); i < Math.round(b * HZ); i++) rms[i] = LOUD;
  return { speakerId: name === "adam" ? "sA" : "sD", name: asTrackName(name), rms, hz: HZ, threshold: 0.01, words: trackWords(aligned.map(([w, t, e]) => ({ w, t, e }))) };
}
const ADAM: W[] = [["dip", 1.0, 1.5], ["bonkers", 4.0, 5.0], ["like", 5.1, 5.6], ["a", 10, 11], ["b", 11, 12], ["hello", 15.05, 16.0], ["graze", 7.0, 7.5], ["it", 24.0, 24.3], ["it", 24.3, 24.6], ["seam", 27.0, 27.8]];
const ADAM_SOFT: [number, number][] = [[1.5, 2.5]]; // "dip" trails off above the quiet line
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
            clip("dip", 0.5, 1.4, "the dip"), // ends 100 ms before the end of its own "dip", which trails off soft
            clip("off-tile", 3.5, 5.2, "gone the bonkers."), // ends 100 ms into the removed "like"
            clip("graze", 6.6, 7.46, "the graze"), // ends 40 ms before the end of its own "graze": the word's own ending
            clip("touching", 9.5, 11.0, "a"), // ends on the tile boundary between "a" and "b"
            clip("bleed", 15.0, 16.2, "'Hello"), // starts clean on adam, inside don's "yeah" (the text's quote is no part of the word)
            clip("clean", 20, 21, "x"),
            clip("repeat", 24.3, 24.9, "it works"), // starts on the SECOND of two back-to-back "it"s
            clip("seam", 26.9, 27.5, "the seam"), // ends inside its own "seam", 0.4 s before the next clip
            clip("after", 27.9, 28.5, "x"),
          ],
        },
      },
    },
  ],
} as unknown as DescriptDocument;

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "cut-sound-"));
  const write = (name: string, ws: W[]) => fs.writeFileSync(path.join(dir, `${name}.labels.json`), JSON.stringify({ labels: tilesTo(LEN, ...ws.map(([w, start, end]) => ({ kind: "word", w, start, end }))) }));
  write("adam", ADAM);
  write("don", DON);
});

/** `donLoud`: extra sound on don's track (audio only, no tile): crosstalk near a cut */
const run = (donAligned: W[] = [], adamAligned: W[] = [], donLoud: W[] = []) =>
  runRule(tauCutSoundRule, DOC, { tracks: [energy("adam", ADAM, ADAM_SOFT, adamAligned), energy("don", [...DON, ...donLoud], [], donAligned)], labelsDir: dir }).map((i) => {
    const d = i.data;
    return { clip: d.tauId, edge: d.kind, speaker: d.speaker, what: d.category, move: d.moveEdge, mutes: d.mutes, redact: d.redact, seamGap: d.seamGap, seamEdge: d.seamEdge, seamFrom: d.seamFrom, seamTo: d.seamTo, seamWords: d.seamWords, refused: d.refused };
  });

describe("tau-cut-sound", () => {
  it("reports every cut that lands on sound, and nothing else", () => {
    // "graze", "touching" and "repeat" only graze the word the clip keeps: below
    expect(run().map((r) => `${r.clip} ${r.edge}`).sort()).toEqual(["bleed start", "dip end", "off-tile end", "seam end"]);
  });

  it("a cut that only grazes the clip's own kept edge word is not raised; deeper into it, it is", () => {
    // on the boundary between touching words ("a"|"b", the second "it"), or 40 ms inside the end
    // of "graze": the word's own ending or start, nothing sliced
    const rows = run();
    for (const c of ["touching", "repeat", "graze"]) expect(rows.find((x) => x.clip === c)).toBeUndefined();
    // 100 ms before the end of its own "dip": that takes a piece off the word
    expect(rows.find((x) => x.clip === "dip")).toMatchObject({ what: "own-off-tile" });
    // the removed neighbour's word at the cut ("like") is still a slice
    expect(rows.find((x) => x.clip === "off-tile")).toMatchObject({ what: "own-off-tile" });
  });

  it("…unless the other track sounds within reach of the cut: crosstalk at the seam keeps the row", () => {
    const rows = run([], [], [["", 11.1, 11.3], ["", 7.6, 7.7]]);
    expect(rows.find((x) => x.clip === "touching")).toMatchObject({ speaker: "adam", what: "own-touching" });
    expect(rows.find((x) => x.clip === "graze")).toMatchObject({ speaker: "adam", what: "own-off-tile" });
    // 0.4 s away is out of reach
    expect(run([], [], [["", 11.4, 11.6]]).find((x) => x.clip === "touching")).toBeUndefined();
  });

  it("grazesKeptWord: the clip's own edge word, at most GRAZE in from its removed-side edge", () => {
    const T = tilingTo(20, ["word", 10, 11, "a"], ["word", 11, 12, "b"]);
    const grazes = (t: number, edge: "start" | "end", tok: string) => grazesKeptWord(T, asTrack(t), edge, tok);
    expect(grazes(11.0, "end", "a")).toBe(true); // on the boundary: the clip's side is "a"
    expect(grazes(10.96, "end", "a")).toBe(true); // 40 ms in
    expect(grazes(10.9, "end", "a")).toBe(false); // 100 ms in: a piece of the word goes
    expect(grazes(11.02, "end", "a")).toBe(false); // inside "b", the removed neighbour
    expect(grazes(11.0, "start", "b")).toBe(true);
    expect(grazes(11.0, "start", "x")).toBe(false); // not the clip's edge word
  });

  it("a cut inside the removed neighbour's word tile moves in to the quiet before it, keeping the clip's own word", () => {
    const r = run().find((x) => x.clip === "off-tile")!;
    expect(r).toMatchObject({ speaker: "adam", what: "own-off-tile" });
    expect(r.move).toMatchObject({ tauId: "off-tile", edge: "end" });
    expect(r.move!.toSrcTime).toBeGreaterThan(5.0); // "bonkers" (ends 5.0) stays whole
    expect(r.move!.toSrcTime).toBeLessThanOrEqual(5.12); // and the edge is out of "like" (starts 5.1)
  });

  // the touching-word cases below carry crosstalk (don, just past the cut), which keeps their rows
  const XT: W[] = [["", 11.1, 11.3], ["", 24.45, 24.55]];

  it("two words spoken with no gap: reported, with no move on offer", () => {
    const r = run([], [], XT).find((x) => x.clip === "touching")!;
    expect(r).toMatchObject({ speaker: "adam", what: "own-touching" });
    expect(r.move).toBeUndefined();
  });

  it("a row with no fix says why each candidate was refused; a row with its fix says nothing", () => {
    const touching = run([], [], XT).find((x) => x.clip === "touching")!;
    // between "a" and "b" (10–11, 11–12): moving out plays "b", moving in loses "a", and so on
    expect(touching.refused?.move?.length).toBeGreaterThan(0);
    expect(touching.refused!.move!.every((m) => /^(no-quiet|no-dip|no-trough|in |out )/.test(m))).toBe(true);
    expect(run().find((x) => x.clip === "off-tile")!.refused).toBeUndefined();
    // the other speaker's word: the spread planner's refusal is the reason (here it never plans one)
    const bleed = run().find((x) => x.clip === "bleed")!;
    expect(bleed.refused).toEqual({ spread: "planner: no spread in this fixture" });
  });

  it("a repeated word: the clip's own is the nearer one, so no move out through the first", () => {
    const r = run([], [], XT).find((x) => x.clip === "repeat")!;
    expect(r).toMatchObject({ speaker: "adam", what: "own-touching" });
    expect(r.move).toBeUndefined(); // 0.3 s out is quiet, but it would play the first "it"
  });

  it("the other speaker's word at a cut that is clean on the clip's speaker: theirs, and no move of this edge", () => {
    const r = run().find((x) => x.clip === "bleed")!;
    expect(r).toMatchObject({ speaker: "don", what: "other-word", edge: "start" });
    expect(r.move).toBeUndefined();
  });

  it("…with no spread to place, a mute of their word on their own track (widened to the alignment word under the cut)", () => {
    expect(run().find((x) => x.clip === "bleed")).toMatchObject({ redact: true, mutes: [{ speaker: "don", s0: 14.6, s1: 15.3 }] });
    const wide = run([["yeah", 14.55, 15.3]]).find((x) => x.clip === "bleed")!;
    expect(wide.mutes).toEqual([{ speaker: "don", s0: 14.55, s1: 15.3 }]);
  });

  it("no mute over a word the sequence's text carries as theirs, unless the other microphone has it too", () => {
    const seq = PROJECT.sequences[0] as unknown as { formattedWords?: unknown[] };
    seq.formattedWords = [{ bare: "Yeah,", startTime: 14.6, endTime: 15.3, speaker: { speakerId: "sD" } }];
    try {
      const carried = run([["yeah", 14.6, 15.3]]).find((x) => x.clip === "bleed")!;
      expect(carried.what).toBe("other-word");
      expect(carried.mutes).toBeUndefined();
      expect(carried.redact).toBeUndefined();
      // the same word on adam's microphone within 0.3 s: don's is the duplicate the sequence keeps from there
      const twin = run([["yeah", 14.6, 15.3]], [["yeah", 14.7, 15.0]]).find((x) => x.clip === "bleed")!;
      expect(twin.mutes).toEqual([{ speaker: "don", s0: 14.6, s1: 15.3 }]);
    } finally {
      delete seq.formattedWords;
    }
  });

  it("the clip's own sound is never muted", () => {
    expect(run().filter((x) => x.what.startsWith("own")).every((x) => x.mutes === undefined && x.redact === undefined)).toBe(true);
  });

  it("a cut on a narrow seam to the next clip of the same recording is closable", () => {
    const r = run().find((x) => x.clip === "seam")!;
    expect(r).toMatchObject({ what: "own-off-tile", seamEdge: "end", seamFrom: 27.5, seamTo: 27.9 });
    expect(r.seamGap).toBeCloseTo(0.4, 6);
    expect(r.seamWords).toBeUndefined(); // only the rest of "seam", which the clip has
    expect(run().find((x) => x.clip === "off-tile")!.seamGap).toBeUndefined(); // 3.5 s from the next: a real removal
  });

  it("…and the offer names a removed word that closing it brings back", () => {
    const seq = PROJECT.sequences[0] as unknown as { formattedWords?: unknown[] };
    seq.formattedWords = [{ formatted: "seam", startTime: 27, endTime: 27.6 }, { formatted: "of,", startTime: 27.6, endTime: 27.8 }];
    try {
      expect(run().find((x) => x.clip === "seam")!.seamWords).toBe("of,");
    } finally {
      delete seq.formattedWords;
    }
  });

  it("no quiet spot in reach: the edge moves OUT to the dip under the track's floor, the word finishing", () => {
    const r = run().find((x) => x.clip === "dip")!;
    expect(r).toMatchObject({ speaker: "adam", what: "own-off-tile" });
    expect(r.move).toMatchObject({ tauId: "dip", edge: "end", why: "out to the dip 0.10 s past the cut" });
    expect(r.move!.toSrcTime).toBeCloseTo(1.5, 6);
  });
});

describe("a join with no breath whose edges are clean", () => {
  /** "like" up against "graze", the 1.4 s between them removed: each edge 20 ms clear of its word (quiet), or 200 ms inside "graze" */
  const doc = (start: number): DescriptDocument => ({ compositions: [{ name: "cut", timeline: { superTau: { taus: [clip("a", 5.08, 5.62, "like"), clip("b", start, 7.55, "graze"), clip("c", 20, 21, "x"), clip("d", 27.9, 28.5, "x")] } } }] }) as unknown as DescriptDocument;
  const heard = (start: number) => {
    const inputs = { tracks: [energy("adam", ADAM), energy("don", DON)], labelsDir: dir };
    return joinCuts([...runRule(tauSuspectSeamRule, doc(start), inputs), ...runRule(tauCutSoundRule, doc(start), inputs)].map((i) => ({ rule: i.rule, compTime: i.data.compTime }) as unknown as LintRow))
      .map((r) => reasons(r).map((x) => x.rule));
  };
  it("is the no-breath rule's alone, on a row of its own; with an edge inside a word it is one row for both", () => {
    expect(heard(6.98)).toEqual([["tau-suspect-seam"]]);
    expect(heard(7.2)).toEqual([["tau-cut-sound", "tau-suspect-seam"]]);
  });
});

describe("tau-cut-sound: tail shaves and troughs (what counts as a fit)", () => {
  // Hand-set levels on adam's track, sample by sample (HZ = 100): [from, to, amplitude]
  const levels = (spans: [number, number, number][]): Float64Array => {
    const rms = new Float64Array(LEN * HZ).fill(QUIET);
    for (const [a, b, v] of spans) for (let i = Math.round(a * HZ); i < Math.round(b * HZ); i++) rms[i] = v;
    return rms;
  };
  const DIP = 0.04; // about -28 dB: 18 dB under LOUD, above the track's floor (0.01) and the quiet line
  // "down" is tiled 17.0–17.4, but its sound ends at 17.33: the tile overruns the audio, and
  // "around" starts sounding at 17.37, 30 ms before its tile does. "one" and "two" touch, with a
  // dip between them only 18 dB under the words.
  const TILES: W[] = [["down", 17.0, 17.4], ["around", 17.4, 17.8], ["one", 19.0, 19.46], ["two", 19.46, 19.9]];
  const ADAM_LV = levels([[17.0, 17.33, LOUD], [17.37, 17.8, LOUD], [19.0, 19.45, LOUD], [19.45, 19.47, DIP], [19.47, 19.9, LOUD]]);
  const DOC2 = {
    compositions: [
      {
        name: "fit",
        timeline: {
          superTau: {
            taus: [
              clip("pad1", 0.5, 1.0, "x"),
              clip("pad2", 3.0, 3.5, "x"),
              clip("shave", 16.5, 17.4, "stones down"), // ends on the "down"|"around" tile boundary, in "around"'s sound
              clip("trough", 18.5, 19.4, "the one"), // ends 60 ms before the end of its own "one", in its sound
              clip("pad3", 25, 25.5, "x"),
            ],
          },
        },
      },
    ],
  } as unknown as DescriptDocument;
  let dir2: string;
  beforeAll(() => {
    dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "cut-sound-fit-"));
    const write = (name: string, ws: W[]) => fs.writeFileSync(path.join(dir2, `${name}.labels.json`), JSON.stringify({ labels: tilesTo(LEN, ...ws.map(([w, start, end]) => ({ kind: "word", w, start, end }))) }));
    write("adam", TILES);
    write("don", [["mhm", 28, 28.3]]); // a track with no tiles is not looked at
  });
  const run2 = (donLoud: W[] = []) => {
    const adam: TrackEnergy = { speakerId: "sA", name: asTrackName("adam"), rms: ADAM_LV, hz: HZ, threshold: 0.01, words: trackWords([]) };
    return runRule(tauCutSoundRule, DOC2, { tracks: [adam, energy("don", donLoud)], labelsDir: dir2 }).map((i) => i.data);
  };

  it("shaves: under SHAVE_MAX and under a third of the word", async () => {
    const { shaves, SHAVE_MAX } = await import("../lib/lint/rules/tau-cut-sound.js");
    expect(SHAVE_MAX).toBeCloseTo(0.08, 9); // GRAZE + ON_TILE
    const down = { start: 17.0, end: 17.4 };
    expect(shaves(down, 17.37, 17.4)).toBe(true); // 30 ms of a 400 ms word: its tail
    expect(shaves(down, 17.3, 17.4)).toBe(false); // 100 ms: a piece of the word
    expect(shaves({ start: 5, end: 5.12 }, 5.07, 5.12)).toBe(false); // 50 ms of a 120 ms word is more than a third
    expect(shaves(down, 18, 19)).toBe(true); // not touched at all
  });

  it("a move in that only shaves the tail of the clip's own edge word is no word lost: the edge moves", () => {
    // crosstalk just past the cut keeps the row (on the tile boundary it would only graze "down")
    const r = run2([["", 17.5, 17.6]]).find((x) => x.tauId === "shave")!;
    expect(r).toMatchObject({ speaker: "adam", category: "own-touching" });
    expect(r.moveEdge).toMatchObject({ tauId: "shave", edge: "end" });
    expect(r.moveEdge!.why).toMatch(/^in to the quiet/);
    expect(r.moveEdge!.toSrcTime).toBeGreaterThan(17.33); // the sound of "down" stays whole
    expect(r.moveEdge!.toSrcTime).toBeLessThanOrEqual(17.38); // out of "around"'s sound, a 20 ms shave of the "down" tile
  });

  it("no quiet, no dip under the floor: the trough 15 dB under the word is a fit", () => {
    const r = run2().find((x) => x.tauId === "trough")!;
    expect(r).toMatchObject({ speaker: "adam", category: "own-off-tile" });
    expect(r.moveEdge).toMatchObject({ tauId: "trough", edge: "end" });
    expect(r.moveEdge!.why).toMatch(/^out to the trough 0\.0[56] s away \(18 dB under the word\)$/);
    expect(r.moveEdge!.toSrcTime).toBeGreaterThanOrEqual(19.45);
    expect(r.moveEdge!.toSrcTime).toBeLessThanOrEqual(19.47);
  });

  it("…but not a trough the other track talks over", () => {
    const r = run2([["", 19.4, 19.5]]).find((x) => x.tauId === "trough")!;
    expect(r.moveEdge).toBeUndefined();
    expect(r.refused?.move?.some((m) => /^out to the trough .*: loud don/.test(m))).toBe(true);
  });

  it("…nor one where the cut would be raised again: with the other track heard close by, a cut in the word's own tail is not let go", () => {
    const r = run2([["", 19.6, 19.7]]).find((x) => x.tauId === "trough")!;
    expect(r.moveEdge).toBeUndefined();
    expect(r.refused?.move?.some((m) => /^out to the trough .*: still heard there: adam -28 dB$/.test(m))).toBe(true);
  });
});

// The warning a command gives before it saves: this rule, on the document before the edit and after it.
describe("roughJoins", () => {
  const having = (taus: Tau[]) => {
    const doc = { compositions: [{ ...DOC.compositions[0], id: "c", timeline: { superTau: { taus } } }] } as unknown as DescriptDocument;
    return { ...PROJECT, doc, compositions: [{ composition: doc.compositions[0] }] } as unknown as ResolvedProject;
  };
  const heard = () => ({ tracks: [energy("adam", ADAM, ADAM_SOFT), energy("don", DON)], labelsDir: dir });
  const old = clip("dip", 0.5, 1.4, "the dip"); // a rough cut the composition has already

  it("names a new cut on a sound, and on the other speaker's; one it had, or a clean one, is not named", () => {
    const { joins, missing } = roughJoins(having([old, clip("x", 20, 21, "x"), clip("y", 21, 22, "x"), clip("z", 22, 23, "x")]), having([old, clip("off-tile", 3.5, 5.2, "gone the bonkers."), clip("bleed", 15.0, 16.2, "Hello"), clip("clean", 20, 21, "x")]), "cut", heard());
    expect(joins.map((j) => [j.tauId, j.edge])).toEqual([["off-tile", "end"], ["bleed", "start"]]);
    expect(joins[1].said).toContain("don (the other speaker)");
    expect(roughJoinLines({ joins, missing })[0]).toMatch(/2 new join\(s\) land on a sound\. Nothing is refused/);
  });

  it("with no labels or no audio it says it did not look, not that all is well", () => {
    const p = having([old]), nothing = fs.mkdtempSync(path.join(os.tmpdir(), "no-labels-"));
    expect(roughJoinLines(roughJoins(p, p, "cut", heard()))).toEqual(["rough joins: ✓ no new join lands on a sound"]);
    expect(roughJoinLines(roughJoins(p, p, "cut", { ...heard(), labelsDir: nothing }))[0]).toMatch(/^rough joins: not checked \(no usable word labels/);
    expect(roughJoinLines(roughJoins(p, p, "cut", { ...heard(), tracks: [] }))[0]).toMatch(/not checked \(no track audio/);
  });
});
