/**
 * client-source-frame.test.ts — the source panel's frame: what it shows of the selected clip's
 * recording, and what a press there means.
 */
import { describe, it, expect } from "vitest";
import { DPR } from "../client/paint.js";
import { OVERVIEW, RULER, sourceFrame, sourceHitAt, sourceHoverAt, sourceWordsAt, timeAt, xAt, type SourceInputs, type SourcePanel, type SourceTarget } from "../client/source-frame.js";
import type { ViewSegment } from "../lib/fst/types.js";
import { keptSeg as clip } from "./view-segments.js";
import { asComp, asRef, asSeq } from "../lib/clock-types.js";
import type { TrackRefId } from "../lib/id-types.js";
import type { SeqLabel } from "../lib/labels.js";
import { layoutSegments } from "../lib/fst/layout.js";


const SEGS = [clip(10, 20, 0), clip(20, 24, 10)];
// adam: a removed band [12,14] and a spacer [16,18]; don: one unbroken span
const LANES: [number, number][][] = [[[10, 12], [14, 16], [18, 40]], [[10, 40]]];
type Over = Partial<Omit<SourceInputs, "view" | "play">> & { view?: Partial<SourceInputs["view"]>; play?: Partial<SourceInputs["play"]> };
/** Focused on [10, 20] at 100 px/s, 1000 CSS px wide: a second is 200 canvas px. */
const frameOf = (segs: ViewSegment[], { view, play, ...o }: Over = {}) => sourceFrame({
  view: {
    segs, layout: layoutSegments(segs, { pxps: 100, collapse: false }).layout, pxps: 100, scrollX: 0, sel: 0, srcNames: ["adam", "don"],
    refTracks: { seq: ["adam", "don"], voice: ["narrator"] }, refTrackIds: { seq: ["ra", "rd"] as TrackRefId[] }, refClips: { seq: LANES },
    gapKinds: { seq: [["redact", "insert"], []] }, removedSpans: { seq: [[{ seq: [12, 14], raw: [2, 4] }], []] },
    srcRef: "seq", srcWords: [], srcWordsByRef: {}, ...view,
  },
  play: { srcFocus: true, srcPxps: 100, srcCenter: asSeq(15), srcHead: asSeq(11), going: null, soloTrack: null, spectroLane: -1, headC: asComp(0), ...play },
  width: 1000, laneH: 150, edge: null, hoverEdge: null, hoverBand: null, selection: null, finding: null, layers: {}, showLabels: false, labels: [], marks: [], edit: true,
  measure: (_font, text) => text.length * 10, silence: () => null, ...o,
});
const panel = (o?: Over, segs = SEGS): SourcePanel => { const f = frameOf(segs, o); if (f.kind !== "lanes") throw new Error("a notice"); return f; };
/** A point in a lane, clear of the name row. */
const inLane = (f: SourcePanel, lane: number, t: number) => [xAt(f, t), RULER + (lane + 0.5) * f.bandH] as const;
const hit = (f: SourcePanel, lane: number, t: number) => sourceHitAt(f, ...inLane(f, lane, t));
const BAND = { lane: 0, gl: 12, gr: 14 };

describe("a panel with no lanes to show", () => {
  it.each<[string, ViewSegment[], string]>([
    ["an empty composition", [], "nothingSelected"],
    ["a silence", [{ type: "silence", tauId: "gap", playable: true, outStart: asComp(0), outEnd: asComp(2), dur: 2 }], "silence"],
    ["a marker", [{ type: "jump", sourceId: "seq", fromSourceTime: asRef(20), toSourceTime: asRef(10), playable: false }], "marker"],
  ])("%s says why, and has nothing to hit", (_name, segs, why) => {
    const f = frameOf(segs);
    expect(f).toMatchObject({ kind: "notice", NT: 2, why: { kind: why } });
    for (const y of [5, RULER - 5, RULER + 100]) expect(sourceHitAt(f, 500, y)).toBeNull();
  });
  it("so does a clip whose recording has no microphones", () => {
    expect(frameOf([clip(0, 1, 0, { sourceId: "gone" })], { view: { srcNames: [] } })).toMatchObject({ kind: "notice", why: { kind: "noAudio" } });
  });
});

