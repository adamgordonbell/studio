/** client-sections.test.ts — sections from markers, names cut to fit, and where the lane shows them. */
import { describe, expect, it } from "vitest";
import { asComp } from "../lib/clock-types.js";
import { sectionAt, sectionsOf } from "../lib/fst/sections.js";
import { fitPxps, layoutSegments } from "../lib/fst/layout.js";
import { ellipsize, wrapText } from "../client/fit-text.js";
import { foldFrame, foldHitAt, OVERB, RB, type FoldInputs } from "../client/fold-frame.js";
import { keptSeg, removedSeg } from "./view-segments.js";

const width = (s: string) => [...s].length * 10;
const mark = (text: string, compTime: number, inTauS = 0) => ({ text, compTime, inTauS });

describe("sections", () => {
  const s = sectionsOf([mark("Go", 5), mark("## The  Bitter\nLesson", 10, 2)], 60);
  it("each runs to the next, the last to the end; hashes and line breaks go", () => {
    expect(s).toEqual([{ text: "Go", t0: 5, t1: 12 }, { text: "The Bitter Lesson", t0: 12, t1: 60 }]);
  });
  it("before the first there is none; a start belongs to what it starts", () => {
    expect([0, 5, 11.9, 12, 99].map((t) => sectionAt(s, asComp(t)))).toEqual([-1, 0, 0, 1, 1]);
  });
  it("two at one place: the later holds it", () => {
    expect(sectionAt(sectionsOf([mark("Act", 5), mark("Scene", 5)], 60), asComp(5))).toBe(1);
  });
});

describe("a name cut to its room", () => {
  it("is whole when it fits, else ends in an ellipsis within the room", () => {
    expect([ellipsize("Move 37", 70, width), ellipsize("Move 37", 50, width), ellipsize("Move 37", 5, width)]).toEqual(["Move 37", "Move…", ""]);
  });
  it("wraps between words, and the last line allowed takes the cut", () => {
    expect(wrapText("Reward Is Enough: The Claim", 100, 4, width)).toEqual(["Reward Is", "Enough:", "The Claim"]);
    expect(wrapText("Reward Is Enough: The Claim", 100, 2, width)).toEqual(["Reward Is", "Enough: T…"]);
  });
  it("no line is ever wider than the room, whatever the heading", () => {
    for (const text of ["x".repeat(500), "a very long heading ".repeat(20).trim(), "🎙️ Ünïcode Überschrift", "one"])
      for (const room of [10, 60, 130, 900]) for (const line of wrapText(text, room, 4, width)) expect(width(line)).toBeLessThanOrEqual(room);
  });
});

describe("the lane", () => {
  const segs = [keptSeg(0, 600, 0), removedSeg(600, 700), keptSeg(700, 1300, 600)];
  const sections = sectionsOf([mark("Opening", 0), mark("A Heading With Rather a Lot of Words in It", 300), mark("End", 1190)], 1200);
  const frame = (pxps: number, o: Partial<FoldInputs> = {}, scrollX = 0) => {
    const opts = { pxps, collapse: true };
    return foldFrame({ view: { segs, ...layoutSegments(segs, opts), words: [], refClips: {}, scrollX, sel: -1, pick: null, ...opts }, size: { w: 2400, h: 520 },
      drag: null, hoverEdge: null, head: asComp(400), band: null, markers: [], cursor: -1, selection: null, sections, layers: { f_secnames: true, f_secshade: true }, edit: true, measure: (_f, t) => width(t), ...o });
  };
  it("the furthest out shows all of it", () => {
    expect(fitPxps(segs, true, 1200)).toBeCloseTo(1, 3);
  });
  it("from far out each section has its name, inside its own stretch; one too narrow has none", () => {
    const f = frame(1);
    expect(f.names.map((n) => n.lines.length > 0)).toEqual([true, true, false]);
    for (const { x, w, lines, box } of f.names) if (lines.length) { expect(box.x).toBeGreaterThanOrEqual(x); expect(box.x + box.w).toBeLessThanOrEqual(x + w); }
    expect(foldHitAt(f, f.names[1].box.x + 20, RB + 20)).toEqual({ kind: "section", i: 1 });
    expect(foldHitAt(f, f.names[1].box.x + 20, 500).kind, "under the name the wave still seeks").toBe("clip");
  });
  it("a name stays in view while its section does", () => {
    expect(frame(4, {}, 1500).names[0]).toMatchObject({ i: 1, box: { x: 0 } });
  });
  it("close enough to edit, the lane has no names on it", () => {
    expect(frame(14).names).toEqual([]);
  });
  it("names and shading are switched apart; every other section is shaded, whatever its size", () => {
    const at = (layers: Record<string, boolean>) => frame(1, { layers }).names.map((n) => [n.shade, n.lines.length > 0]);
    expect(at({ f_secshade: true })).toEqual([[true, false], [false, false], [true, false]]);
    expect(at({ f_secnames: true })).toEqual([[false, true], [false, true], [false, false]]);
    expect(at({})).toEqual([]);
    expect(foldHitAt(frame(1, { layers: { f_secshade: true } }), 700, RB + 20).kind, "no name there to press").toBe("clip");
  });
  it("the overview has every section at every zoom, with the lints off too, and says which is pressed", () => {
    for (const pxps of [1, 100]) {
      const f = frame(pxps);
      expect(f.overview?.cells.map((c) => c.i)).toEqual([0, 1, 2]);
      expect(foldHitAt(f, 1000, OVERB - 2)).toMatchObject({ kind: "overview", section: 1 });
    }
  });
  it("the current one is the playhead's, or the middle of the view's when that is scrolled away", () => {
    expect(frame(1).section).toBe(1);
    expect(frame(10, {}, 0).section, "head at 4000 px").toBe(0);
  });
  it("cut marks far out: labels never run into each other, and an hour of them is not drawn over the wave", () => {
    const skip = (duration: number) => ({ type: "collapsed-skip", playable: false, duration, sourceId: "seq", sourceStart: asComp(0), sourceEnd: asComp(duration) }) as unknown as (typeof segs)[number];
    const many = [0, 1, 2, 3, 40].flatMap((t, i, all) => [keptSeg(t, all[i + 1] ?? 60, t), skip(30)]);
    const at = (pxps: number) => { const opts = { pxps, collapse: true };
      return foldFrame({ view: { segs: many, ...layoutSegments(many, opts), words: [], refClips: {}, scrollX: 0, sel: -1, pick: null, ...opts }, size: { w: 2400, h: 520 }, drag: null, hoverEdge: null, head: asComp(0),
        band: null, markers: [], cursor: -1, selection: null, layers: {}, edit: true, measure: (_f, t) => width(t) }).clips.flatMap((c) => (c.body.kind === "mark" ? [c.body.label !== ""] : [])); };
    expect(at(20)).toEqual([true, true, true, true, true]);
    expect(at(10)).toEqual([true, false, false, true, true]);
    expect(at(1)).toEqual([]);
  });
  it("no headings: nothing of the kind", () => {
    expect(frame(1, { sections: [] })).toMatchObject({ names: [], section: -1, overview: null });
  });
});
