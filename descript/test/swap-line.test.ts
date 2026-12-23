/**
 * swap-line.test.ts — `descript pin` and `descript swap` without the network.
 *
 * pin: a draft line is found by file line or fragment (the pieces line up with the build's own
 * parse), its `{@t}` is written / replaced / cleared on its last file line, and takes are the
 * line's occurrences in time order. swap: one line's clips from a build plan replace exactly the
 * clips that played its old take — found by the neighbours' source spans — and nothing else; a
 * take merged onto its neighbour is cut at the plan's edge. And an anchored narration line keeps
 * the take its anchor chose (preferImmediateRetake hop:false).
 */

import { asTrack, type RefT, asRef } from "../lib/clock-types.js";
import { makeGapOccupancy } from "../lib/build/match-quote.js";
import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import { makeTau, makeTrack, resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildSegments } from "../lib/build/draft-model.js";
import { draftLines, findDraftLine, setAnchor, parseTimeArg, findTakes, lineSegments } from "../lib/build/draft-lines.js";
import { planSwap } from "../lib/build/swap-line.js";
import { preferImmediateRetake } from "../lib/build/match-quote.js";
import { audioTaus, findComp } from "../lib/comp-edits.js";
import { audioClip } from "./build-composition/clip-fixture.js";
import type { ScriptSegment } from "../lib/script.js";
import type { AlignmentWord, AudioTime, Composition, Confidence, DescriptDocument, MatchResult, MediaRef, ResolvedProject, SequenceScene, Transcript } from "../lib/types.js";

// ─── pin: lines and anchors ───────────────────────────────────────────────────

const DRAFT = [
  "# Intro", //                                   1
  "", //                                          2
  "> Adam: First quote here.", //                 3
  "", //                                          4
  "Narration that runs", //                       5
  "over two lines {@12.5}", //                    6
  "", //                                          7
  "<!-- a note", //                               8
  "", //                                          9
  "still the note -->", //                        10
  "> Gwyn: One part ... and the other part.", //  11
  "> Gwyn: Straight after, same paragraph.", //   12
  "", //                                          13
  "Then she wants to change standup", //          14
].join("\n");

describe("draftLines / findDraftLine", () => {
  const lines = draftLines(DRAFT);
  const all = buildSegments(DRAFT);

  it("finds every speech line with its file lines and the build's piece indexes", () => {
    expect(lines.map((l) => [l.first, l.last, l.speaker ?? null])).toEqual([
      [3, 3, "Adam"],
      [5, 6, null],
      [11, 11, "Gwyn"],
      [12, 12, "Gwyn"],
      [14, 14, null],
    ]);
    const ellipsis = lines[2];
    expect(lineSegments(all, ellipsis).map((s) => s.text)).toEqual(["One part", "... and the other part."]);
    expect(lines[1].anchor).toBe(12.5);
  });

  it("selects by any file line of the paragraph, or by a unique fragment", () => {
    expect(findDraftLine(lines, "5").first).toBe(5);
    expect(findDraftLine(lines, "6").first).toBe(5);
    expect(findDraftLine(lines, "the OTHER part").first).toBe(11);
    expect(() => findDraftLine(lines, "par")).toThrow(/in 2 lines/); // "part", "paragraph"
    expect(() => findDraftLine(lines, "7")).toThrow(/not a speech line/);
    expect(() => findDraftLine(lines, "nowhere")).toThrow(/no draft line/);
  });

  it("writes, replaces and clears the anchor on the line's last file line only", () => {
    const set = setAnchor(DRAFT, findDraftLine(lines, "14"), 2387.6);
    expect(set.split("\n")[13]).toBe("Then she wants to change standup {@2387.6}");
    const replaced = setAnchor(DRAFT, findDraftLine(lines, "5"), 99.999);
    expect(replaced.split("\n").slice(4, 6)).toEqual(["Narration that runs", "over two lines {@100}"]);
    const cleared = setAnchor(DRAFT, findDraftLine(lines, "5"), null);
    expect(cleared.split("\n")[5]).toBe("over two lines");
    // Everything else is byte-identical, and the build reads the new anchor.
    expect(set.split("\n").filter((_, i) => i !== 13)).toEqual(DRAFT.split("\n").filter((_, i) => i !== 13));
    expect(findDraftLine(draftLines(set), "14").anchor).toBe(2387.6);
  });

  it("parses time arguments like the anchor does", () => {
    expect(parseTimeArg("754.3")).toBe(754.3);
    expect(parseTimeArg("12:34.5")).toBe(754.5);
    expect(parseTimeArg("1:00:00")).toBe(3600);
    expect(parseTimeArg("take2")).toBeNull();
  });
});

const w = (word: string, start: number, end = start + 0.4): AlignmentWord<RefT> => ({ word, startTime: asRef(start), endTime: asRef(end) });