describe("what is on screen", () => {
  it("the focused window, its clips and the playhead", () => {
    const f = panel();
    expect(f).toMatchObject({ w: 2000, win: { w0: 10, w1: 20 }, head: { x: 200, focused: true }, bright: { t0: 10, t1: 20 } });
    expect(f.clips).toEqual([{ x0: 0, x1: 2000, current: true, raw: [] }]);
    expect(f.caption).toBe("2 mics · 1 clip in view · current 0:10.00–0:20.00 (10.00s)");
  });
  it("following the fold lane, the two playheads share an x", () => {
    const f = panel({ play: { srcFocus: false, headC: asComp(3) }, view: { scrollX: 100 } });
    expect(f.head).toEqual({ x: (300 - 100) * DPR, focused: false });
    expect(f.focusNote).toBe("");
  });
  it("a stretch the composition plays twice is marked twice, the selected one as current", () => {
    const f = panel({ view: { sel: 1 } }, [clip(12, 14, 0), clip(12, 14, 2)]);
    expect(f.clips.map((c) => [c.x0, c.x1, c.current])).toEqual([[400, 800, false], [400, 800, true]]);
    expect(f.lanes.laneCuts[1]).toEqual([10, 12, 14]);
  });
  it("a narration clip shows its own one lane, with no solo button", () => {
    const f = panel({}, [clip(12, 14, 0, { sourceId: "voice" })]);
    expect(f.rows.map((r) => [r.name, r.solo])).toEqual([["narrator", null]]);
  });
  it("a spectrogram on one lane makes every lane taller", () => {
    const f = panel({ play: { spectroLane: 1 } });
    expect(f.rows.map((r) => r.bands !== null)).toEqual([false, true]);
    expect(f.cssH - panel().cssH).toBe(2 * (260 - 150));
  });
  it("the overview holds the whole sequence, and a window too small to see is still drawn", () => {
    const f = panel();
    expect(f.overview).toMatchObject({ end: 40, x0: 500, w: 500 });
    expect(f.overview!.clips[0]).toEqual([{ x: 500, w: 100 }, { x: 700, w: 100 }, { x: 900, w: 1100 }]);
    expect(panel({ view: { refClips: { seq: [[[0, 20000]]] } } }).overview!.w).toBe(3);
  });
  it("words go on the lane that says them: a text, a tick for one that would overlap, a count further out", () => {
    const word = (w: string, t: number, k: number) => ({ w, t, e: t + 0.05, k, state: "played" as const });
    const srcWords = [word("aaaa", 11, 0), word("b", 11.1, 0), word("c", 11.1, 1)];
    const lanes = (o: Over) => panel({ view: { srcWords }, layers: { s_words: true }, ...o }).words?.lanes.map((l) => l.marks.map((m) => [m.kind, m.kind === "many" ? m.words.length : m.word.w]));
    expect(lanes({})).toEqual([[["text", "aaaa"], ["tick", "b"]], [["text", "c"]]]);
    expect(lanes({ play: { srcPxps: 5 } })).toEqual([[["many", 2]], [["tick", "c"]]]);
    expect(lanes({ layers: { s_wordlines: true } })).toEqual([]);
  });
  it("a hover on a word's mark says the word and its state, in the row it is drawn in", () => {
    const srcWords = [{ w: "aaaa", t: 11, e: 11.2, k: 0, state: "played" as const }, { w: "b", t: 11.1, e: 11.2, k: 0, state: "silenced" as const }];
    const f = panel({ view: { srcWords }, layers: { s_words: true } }), foot = RULER + f.bandH;
    expect(sourceWordsAt(f, xAt(f, 11.1), foot - 30)).toContain("“b” 0:11.10\n✕ under a silence");
    expect(sourceWordsAt(f, xAt(f, 11.1), foot - 10)).toContain("“aaaa”");
    expect(sourceWordsAt(f, xAt(f, 13), foot - 10)).toBeNull();
    expect(sourceWordsAt(f, xAt(f, 11), foot - 60)).toBeNull();
  });
});

