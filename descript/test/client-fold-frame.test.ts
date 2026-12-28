/**
 * client-fold-frame.test.ts — the fold lane's frame: what is where, and what a press there means.
 */
import { asComp, asRef } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { contentX, foldFrame, foldHitAt, MARKB, OVERB, menuSpotAt, overviewPx, RB, spaceGripAt, segmentAt, timeHeldAt, trimEdgeAt, type ClipBody, type FoldInputs, type FoldTarget } from "../client/fold-frame.js";
import { DPR } from "../client/paint.js";
import { THREE_TARGETS_PX } from "../client/space-drag.js";

import { layoutSegments } from "../lib/fst/layout.js";
import type { KeptSegment, ViewSegment } from "../lib/fst/types.js";
import { keptSeg, removedSeg, spaceSeg } from "./view-segments.js";

const clip = (sourceStart: number, sourceEnd: number, outStart: number, o: Partial<KeptSegment> = {}) => keptSeg(sourceStart, sourceEnd, outStart, { tauId: `t${sourceStart}@${outStart}`, ...o });
const cut = removedSeg;

// [10,12) kept, 1 s removed, [13,15) kept, at 100 px/s: content x 0..200, 200..300, 300..500
const GAP = [clip(10, 12, 0), cut(12, 13), clip(13, 15, 2)];
const H = 520, BODY = RB + 100;
type Over = Partial<Omit<FoldInputs, "view">> & { view?: Partial<FoldInputs["view"]> };
const inputs = (segs: ViewSegment[], { view, ...o }: Over = {}): FoldInputs => {
  const opts = { pxps: 100, collapse: false, ...view }, { layout, totalPx } = layoutSegments(segs, opts);
  return {
    view: { segs, layout, totalPx, words: [], refClips: {}, scrollX: 0, sel: -1, pick: null, ...opts },
    size: { w: 1200, h: H }, drag: null, hoverEdge: null, head: asComp(0), band: null, markers: [], cursor: -1, selection: null,
    layers: { f_lints: true, f_words: true, f_wordlines: true, f_raw: true }, edit: true, measure: (_font, text) => text.length * 10, ...o,
  };
};
const frame = (segs: ViewSegment[], o?: Over) => foldFrame(inputs(segs, o));
const kinds = (f: ReturnType<typeof frame>, y: number, ...px: number[]) => px.map((x) => foldHitAt(f, x * DPR, y).kind);
const kept = (b: ClipBody) => { if (b.kind !== "kept") throw new Error(b.kind); return b; };
const marker = (t: number, nav: number, o = {}) => ({ t: asComp(t), nav, err: false, label: "gap", ...o });

describe("where clips are", () => {
  it("in canvas px, less the scroll, leaving out what is off screen", () => {
    const f = frame(GAP, { view: { scrollX: 250 } });
    expect(f.clips.map((c) => [c.body.kind, c.x, c.w])).toEqual([["cut", -100, 200], ["kept", 100, 400]]);
  });
  it("a wave covers only the part on screen, and says which source time that is", () => {
    const [c] = frame(GAP, { view: { scrollX: 50 } }).clips;
    expect(kept(c.body).wave).toEqual({ ref: "seq", x: 0, w: 300, t0: 10.5, t1: 12 });
  });
  it("a removed stretch with no width has no wave", () => {
    expect(frame(GAP, { view: { collapse: true } }).clips[1]).toMatchObject({ w: 0, body: { kind: "cut", wave: null } });
  });
  it("a stretch played twice is two clips with the same wave and the same words", () => {
    const f = frame([clip(10, 12, 0), clip(10, 12, 2)], { view: { words: [{ t: asRef(11), e: asRef(11.4), w: "hello", ref: "seq" }] } });
    const [a, b] = f.clips.map((c) => kept(c.body));
    expect([a.wave?.t0, a.wave?.t1]).toEqual([b.wave?.t0, b.wave?.t1]);
    expect([a.wordLines, b.wordLines]).toEqual([[200], [600]]);
    expect([a.words, b.words]).toEqual([[{ x: 202, text: "hello" }], [{ x: 602, text: "hello" }]]);
  });
  it("a clip shows the words of the recording it plays, not another's at the same time", () => {
    const words = [{ t: asRef(10.5), e: asRef(10.7), w: "guest", ref: "seq" }, { t: asRef(11), e: asRef(11.4), w: "narrator", ref: "narration" }];
    const f = frame([clip(10, 12, 0), clip(10, 12, 2, { sourceId: "narration" })], { view: { words } });
    expect(f.clips.map((c) => kept(c.body).words?.map((w) => w.text))).toEqual([["guest"], ["narrator"]]);
  });
  it("a word that would run into the one before it is left out, and a line still marks it", () => {
    const words = [{ t: asRef(10), e: asRef(10.1), w: "aaaa", ref: "seq" }, { t: asRef(10.1), e: asRef(10.2), w: "b", ref: "seq" }, { t: asRef(11), e: asRef(11.2), w: "c", ref: "seq" }];
    const b = kept(frame([clip(10, 12, 0)], { view: { words } }).clips[0].body);
    expect(b.words?.map((w) => w.text)).toEqual(["aaaa", "c"]);
    expect(b.wordLines).toHaveLength(3);
  });
  it("marks a word edge the snap moved, inside the clip or out", () => {
    const b = kept(frame([clip(10, 12, 0, { rawStart: asRef(10.1), rawEnd: asRef(12.2) })]).clips[0].body);
    expect(b.raw).toEqual([{ x: expect.closeTo(20), edge: 0, start: true }, { x: expect.closeTo(440), edge: 400, start: false }]);
  });
});