describe("findTakes", () => {
  it("lists the line's complete takes in time order, skipping a broken-off one", () => {
    const align = [
      ...["then", "she", "wants", "to", "change", "standup"].map((x, i) => w(x, 10 + i * 0.5)),
      ...["then", "she", "wants"].map((x, i) => w(x, 20 + i * 0.5)), // broken off
      ...["then", "she", "wants", "to", "change", "standup"].map((x, i) => w(x, 30 + i * 0.5)),
    ];
    const takes = findTakes("Then she wants to change standup", align, makeGapOccupancy(align));
    expect(takes.map((t) => Math.round(t.start))).toEqual([10, 30]);
  });

  it("holds a take with a long pause nobody talks in, as the build does, and not one someone does", () => {
    const line = "then she wants to change standup";
    const paused = (at: number) => line.split(" ").map((x, i) => w(x, at + i * 0.5 + (i >= 3 ? 6 : 0)));
    const align = [...paused(10), ...paused(40)];
    const other = [w("right", 44)]; // the other speaker, in the second one's pause
    const takes = findTakes(line, align, makeGapOccupancy([...align, ...other]));
    expect(takes.map((t) => t.start)).toEqual([10]);
  });
});

describe("preferImmediateRetake hop:false", () => {
  it("keeps an anchored take instead of hopping to the back-to-back retake", () => {
    const align = [...["one", "two", "three"].map((x, i) => w(x, i)), ...["one", "two", "three"].map((x, i) => w(x, 4 + i))];
    const m: MatchResult = { startTime: 0 as AudioTime, endTime: 2.4 as AudioTime, confidence: 1 as Confidence };
    expect(preferImmediateRetake(m, align).startTime).toBe(4);
    expect(preferImmediateRetake(m, align, undefined, { hop: false }).startTime).toBe(0);
  });
});

it("trims an abandoned start off a narration line, but not an opening the line itself says twice", () => {
  const said = "we had to move fast because we had to move out";
  const align = said.split(" ").map((x, i) => w(x, i * 0.5));
  const m: MatchResult = { startTime: 0 as AudioTime, endTime: 5.4 as AudioTime, confidence: 1 as Confidence };
  expect(preferImmediateRetake(m, align, undefined, { line: "We had to move out" }).startTime).toBe(3);
  expect(preferImmediateRetake(m, align, undefined, { line: "We had to move fast, because we had to move out." }).startTime).toBe(0);
});

// ─── swap: the planner on a tiny project ──────────────────────────────────────

/** Ten one-second words aa…jj on the combined ref (the comp-edits.test.ts fixture shape). */
const WORDS = ["aa", "bb", "cc", "dd", "ee", "ff", "gg", "hh", "ii", "jj"];
const ALIGN = WORDS.map((x, i) => ({ word: x, startTime: i, endTime: i + 1 }));
const TEXT = WORDS.join(" ") + "\n";

function makeComp(taus: { id: string; text: string; offset: number; duration: number }[]): Composition {
  return {
    id: crypto.randomUUID(),
    name: "Cut",
    gain: 1,
    pan: 0,
    isMuted: false,
    isSoloed: false,
    effects: [],
    type: "composition",
    timeline: {
      id: crypto.randomUUID(),
      superTau: {
        id: crypto.randomUUID(),
        type: "superTau",
        taus: taus.map((t) => Object.assign(makeTau({ text: t.text, mediaRefId: "combined-1", offset: asTrack(t.offset), duration: t.duration }), { id: t.id })),
        effects: [],
        gain: 1,
        pan: 0,
      },
      noAudioTrack: makeTrack("noAudioTrack"),
      cards: makeTrack("cardTrack"),
      pins: makeTrack("pinsTrack"),
      cues: makeTrack("cueTrack"),
    },
  };
}

const transcript = (mediaRefId: string): Transcript => ({
  id: crypto.randomUUID(),
  name: "Transcript",
  type: "transcript",
  transcriptVoiceoverRefId: mediaRefId,
  timeline: { id: crypto.randomUUID(), superTau: { id: crypto.randomUUID(), taus: [makeTau({ text: TEXT, mediaRefId, offset: asTrack(0), duration: 100 })] } },
});
const mediaRef = (id: string, trackSceneIds?: string[]): MediaRef => ({
  id,
  audio: { duration: 100, ...(trackSceneIds ? { trackSceneIds } : {}) },
  voiceover: { metadata: { alignment: ALIGN } },
});

function project(comp: Composition): ResolvedProject {
  const scene: SequenceScene = {
    id: "scene-1",
    name: "Track",
    type: "sequence",
    timeline: { id: crypto.randomUUID(), superTau: { id: crypto.randomUUID(), taus: [makeTau({ text: TEXT, mediaRefId: "track-1", offset: asTrack(0), duration: 10 })] } },
  };
  const doc: DescriptDocument = {
    documentVersion: 1,
    projectId: "test-project",
    mediaLibrary: { mediaRefs: [mediaRef("track-1"), mediaRef("combined-1", ["scene-1"])] },
    compositions: [comp],
    sequenceScenes: [scene],
    transcripts: [transcript("track-1"), transcript("combined-1")],
    voices: [],
  };
  return resolveProject(doc);
}