describe("labels", () => {
  const word = (start: number, end: number): SeqLabel => ({ kind: "word", start: asSeq(start), end: asSeq(end) }) as SeqLabel;
  it("a lane with none in view says where its labeling ends, and one still loading says nothing", () => {
    const f = panel({ showLabels: true, labels: [[word(1, 2)], null] });
    expect(f.labels).toEqual([{ lane: 0, show: "no labels in view on adam — this labeling ends at 0:02.00 · re-run: just descript label" }]);
  });
  it("the heading names a labeling that stops short of the recording", () => {
    const long = [clip(10, 500, 0)], note = (end: number) => panel({ showLabels: true, labels: [[word(10, end)], [word(10, 500)]] }, long).caption.split(" · ⚠ ")[1];
    expect(note(300)).toBe("labeling stops short of the 8:20.00 source (adam ends 5:00.00) — re-run: just descript label");
    expect(note(490)).toBeUndefined();
  });
});

describe("gaps", () => {
  it("each has its kind, and rests with its name on it", () => {
    expect(panel().gaps.map((g) => [g.lane, g.kind, g.x0, g.x1, g.says?.kind, g.reveal])).toEqual([[0, "redact", 400, 800, "name", null], [0, "insert", 1200, 1600, "name", null]]);
  });
  it("hovering a removed band shows the audio under it and offers its ✕", () => {
    const f = panel({ hoverBand: BAND }), [g] = f.gaps;
    expect(g.reveal).toEqual({ wave: { t0: 2, t1: 4, x: 400, w: 400 } });
    if (g.says?.kind !== "restore") throw new Error("no ✕");
    expect(sourceHitAt(f, g.says.cross.x, g.says.cross.y)).toMatchObject({ kind: "restore", ...BAND });
    expect(sourceHitAt(panel(), g.says.cross.x, g.says.cross.y)?.kind).not.toBe("restore");
  });
  it("a spacer says why it is locked, and shows and offers nothing", () => {
    const [, g] = panel({ hoverBand: { lane: 0, gl: 16, gr: 18 } }).gaps;
    expect(g).toMatchObject({ says: { kind: "locked" }, reveal: null });
  });
  it("part of a band off screen reveals only the part on it", () => {
    const [g] = panel({ hoverBand: BAND, play: { srcCenter: asSeq(18) } }).gaps;   // [13, 23]
    expect(g.reveal?.wave).toEqual({ t0: 3, t1: 4, x: 0, w: 200 });
  });
});

describe("what is under the pointer", () => {
  it("cut lines, lanes, the ruler and the overview", () => {
    const f = panel();
    expect(hit(f, 0, 14.01)).toMatchObject({ kind: "cut", edge: { lane: 0, cut: 14, lo: 12, hi: 16, gapDir: -1 } });
    expect(hit(f, 1, 14.01)).toMatchObject({ kind: "lane", lane: 1, sped: false, t: expect.closeTo(14.01) });
    expect(sourceHitAt(f, 1000, OVERVIEW + 5)).toEqual({ kind: "ruler", t: 15 });
    expect(sourceHitAt(f, 1000, 5)).toEqual({ kind: "overview", t: 20 });
  });
  it("a cut line beside a spacer may not be dragged into it", () => {
    expect(hit(panel(), 0, 16)).toMatchObject({ kind: "cut", edge: { lo: 14, hi: 16, gapDir: 0 } });
  });
  it("a line and the band it borders light up together", () => {
    expect(sourceHoverAt(panel(), ...inLane(panel(), 0, 12.02))).toMatchObject({ edge: { cut: 12 }, band: BAND, sped: false });
  });
  it("a solo button is on top of whatever it covers", () => {
    const f = panel({ hoverBand: { lane: 0, gl: 10, gr: 12 }, view: { refClips: { seq: [[[9, 10], [12, 40]], LANES[1]] } } });
    const [{ solo }] = f.rows, says = f.gaps[0].says;
    expect([f.rows[0].solo?.text, f.rows[1].solo?.text]).toEqual(["solo", "solo"]);
    expect(says?.kind).toBe("restore");
    expect(sourceHitAt(f, solo!.x + 5, solo!.y + 5)).toMatchObject({ kind: "solo", lane: 0 });
    expect(panel({ play: { soloTrack: 1 } }).rows.map((r) => [r.solo?.text, r.solo?.on])).toEqual([["muted · solo", false], ["▶ SOLO · click for both", true]]);
  });
  it("over a sped clip no line and no band, and the press is told", () => {
    const f = panel({}, [clip(10, 19, 0, { speed: 1.5 }), clip(19, 24, 6)]);
    expect(hit(f, 0, 13)).toMatchObject({ kind: "lane", sped: true });
    expect(sourceHoverAt(f, ...inLane(f, 0, 14))).toEqual({ edge: null, band: null, sped: true });
  });
  it("read-only, the lanes can be clicked and nothing on them grabbed", () => {
    const f = panel({ edit: false, hoverBand: BAND });
    expect(f).toMatchObject({ gaps: [], rows: [{ cuts: [], tip: null }, { cuts: [], tip: null }] });
    expect(hit(f, 0, 14)?.kind).toBe("lane");
  });
  it("x and time agree both ways", () => {
    const f = panel();
    for (const t of [10, 13.7, 20]) expect(timeAt(f, xAt(f, t))).toBeCloseTo(t, 9);
  });
});