describe("a struck clip", () => {
  // 2 s kept, 3 s struck, 4 s kept: content x 0..200, 200..500, 500..900
  const segs: ViewSegment[] = [clip(10, 12, 0), { type: "struck", tauId: "s", at: asComp(2), drawn: 3, text: "not this", playable: false }, clip(15, 19, 2)];

  it("has a band that says so, and a click in it means the moment it was struck from", () => {
    const f = frame(segs, { head: asComp(2.5) });
    expect(f.clips.map((c) => [c.x / DPR, c.w / DPR])).toEqual([[0, 200], [200, 300], [500, 400]]);
    expect(f.clips[1].body).toEqual({ kind: "silence", label: "struck" });
    expect(segmentAt(f, 300 * DPR)).toEqual({ segIdx: 1, comp: 2 });
    expect(f.head).toBe(550 * DPR);
  });
  it("the ruler still runs when the screen starts inside one, wherever the head is", () => {
    const f = frame(segs, { head: asComp(5), view: { scrollX: 300 } });
    expect(f.ruler.map((r) => [r.x / DPR, r.label])).toEqual([[300, expect.stringContaining("3")], [400, expect.stringContaining("4")], [500, expect.stringContaining("5")], [600, expect.stringContaining("6")]]);
  });
});

describe("zoom and empty extremes", () => {
  it("nothing to draw in an empty composition, and nothing to hit but the strips", () => {
    const f = frame([], { markers: [marker(1, 0)] });
    expect(f).toMatchObject({ clips: [], ruler: [], handles: [], flags: [], head: null, overview: null });
    expect(kinds(f, BODY, 0, 300)).toEqual(["empty", "empty"]);
    expect(timeHeldAt(f, 300)).toBe(0);
  });
  it("too far out for words, labels and edges, and says so", () => {
    const f = frame(GAP, { view: { pxps: 10, words: [{ t: asRef(11), e: asRef(11.4), w: "hello", ref: "seq" }] }, selection: { t0: asComp(0), t1: asComp(1) } });
    expect(f).toMatchObject({ wordsHidden: true, handles: [], selection: null });
    expect(kept(f.clips[0].body)).toMatchObject({ wordLines: [], labels: null });
    expect(kinds(f, BODY, 0, 20)).toEqual(["clip", "clip"]);
  });
  it("zoomed right in, one clip fills the canvas and its wave stays inside it", () => {
    const [c] = frame(GAP, { view: { pxps: 6000, scrollX: 6000 } }).clips;
    expect(c.w).toBe(24000);
    expect(kept(c.body).wave).toMatchObject({ x: 0, w: 1200, t0: 11, t1: expect.closeTo(11.1) });
  });
});