/** A plan of three lines: prev = aa bb [0,2), the line, next = ii jj [8,10). */
function plan(line: [number, number]) {
  const segs: ScriptSegment[] = [
    { type: "speech", speaker: "Adam", text: "aa bb" },
    { type: "speech", speaker: "Adam", text: WORDS.slice(line[0], line[1]).join(" ") },
    { type: "speech", speaker: "Adam", text: "ii jj" },
  ];
  const clips = ([[0, 2], line, [8, 10]] as const).map(([from, to], i) => audioClip(from, to, { lines: [segs[i]], mediaRefId: "combined-1" }));
  return { segs, clips };
}
const spans = (p: ResolvedProject) => audioTaus(findComp(p, "Cut")).map((t) => [t.id, t.audioSegment!.offset, t.audioSegment!.offset + t.audioSegment!.duration]);

describe("planSwap", () => {
  it("replaces only the clip between the neighbours, keeping its id", () => {
    const p = project(
      makeComp([
        { id: "t1", text: "aa bb\n", offset: 0, duration: 2 },
        { id: "t2", text: "cc dd\n", offset: 2, duration: 2 }, // the old take
        { id: "t3", text: "ii jj\n", offset: 8, duration: 2 },
      ]),
    );
    const { segs, clips } = plan([5, 7]); // new take: ff gg
    const sw = planSwap(p, "Cut", clips, [segs[1]]);
    expect(sw.region.map((r) => [r.id, r.role])).toEqual([["t2", "replace"]]);
    expect(sw.unchanged).toBe(false);
    const after = applyEdits(p, sw.edits);
    expect(spans(after)).toEqual([["t1", 0, 2], ["t2", 5, 7], ["t3", 8, 10]]);
    expect(audioTaus(findComp(after, "Cut"))[1].text.string.trim()).toBe("ff gg");
  });

  it("cuts an old take merged onto the previous clip at the plan's edge, then inserts the new one", () => {
    const p = project(
      makeComp([
        { id: "t1", text: "aa bb cc dd\n", offset: 0, duration: 4 }, // prev line + old take, one clip
        { id: "t3", text: "ii jj\n", offset: 8, duration: 2 },
      ]),
    );
    const { segs, clips } = plan([5, 7]);
    const sw = planSwap(p, "Cut", clips, [segs[1]]);
    expect(sw.region.map((r) => [r.id, r.role])).toEqual([["t1", "trim-end"]]);
    expect(sw.oldWords).toEqual(["cc", "dd"]);
    const after = applyEdits(p, sw.edits);
    const got = spans(after);
    expect(got[0]).toEqual(["t1", 0, 2]);
    expect(got.slice(1).map((s) => s.slice(1))).toEqual([[5, 7], [8, 10]]);
    expect(got[2][0]).toBe("t3");
  });

  it("is a no-op when the comp already plays the plan's take", () => {
    const p = project(
      makeComp([
        { id: "t1", text: "aa bb\n", offset: 0, duration: 2 },
        { id: "t2", text: "ff gg\n", offset: 5, duration: 2 },
        { id: "t3", text: "ii jj\n", offset: 8, duration: 2 },
      ]),
    );
    const { segs, clips } = plan([5, 7]);
    expect(planSwap(p, "Cut", clips, [segs[1]]).unchanged).toBe(true);
  });

  it("ignores a neighbour clip that only touches or slightly overlaps the line", () => {
    // The old take t2 runs 0.2 s into the next line's span (ep125 has 0.08 s and 0.19 s ones): a
    // sliver, so t3 — not t2 — is the clip holding the next line.
    const p = project(
      makeComp([
        { id: "t1", text: "aa bb\n", offset: 0, duration: 2 },
        { id: "t2", text: "cc dd ee ff gg hh\n", offset: 2, duration: 6.2 },
        { id: "t3", text: "ii jj\n", offset: 8, duration: 2 },
      ]),
    );
    const { segs, clips } = plan([5, 7]);
    const sw = planSwap(p, "Cut", clips, [segs[1]]);
    expect(sw.region.map((r) => r.id)).toEqual(["t2"]);
  });

  it("refuses when a neighbour line is not in the comp", () => {
    const p = project(makeComp([{ id: "t2", text: "cc dd\n", offset: 2, duration: 2 }, { id: "t3", text: "ii jj\n", offset: 8, duration: 2 }]));
    const { segs, clips } = plan([5, 7]);
    expect(() => planSwap(p, "Cut", clips, [segs[1]])).toThrow(/line before it/);
  });
});