describe("a gesture in progress", () => {
  const edge = (o: object) => ({ lane: 0, cut: 14, lo: 12, hi: 16, gapDir: -1, pos: 14, moved: true, ...o });
  it("into the audio: what the edit will cut, with a tick where the pointer is instead", () => {
    const asked: object[] = [];
    const f = panel({ edge: edge({ pos: 15 }), silence: (g) => { asked.push(g); return [{ s0: asSeq(14), s1: asSeq(15.2) }]; } });
    expect(asked).toEqual([{ op: "redact", track: { by: "mediaRef", id: "ra" }, s0: 14, s1: 15 }]);
    expect(f.drag).toMatchObject({ restores: false, x0: 800, x1: expect.closeTo(1040), ticks: [1000], text: "silence adam · 1.20s" });
  });
  it("into the removed band: exactly the drag, brought back", () => {
    expect(panel({ edge: edge({ pos: 13 }) }).drag).toMatchObject({ restores: true, x0: 600, x1: 800, ticks: [], text: "restore adam · 1.00s" });
  });
  it("cut lines step aside while one is dragged, and the hovered one says both directions", () => {
    expect(panel({ edge: edge({}) }).rows[0]).toMatchObject({ cuts: [], tip: null });
    expect(panel({ hoverEdge: edge({}) }).rows[0].cuts.map((c) => c.hint).filter(Boolean)).toEqual(["← shrink silence · extend it →"]);
  });
  const selection = { lane: 1, name: "don", ref: "seq", trackRef: "rd" as TrackRefId, s0: 11, s1: 13 };
  it("a selection is grabbed by its ends, on its own lane only", () => {
    const f = panel({ selection, silence: () => [{ s0: asSeq(11), s1: asSeq(12.5) }] });
    expect(f.selection).toMatchObject({ x0: 200, x1: 600, cuts: [[200, 500]], silences: [{ s0: 11, s1: 12.5 }], text: "2.00s selected" });
    expect(hit(f, 1, 13.02)).toMatchObject({ kind: "selectionEdge", end: "s1", fixed: 11, track: { lane: 1, name: "don", ref: "seq", trackRef: "rd" } });
    expect(hit(f, 0, 13.02)?.kind).toBe("lane");
  });
  it("a selection out of view is not drawn and asks for no preview", () => {
    const f = panel({ selection: { ...selection, s0: 30, s1: 31 }, silence: () => { throw new Error("asked"); } });
    expect(f.selection).toBeNull();
  });
});

it("a point on the lanes always has a target, and every kind turns up", () => {
  const f = panel({ hoverBand: BAND, selection: { lane: 1, name: "don", ref: "seq", trackRef: null, s0: 11, s1: 13 } }), seen = new Set<SourceTarget["kind"] | undefined>();
  for (let x = 0; x < f.w; x += 9) for (let y = 0; y < f.h; y += 9) seen.add(sourceHitAt(f, x, y)?.kind);
  expect([...seen].sort()).toEqual(["cut", "lane", "overview", "restore", "ruler", "selectionEdge", "solo"]);
});