describe("what is under the pointer", () => {
  it("strips from the top down, then the clips", () => {
    const f = frame(GAP);
    expect([5, OVERB, OVERB + MARKB, RB].map((y) => foldHitAt(f, 200, y).kind)).toEqual(["overview", "markerLane", "gutter", "clip"]);
  });
  it("a clip's edges, its middle, the removed part, and past the end", () => {
    expect(kinds(frame(GAP), BODY, 3, 100, 197, 250, 303, 493, 513)).toEqual(["trim", "clip", "trim", "clip", "trim", "trim", "empty"]);
  });
  it("a trim names the clip, the edge and where that edge is now", () => {
    expect(foldHitAt(frame(GAP), 304 * DPR, BODY)).toEqual({ kind: "trim", segIdx: 2, edge: "start", tauId: "t13@2", at: 13 });
  });
  it("where two clips meet, the upper half is the left clip's end, as its handle is drawn", () => {
    const f = frame(GAP, { view: { collapse: true } }), x = 200 * DPR;
    expect([RB + 10, H - 10].map((y) => trimEdgeAt(f, x, y)?.edge)).toEqual(["end", "start"]);
    expect(f.handles.filter((h) => h.x === x).map((h) => [h.edge, h.half])).toEqual([["end", "top"], ["start", "bottom"]]);
  });
  it("read-only, no edge, ✕ or selection", () => {
    const f = frame(GAP, { edit: false, selection: { t0: asComp(0.5), t1: asComp(1) }, view: { pick: "t10@0" } });
    expect(f).toMatchObject({ handles: [], selection: null, clips: [{ picked: null }, {}, {}] });
    expect(kinds(f, BODY, 0, 50, 200)).toEqual(["clip", "clip", "clip"]);
  });
  it("a sped clip: badged, no handles, and the press is told", () => {
    const f = frame([clip(0, 3, 0, { speed: 1.5 }), clip(3, 5, 2)]);
    expect(f.clips.map((c) => c.badge?.text)).toEqual(["⏩ 1.5× · not editable here", undefined]);
    expect(f.handles.map((h) => h.segIdx)).toEqual([1, 1]);
    expect(foldHitAt(f, 100 * DPR, BODY)).toEqual({ kind: "clip", segIdx: 0, sped: true });
  });
  it("a sped clip too narrow for the words keeps the glyph, then nothing", () => {
    const badge = (secs: number) => frame([clip(0, secs, 0, { speed: 1.5 })]).clips[0].badge?.text;
    expect([badge(0.45), badge(0.1)]).toEqual(["⏩", undefined]);
  });
  it("the clicked clip's ✕, over the edge beside it; only while that clip is picked", () => {
    const f = frame(GAP, { view: { pick: "t10@0" } }), { cross } = f.clips[0].picked!;
    expect(foldHitAt(f, cross!.x + 14, cross!.y)).toEqual({ kind: "remove", tauId: "t10@0" });
    expect(foldHitAt(f, cross!.x - 16, cross!.y).kind).toBe("clip");
    expect(foldHitAt(frame(GAP), cross!.x + 14, cross!.y).kind).toBe("trim");
  });
  it("a selection's ends win over a clip edge under them", () => {
    const f = frame(GAP, { selection: { t0: asComp(0), t1: asComp(1) } });
    expect(f.selection).toMatchObject({ x0: 0, x1: 200, text: "1.00s selected" });
    expect(foldHitAt(f, 98 * DPR, BODY)).toEqual({ kind: "selectionEdge", end: "t1", fixed: 0 });
    expect(kinds(f, BODY, 2, 50, 98)).toEqual(["selectionEdge", "clip", "selectionEdge"]);
  });
  it("a click's composition time, and the playhead's over removed material", () => {
    const f = frame(GAP, { head: asComp(1.25), view: { scrollX: 100 } });
    expect(contentX(f, 100)).toBe(150);
    expect(segmentAt(f, 100)).toEqual({ segIdx: 0, comp: 1.5 });
    expect(segmentAt(f, 300)).toEqual({ segIdx: 1, comp: 1.25 });
    expect(timeHeldAt(f, 300)).toBe(2);
    expect(segmentAt(f, 1100)).toBeNull();
  });
});

describe("the armed range", () => {
  const band = (a: number, b: number, core: [number, number] | null = null) => ({ range: [asComp(a), asComp(b)] as const, core: core && [asComp(core[0]), asComp(core[1])] as const, loop: false });
  it("is grabbed by its ends in the gutter, and nowhere else", () => {
    const f = frame(GAP, { band: band(0.5, 1.5, [0.9, 1]) });
    expect(f.band).toMatchObject({ x0: 100, x1: 300, core: [180, 200] });
    const y = RB - 5, ends = [50, 100, 153].map((x) => foldHitAt(f, x * DPR, y));
    expect(ends).toEqual([{ kind: "bandEdge", end: "t0" }, { kind: "gutter" }, { kind: "bandEdge", end: "t1" }]);
    expect(kinds(f, BODY, 50)).toEqual(["clip"]);
  });
  it("stays when an end is past everything playable", () => {
    expect(frame(GAP, { band: band(3, 9) }).band).toMatchObject({ x0: 800, x1: 1000 });
  });
});

describe("findings", () => {
  const markers = [marker(0.5, 0), marker(0.6, 1, { label: "sliver" }), marker(3, 2, { err: true })];
  it("a flag names itself when there is room before the next", () => {
    const f = frame(GAP, { markers, cursor: 2 });
    expect(f.flags.map((x) => [x.x, x.text])).toEqual([[100, null], [120, "sliver"], [800, "gap"]]);
    expect(f.cursorX).toBe(800);
    expect([101, 119, 400].map((x) => foldHitAt(f, x, OVERB + 5))).toEqual([{ kind: "flag", nav: 0 }, { kind: "flag", nav: 1 }, { kind: "markerLane" }]);
  });
  it("the overview shows all of them and the window, whatever the scroll", () => {
    const f = frame(GAP, { markers, view: { pxps: 1000, scrollX: 1000 } });
    expect(f.flags).toEqual([]);
    expect(f.overview).toEqual({ cells: [], ticks: [{ x: 120, err: false }, { x: 144, err: false }, { x: 960, err: true }], x0: 240, x1: 384 });
    expect(foldHitAt(f, 600, 5)).toEqual({ kind: "overview", px: 2500 });
    expect([overviewPx(f, -50), overviewPx(f, 9999)]).toEqual([0, 5000]);
  });
  it("with the layer off, no flag is drawn and none can be hit", () => {
    const f = frame(GAP, { markers, layers: {} });
    expect(f).toMatchObject({ flags: [], overview: null, cursorX: null });
    expect(foldHitAt(f, 100, OVERB + 5).kind).toBe("markerLane");
  });
});

describe("while an edge is dragged", () => {
  const drag = (edge: "start" | "end", segIdx: number, previewSrc: number) => ({ tauId: segIdx ? "t13@2" : "t10@0", edge, segIdx, previewSrc: asRef(previewSrc) });
  it("a refresh that moves the clip in the list moves the drag with it, and one that removes it ends it", () => {
    const held = drag("end", 0, 11), more: ViewSegment[] = [{ type: "silence", tauId: "gap", playable: true, outStart: asComp(0), outEnd: asComp(1), dur: 1 }, clip(10, 12, 1, { tauId: held.tauId })];
    expect(frame(more, { drag: held }).trim).toMatchObject({ side: "end", x: 400, text: "trim end" });
    expect(frame(more.slice(0, 1), { drag: held }).trim).toBeNull();
  });
  it("the frame shows the clip at its new length and the rest moved along; the view given is untouched", () => {
    const given = inputs(GAP, { drag: drag("end", 0, 11) }), before = structuredClone(given.view), f = foldFrame(given);
    expect(f.clips.map((c) => [c.x, c.w])).toEqual([[0, 200], [200, 400], [600, 400]]);
    expect(f.trim).toEqual({ x: 200, side: "end", text: "trim end" });
    expect(given.view).toEqual(before);
  });
  it("a start edge moves under the pointer while the clip's end stays put on screen", () => {
    const f = frame(GAP, { drag: drag("start", 2, 14), view: { scrollX: 100, collapse: true } });
    expect(f.clips.at(-1)).toMatchObject({ x: 400, w: 200 });
    expect(f.trim?.x).toBe(400);
  });
  it("says so when letting go would remove the clip", () => {
    expect(frame(GAP, { drag: drag("end", 0, 10.03) }).trim?.text).toBe("✕ release to remove clip");
  });
});

it("a point on the canvas always has a target", () => {
  const f = frame(GAP, { markers: [marker(1, 0)], selection: { t0: asComp(0.5), t1: asComp(1) }, view: { pick: "t10@0" } });
  const seen = new Set<FoldTarget["kind"]>();
  for (let x = 0; x < f.w; x += 7) for (let y = 0; y < f.h; y += 7) seen.add(foldHitAt(f, x, y).kind);
  expect([...seen].sort()).toEqual(["clip", "empty", "flag", "gutter", "markerLane", "overview", "remove", "selectionEdge", "trim"]);
});

describe("space between clips", () => {
  // the cut collapsed: both edges at content x 200
  const cutAt = { view: { collapse: true } }, spaced = [clip(10, 12, 0), spaceSeg("g", 2, 1), clip(13, 15, 3)];
  const third = (h: number, n: number) => RB + ((h - RB) * (n + 0.5)) / 3;
  /** the lowest lane with a third target */
  const TALL = RB + THREE_TARGETS_PX * DPR;

  it("a tall lane has three targets at a cut: the left clip's end, the space, the right clip's start", () => {
    const f = frame(GAP, cutAt), at = (n: number) => foldHitAt(f, 200 * DPR, third(H, n));
    expect([at(0), at(1), at(2)]).toMatchObject([{ kind: "trim", edge: "end" }, { kind: "space", at: { before: "t13@2" }, was: 0 }, { kind: "trim", edge: "start" }]);
    const ys = [f.handles[1], f.middles[0], f.handles[2]].map(({ y0, y1 }) => [y0, y1]).flat();
    expect(ys, "drawn one under the other, not over each other").toEqual([...ys].sort((a, b) => a - b));
  });
  it("a lower one has the two halves it always had", () => {
    for (const [h, middles] of [[TALL, 1], [TALL - 2, 0]] as const) {
      const f = frame(GAP, { ...cutAt, size: { w: 1200, h } });
      expect(f.middles).toHaveLength(middles);
      expect(kinds(f, (RB + h) / 2, 200)).toEqual([middles ? "space" : "trim"]);
    }
    const f = frame(GAP, { ...cutAt, size: { w: 1200, h: 320 } }), mid = (RB + 320) / 2;
    expect([mid - 1, mid].map((y) => trimEdgeAt(f, 400, y)?.edge)).toEqual(["end", "start"]);
  });
  it("no middle where a cut's two edges are apart, on the first and last edge, or read-only", () => {
    expect(frame(GAP).middles).toEqual([]);
    expect(frame([clip(10, 12, 0)]).middles).toEqual([]);
    expect(frame(GAP, { ...cutAt, edit: false }).middles).toEqual([]);
  });
  it("a space is a block with its length; its own side of an edge is its end, the clip's side the clip's", () => {
    const f = frame(spaced);
    expect(f.clips[1]).toMatchObject({ x: 400, w: 200, body: { kind: "space", label: "1.00 s", grips: [{ x: 400 }, { x: 600 }] } });
    expect([195, 205, 295, 305].map((px) => foldHitAt(f, px * DPR, BODY))).toMatchObject([{ kind: "trim", edge: "end" }, { kind: "space", side: "start", was: 1 }, { kind: "space", side: "end", was: 1 }, { kind: "trim", edge: "start" }]);
    expect(foldHitAt(f, 250 * DPR, BODY)).toMatchObject({ kind: "clip", segIdx: 1 });
  });
  it("one too narrow for its length has none, and one no wider than a hair is still taken hold of in the middle", () => {
    const f = frame([clip(10, 12, 0), spaceSeg("g", 2, 0.1), clip(13, 15, 2.1)], { view: { pxps: 20 } });
    expect(f.clips[1].body).toMatchObject({ label: null, grips: [] });
    expect(spaceGripAt(f, 41 * DPR, third(H, 1))).toEqual({ at: { gap: "g" }, side: "end", was: expect.closeTo(0.1) });
  });
  it("while one is made the clips after it move over, and its length is said", () => {
    const f = frame(GAP, { ...cutAt, space: { at: { before: "t13@2" }, was: 0, seconds: 0.5, side: "end" } });
    expect(f.clips.map((c) => [c.body.kind, c.x / DPR, c.w / DPR])).toEqual([["kept", 0, 200], ["space", 200, 50], ["kept", 250, 200]]);
    expect(f.making).toMatchObject({ x: 400, w: 100, text: "0.50 s" });
  });
  it("a picked space has a ✕", () => {
    expect(frame(spaced, { view: { pick: "g" } }).clips.map((c) => !!c.picked?.cross)).toEqual([false, true, false]);
  });
  it("a right-click means the lane only where clips are, and only where they can be edited", () => {
    const f = frame(spaced);
    expect([100, 195, 250].map((px) => menuSpotAt(f, px * DPR, BODY))).toMatchObject([{ on: "clip", near: 11 }, { on: "clip" }, { on: "gap" }]);
    expect(menuSpotAt(f, 200, RB - 1)).toBeNull();
    expect(menuSpotAt(frame(spaced, { edit: false }), 200, BODY)).toBeNull();
    expect(menuSpotAt(frame(spaced, { view: { pxps: 5 } }), 20, BODY)).toBe("far");
  });
  it("the open menu's line is at its place in the recording", () => {
    expect(frame(spaced, { spot: { tauId: "t13@3", at: asRef(14) } }).spot).toBe(400 * DPR);
    expect(frame(spaced, { spot: { tauId: "gone", at: asRef(14) } }).spot).toBeNull();
  });
});
