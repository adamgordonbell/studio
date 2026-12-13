/**
 * Screenshot cards and marks (docs/callouts.md): the two verbs' arguments, the card's layout beside the face and
 * its motion, finding text in OCR output, a mark's hand-drawn shape and draw-on, the ops evaluate() makes, and the
 * compile step that ties a mark to its card.
 */
import { describe, it, expect } from "vitest";
import { VERB_REGISTRY } from "../src/verb-registry";
import type { AnchorRef } from "../src/types/timeline";
import { CARD, cardPoint, cardState, layoutCard, zoomWindow, type CardEntry } from "../src/compositor/callout-card";
import { BOX, fitEllipse, markShape, trimStroke, hashSeed, type MarkProps } from "../src/compositor/callout-mark";
import { evaluateFrame } from "../src/compositor/evaluate";
import { findText, readingRows, type OcrResult } from "../src/tools/ocr";
import { applyCallouts } from "../src/callouts/resolve";
import type { Composition, Layer } from "../src/types/composition";
import type { DrawOp, FillOp, Op, Sources, StrokeOp } from "../src/compositor/types";

const anchor = { phrase: 0, index: 0 } as unknown as AnchorRef;
const act = (verb: string, args: Record<string, string>) =>
  VERB_REGISTRY[verb].toAction(anchor, args) as unknown as Record<string, unknown>;

describe("screenshot verb", () => {
  it("names the card after its file and takes its look", () => {
    const a = act("screenshot", { _target: "media/shots/pr-1234.png" });
    expect(a).toMatchObject({ verb: "screenshot", src: "media/shots/pr-1234.png", id: "pr-1234" });
    const b = act("screenshot", {
      _target: "a.png",
      id: "pr",
      place: "left",
      in: "slide",
      out: "fade",
      size: "0.5",
      push: "1.08",
      crop: "0,0.1,1,0.5",
      focus: "0.2,0.3",
      tilt: "-2",
      dim: "on",
    });
    expect(b).toMatchObject({
      id: "pr",
      place: "left",
      in: "slide",
      out: "fade",
      cardWidth: 0.5,
      push: 1.08,
      crop: [0, 0.1, 1, 0.5],
      focus: [0.2, 0.3],
      tilt: -2,
      dim: 0.45,
    });
  });
  it("refuses what it cannot draw", () => {
    expect(() => act("screenshot", { _target: "clip.mp4" })).toThrow(/image/);
    expect(() => act("screenshot", { _target: "a.png", place: "top" })).toThrow(/place=/);
    expect(() => act("screenshot", { _target: "a.png", crop: "0,0,1" })).toThrow(/crop=/);
    expect(() => act("screenshot", { _target: "a.png", scale: "2" })).toThrow(/no scale=/);
    expect(() => act("screenshot", { _target: "a.png", zoom: "2" })).toThrow(/zoom= takes on \| off/);
    expect(act("screenshot", { _target: "a.png", size: "auto", zoom: "on" })).toMatchObject({
      cardWidth: "auto",
      markZoom: true,
    });
    expect(act("screenshot", { _target: "a.png" }).markZoom).toBeUndefined();
  });
  it("is timed like an overlay, holding 4 s by default", () => {
    expect(VERB_REGISTRY.screenshot.timing).toBe("pad+dur");
    expect(VERB_REGISTRY.screenshot.defaultDurationMs).toBe(4000);
  });
});

describe("mark verb", () => {
  it("draws on a card until it goes, or on the frame", () => {
    expect(act("mark", { _target: "circle", on: "pr", text: "kubectl apply" })).toMatchObject({
      kind: "circle",
      on: "pr",
      text: "kubectl apply",
      untilCard: true,
    });
    const f = act("mark", { _target: "box", at: "0.1,0.2,0.3,0.1" });
    expect(f).toMatchObject({ on: "frame", rect: [0.1, 0.2, 0.3, 0.1] });
    expect(f.untilCard).toBeUndefined();
    expect(act("mark", { _target: "underline", on: "pr", rect: "0,0,1,0.1", dur: "1" }).untilCard).toBeUndefined();
    expect(act("mark", { _target: "arrow", to: "0.5,0.5", from: "0.1,0.9" })).toMatchObject({
      to: [0.5, 0.5],
      from: [0.1, 0.9],
    });
  });
  it("needs a kind and a target", () => {
    expect(() => act("mark", { _target: "squiggle", rect: "0,0,1,1" })).toThrow(/arrow \| circle/);
    expect(() => act("mark", { _target: "circle" })).toThrow(/target/);
    expect(() => act("mark", { _target: "circle", to: "0.5,0.5", rect: "0,0,1,1" })).toThrow(/to=/);
  });
});

describe("card layout", () => {
  const crop = { x: 0, y: 0, w: 1600, h: 900 };
  it("goes beside the face on the side with more room, clear of it", () => {
    const face = { x: 500, y: 250, w: 300, h: 380 };
    const lay = layoutCard({ src: "a.png", id: "a" }, crop, face, 1920, 1080);
    expect(lay.side).toBe("right");
    expect(lay.box.x).toBeGreaterThan(face.x + face.w);
    expect(lay.box.x + lay.box.w).toBeLessThanOrEqual(1920 - CARD.margin * 1920 + 0.01);
    const mirrored = layoutCard({ src: "a.png", id: "a" }, crop, { ...face, x: 1920 - 800 }, 1920, 1080);
    expect(mirrored.side).toBe("left");
    expect(mirrored.box.x + mirrored.box.w).toBeLessThan(1920 - 800);
  });
  it("keeps a usable width when the face leaves little room, and goes in the middle without a face", () => {
    const lay = layoutCard({ src: "a.png", id: "a" }, crop, { x: 760, y: 200, w: 400, h: 500 }, 1920, 1080);
    expect(lay.box.w).toBeGreaterThanOrEqual(CARD.minSideWidth * 1920 - 0.01);
    const mid = layoutCard({ src: "a.png", id: "a" }, crop, undefined, 1920, 1080);
    expect(mid.side).toBe("center");
    expect(mid.box.x + mid.box.w / 2).toBeCloseTo(960);
    expect(mid.box.w).toBeCloseTo(CARD.centerWidth * 1920);
  });
  it("fits a tall image to the height", () => {
    const tall = layoutCard(
      { src: "a.png", id: "a", place: "center" },
      { x: 0, y: 0, w: 800, h: 1600 },
      undefined,
      1920,
      1080,
    );
    expect(tall.box.h).toBeCloseTo(CARD.maxHeight * 1080);
    expect(tall.box.w / tall.box.h).toBeCloseTo(0.5);
  });
  it("on a 9:16 frame goes across the frame under the chin, whatever side was asked", () => {
    // a webcam take cropped to 9:16: the face fills the middle, no room beside it
    const face = { x: 260, y: 330, w: 560, h: 620 };
    for (const place of [undefined, "left", "right"] as const) {
      const lay = layoutCard({ src: "a.png", id: "a", place }, crop, face, 1080, 1920);
      expect(lay.side).toBe("center");
      expect(lay.box.y).toBeGreaterThan(face.y + face.h);
      expect(lay.box.w).toBeGreaterThanOrEqual(0.8 * 1080);
      expect(lay.box.x).toBeGreaterThanOrEqual(0);
      expect(lay.box.x + lay.box.w).toBeLessThanOrEqual(1080);
      expect(lay.box.y + lay.box.h).toBeLessThanOrEqual(CARD.portrait.bottom * 1920 + 0.01);
    }
  });
});

const sources: Sources = {
  "head.mp4": { width: 1920, height: 1080, fps: 30, frames: 9000 },
  "shot.png": { width: 1600, height: 900, fps: 0, still: true },
};
const ctx = { width: 1920, height: 1080, fps: 30, sources, picturesAt: () => [] as DrawOp[] };

describe("card motion", () => {
  const card = (props: Partial<CardEntry["props"]> = {}): CardEntry => ({
    startMs: 1000,
    endMs: 5000,
    props: { src: "shot.png", id: "s", place: "right", ...props },
  });
  it("pops in, pushes in over its life and pops out", () => {
    const e = card();
    expect(cardState(e, 999, ctx)).toBeNull();
    const first = cardState(e, 1000, ctx)!;
    expect(first.opacity).toBe(0);
    expect(first.scale).toBeCloseTo(CARD.pop.from, 2);
    const settled = cardState(e, 2000, ctx)!;
    expect(settled.opacity).toBe(1);
    const late = cardState(e, 4500, ctx)!;
    expect(late.scale).toBeGreaterThan(settled.scale);
    expect(late.scale).toBeLessThanOrEqual(CARD.push + 1e-9);
    const leaving = cardState(e, 4980, ctx)!;
    expect(leaving.opacity).toBeLessThan(0.5);
    expect(cardState(e, 5000, ctx)).toBeNull();
  });
  it("slides in from its side with motion blur, and dims behind itself", () => {
    const e = card({ in: "slide", dim: 0.5 });
    const start = cardState(e, 1000, ctx)!;
    const rest = cardState(e, 2500, ctx)!;
    expect(start.dst.x).toBeGreaterThan(1920);
    expect(cardState(e, 1100, ctx)!.blur).toBeDefined();
    expect(rest.blur).toBeUndefined();
    expect(start.dim).toBe(0);
    expect(rest.dim).toBeCloseTo(0.5);
  });
  it("maps a point of the card through its turn", () => {
    const s = cardState(card({ tilt: 90, in: "cut", push: 1 }), 2000, ctx)!;
    const [x, y] = cardPoint(s, 1, 0.5);
    // the middle of the right edge, turned 90° clockwise, is the middle of the bottom edge
    expect(x).toBeCloseTo(s.dst.x + s.dst.w / 2);
    expect(y).toBeCloseTo(s.dst.y + s.dst.h / 2 + s.dst.w / 2);
  });
});

describe("finding text", () => {
  const ocr: OcrResult = {
    analyser: "t",
    image: "x.png",
    width: 1000,
    height: 500,
    lines: [
      // one row, split by Vision into fragments, out of order
      { text: "at", conf: 1, box: [0.4, 0.5, 0.03, 0.04], words: [{ text: "at", box: [0.4, 0.5, 0.03, 0.04] }] },
      {
        text: "Value '$LATEST'",
        conf: 1,
        box: [0.1, 0.5, 0.25, 0.04],
        words: [
          { text: "Value", box: [0.1, 0.5, 0.09, 0.04] },
          { text: "'$LATEST'", box: [0.2, 0.5, 0.15, 0.04] },
        ],
      },
      {
        text: "CAN'T USE $LATEST",
        conf: 1,
        box: [0.6, 0.1, 0.3, 0.04],
        words: [
          { text: "CAN'T", box: [0.6, 0.1, 0.08, 0.04] },
          { text: "USE", box: [0.7, 0.1, 0.06, 0.04] },
          { text: "$LATEST", box: [0.78, 0.1, 0.12, 0.04] },
        ],
      },
    ],
  };
  it("reads rows top to bottom and fragments left to right", () => {
    const rows = readingRows(ocr).map((r) => r.words.map((w) => w.text).join(" "));
    expect(rows).toEqual(["CAN'T USE $LATEST", "Value '$LATEST' at"]);
  });
  it("finds a phrase across fragments, case not minded", () => {
    const b = findText(ocr, "value '$latest' AT")!;
    expect(b[0]).toBeCloseTo(0.1);
    expect(b[0] + b[2]).toBeCloseTo(0.43);
  });
  it("takes part of a word by its characters, and counts matches in reading order", () => {
    const first = findText(ocr, "$LATEST")!;
    expect(first[0]).toBeCloseTo(0.78);
    const second = findText(ocr, "$LATEST", 2)!;
    // '$LATEST' is 9 characters; $LATEST is the 2nd to the 8th
    expect(second[0]).toBeCloseTo(0.2 + 0.15 / 9);
    expect(second[2]).toBeCloseTo((0.15 * 7) / 9);
    expect(findText(ocr, "$LATEST", 3)).toBeUndefined();
    expect(findText(ocr, "kubectl")).toBeUndefined();
  });
});

describe("mark shapes", () => {
  const space = { x: 100, y: 100, w: 800, h: 450 };
  const p = (kind: MarkProps["kind"], extra: Partial<MarkProps> = {}): MarkProps => ({
    kind,
    on: "frame",
    target: [0.4, 0.4, 0.2, 0.06],
    ...extra,
  });
  it("is the same for the same seed and differs for another", () => {
    const a = markShape(p("circle"), space, 7)!;
    expect(markShape(p("circle"), space, 7)).toEqual(a);
    expect(markShape(p("circle"), space, 8)).not.toEqual(a);
  });
  it("circles the target with a loop that goes a little past round", () => {
    const s = markShape(p("circle"), space, hashSeed("x"))!;
    const pts = s.strokes[0].pts;
    const xs = pts.map((q) => q[0]);
    const ys = pts.map((q) => q[1]);
    // the target is x 420..580, y 280..307 in space px: the loop is round it
    expect(Math.min(...xs)).toBeLessThan(420);
    expect(Math.max(...xs)).toBeGreaterThan(580);
    expect(Math.min(...ys)).toBeLessThan(280);
    expect(Math.max(...ys)).toBeGreaterThan(307);
  });
  it("draws an arrow's shaft before its head, ending at the target's edge", () => {
    const s = markShape(p("arrow"), space, 3)!;
    expect(s.strokes.map((x) => x.span)).toEqual([
      [0, 0.7],
      [0.7, 0.85],
      [0.85, 1],
    ]);
    const tip = s.strokes[0].pts.at(-1)!;
    // near the target box (420..580 × 280..307), not inside it
    expect(tip[0] > 400 && tip[0] < 600 && tip[1] > 260 && tip[1] < 330).toBe(true);
    expect(tip[0] > 420 && tip[0] < 580 && tip[1] > 280 && tip[1] < 307).toBe(false);
  });
  it("is a flat band for the highlighter", () => {
    const s = markShape(p("highlight"), space, 1)!;
    expect(s.cap).toBe("butt");
    expect(new Set(s.strokes[0].widths).size).toBe(1);
  });
  it("fits a box round its target plus a few px, however tall the target, and keeps it on the card", () => {
    // how far the stroke reaches past the target (space px) on each side: left, top, right, bottom
    const reach = (target: [number, number, number, number], extra: Partial<MarkProps> = {}) => {
      const pts = markShape(p("box", { target, ...extra }), space, 5)!.strokes.flatMap((k) => k.pts);
      const xs = pts.map((q) => q[0]);
      const ys = pts.map((q) => q[1]);
      const t = { x: space.x + target[0] * space.w, y: space.y + target[1] * space.h };
      const w = target[2] * space.w;
      const h = target[3] * space.h;
      return {
        sides: [t.x - Math.min(...xs), t.y - Math.min(...ys), Math.max(...xs) - t.x - w, Math.max(...ys) - t.y - h],
        xs,
        ys,
      };
    };
    // the most a side reaches: the pad, the run past a corner, the hand's jitter
    const most = BOX.maxPad + BOX.maxOver + BOX.jitter;
    for (const target of [
      [0.4, 0.4, 0.2, 0.06], // a word
      [0.55, 0.2, 0.3, 0.35], // a rect round two rows
      [0.15, 0.15, 0.7, 0.7], // most of the card
    ] as [number, number, number, number][]) {
      const { sides } = reach(target);
      for (const d of sides) {
        expect(d, JSON.stringify(target)).toBeGreaterThan(0);
        expect(d, JSON.stringify(target)).toBeLessThanOrEqual(most);
      }
    }
    // the shape a word sits on (a pill) is padded by the word's height, not the pill's
    const pill = reach([0.3, 0.3, 0.3, 0.3], { textH: 0.04 }).sides;
    expect(Math.min(...pill)).toBeLessThan(BOX.maxPad);
    // a target at the card's edge: the box stays on the card
    const edge = reach([0, 0, 1, 1]);
    expect(Math.min(...edge.xs)).toBeGreaterThanOrEqual(space.x);
    expect(Math.max(...edge.xs)).toBeLessThanOrEqual(space.x + space.w);
    expect(Math.min(...edge.ys)).toBeGreaterThanOrEqual(space.y);
    expect(Math.max(...edge.ys)).toBeLessThanOrEqual(space.y + space.h);
  });
  it("trims a stroke by arc length", () => {
    const pts: [number, number][] = [
      [0, 0],
      [10, 0],
      [20, 0],
    ];
    const half = trimStroke(pts, [1, 2, 3], 0.25);
    expect(half.pts).toEqual([
      [0, 0],
      [5, 0],
    ]);
    expect(half.widths[1]).toBeCloseTo(1.5);
    expect(trimStroke(pts, [1, 2, 3], 0).pts).toEqual([]);
    expect(trimStroke(pts, [1, 2, 3], 1).pts).toHaveLength(3);
  });
});

const theme = {
  fg: "#fff",
  bg: "#121212",
  accent: "#000",
  secondary: "#000",
  primary: "#000",
  panelBg: "#000",
  titleBg: "#000",
  titleText: "#fff",
  font: "Inter",
};
const camera: Layer = {
  name: "video",
  zIndex: 0,
  continuous: true,
  entries: [
    { startMs: 0, endMs: 10_000, component: "video", props: { src: "head.mp4", layout: "full", sourceStartMs: 0 } },
  ],
};
const cardProps = { src: "shot.png", id: "pr", place: "right", dim: 0.4, markZoom: true };
const callouts = (markProps: Record<string, unknown>): Layer => ({
  name: "screenshot",
  zIndex: 6,
  entries: [
    { startMs: 1000, endMs: 5000, component: "screenshot", props: cardProps },
    { startMs: 2000, endMs: 3000, component: "mark", props: markProps },
  ],
});
const comp = (layers: Layer[]): Composition => ({ durationMs: 10_000, width: 1920, height: 1080, theme, layers });

describe("callouts in the draw list", () => {
  it("draws the dim, the card and a mark over the camera", () => {
    const c = applyCallouts(
      comp([camera, callouts({ kind: "underline", on: "pr", rect: [0.1, 0.5, 0.5, 0.05], untilCard: true })]),
      { projectDir: "/nowhere", outDir: "/nowhere/out" },
    );
    const mark = c.layers[1].entries[1];
    expect(mark.endMs).toBe(5000);
    // the card zooms to its mark, landing as the mark starts; the mark carries the same props
    const card = c.layers[1].entries[0];
    expect(card.props).toMatchObject({
      ...cardProps,
      zoom: { atMs: 2000, region: [0.1, 0.5, 0.5, 0.09], textH: 0.05 },
    });
    expect((mark.props as MarkProps).card?.props).toBe(card.props);
    const ops: Op[] = evaluateFrame(c, 90, { sources }).ops; // 3 s: the card is up, the mark drawn
    expect(ops.map((o) => `${o.kind ?? "picture"}:${o.component}`)).toEqual([
      "picture:video",
      "fill:screenshot",
      "picture:screenshot",
      "stroke:mark",
    ]);
    const dim = ops[1] as FillOp;
    expect(dim.opacity).toBeCloseTo(0.4);
    const pic = ops[2] as DrawOp;
    expect(pic.still).toBe(true);
    expect(pic.shadow).toBeDefined();
    expect(pic.cornerRadius.rx).toBeGreaterThan(10);
    const stroke = ops[3] as StrokeOp;
    // the underline is under the target, in the card's box
    const xs = stroke.paths[0].points.filter((_, i) => i % 2 === 0);
    expect(Math.min(...xs)).toBeGreaterThan(pic.dst.x);
    expect(Math.max(...xs)).toBeLessThan(pic.dst.x + pic.dst.w);
    // zoomed in: the picture shows only part of the image
    expect(pic.crop.w).toBeLessThan(1600);
    expect(stroke.shadow).toBeDefined();
    // before the mark's word, only the card
    expect(evaluateFrame(c, 45, { sources }).ops.some((o) => o.kind === "stroke")).toBe(false);
  });
  it("draws on over time", () => {
    const c = applyCallouts(
      comp([camera, callouts({ kind: "circle", on: "pr", rect: [0.3, 0.3, 0.2, 0.1], untilCard: true })]),
      {
        projectDir: "/nowhere",
        outDir: "/nowhere/out",
      },
    );
    const len = (n: number) =>
      evaluateFrame(c, n, { sources }).ops.find((o) => o.kind === "stroke")?.paths[0].points.length ?? 0;
    expect(len(61)).toBeGreaterThan(0);
    expect(len(61)).toBeLessThan(len(66));
    expect(len(66)).toBeLessThanOrEqual(len(80));
  });
  it("refuses a mark on a card that is not there", () => {
    expect(() =>
      applyCallouts(comp([camera, callouts({ kind: "box", on: "nope", rect: [0, 0, 1, 1] })]), {
        projectDir: "/nowhere",
        outDir: "/nowhere/out",
      }),
    ).toThrow(/no screenshot has id=nope \(ids: pr\)/);
  });
  it("draws a frame mark on its own clock", () => {
    const c = comp([
      camera,
      {
        name: "m",
        zIndex: 6,
        entries: [
          {
            startMs: 0,
            endMs: 2000,
            component: "mark",
            props: { kind: "box", on: "frame", target: [0.1, 0.1, 0.2, 0.1] },
          },
        ],
      },
    ]);
    const at = (n: number) => evaluateFrame(c, n, { sources }).ops.find((o) => o.kind === "stroke");
    expect(at(30)!.opacity).toBe(1);
    expect(at(58)!.opacity).toBeLessThan(1);
  });
});

describe("zooming to the marks", () => {
  it("only when asked: by default a card shows its crop as it is", () => {
    const plain = { ...cardProps, markZoom: undefined };
    const layer: Layer = {
      ...callouts({ kind: "underline", on: "pr", rect: [0.1, 0.5, 0.5, 0.05], untilCard: true }),
    };
    layer.entries[0] = { ...layer.entries[0], props: plain };
    const c = applyCallouts(comp([camera, layer]), { projectDir: "/nowhere", outDir: "/nowhere/out" });
    expect((c.layers[1].entries[0].props as { zoom?: unknown }).zoom).toBeUndefined();
  });
  it("goes as far in as puts the text at the height it wants, keeping the region in view", () => {
    // text 3% of a 600 px tall card is 18 px: 2× gives 36 px, 3.4% of 1080
    const w = zoomWindow({ atMs: 0, region: [0.4, 0.4, 0.2, 0.03], textH: 0.03 }, 600, 1080)!.window;
    expect(1 / w[2]).toBeCloseTo((CARD.zoom.textH * 1080) / (0.03 * 600), 3);
    expect(w[0]).toBeLessThan(0.4);
    expect(w[0] + w[2]).toBeGreaterThan(0.6);
    // a wide region holds the zoom back
    const wide = zoomWindow({ atMs: 0, region: [0.05, 0.4, 0.9, 0.03], textH: 0.03 }, 600, 1080);
    expect(wide).toBeUndefined();
    // big text needs none
    expect(zoomWindow({ atMs: 0, region: [0.4, 0.4, 0.1, 0.1], textH: 0.1 }, 600, 1080)).toBeUndefined();
  });
  it("eases in before the mark and holds; with no time before it, opens zoomed", () => {
    const zoom = { atMs: 3000, region: [0.6, 0.7, 0.2, 0.04] as [number, number, number, number], textH: 0.03 };
    const e: CardEntry = { startMs: 1000, endMs: 6000, props: { src: "shot.png", id: "z", place: "right", zoom } };
    expect(cardState(e, 1500, ctx)!.view).toEqual([0, 0, 1, 1]);
    const mid = cardState(e, 2650, ctx)!.view;
    expect(mid[2]).toBeLessThan(1);
    const held = cardState(e, 3000, ctx)!;
    const later = cardState(e, 5000, ctx)!;
    expect(held.view).toEqual(later.view);
    expect(held.view[2]).toBeLessThan(mid[2]);
    expect(held.crop.w).toBeCloseTo(1600 * held.view[2]);
    const early: CardEntry = { ...e, props: { ...e.props, zoom: { ...zoom, atMs: 1200 } } };
    expect(cardState(early, 1000, ctx)!.view[2]).toBeLessThan(1);
  });
  it("blurs a slide only a little", () => {
    const e: CardEntry = {
      startMs: 1000,
      endMs: 5000,
      props: { src: "shot.png", id: "s", place: "right", in: "slide" },
    };
    for (let t = 1000; t < 1500; t += 33) {
      const b = cardState(e, t, ctx)!.blur;
      if (b) expect(Math.max(b.sigmaX, b.sigmaY)).toBeLessThanOrEqual(CARD.slideBlur.max);
    }
  });
});

describe("a circle round a word in a line", () => {
  it("keeps 0.35 text heights clear of the word, and its ring off the lines above and below", () => {
    // "More than 40% of": 40% is 100 px wide, 50 tall, a line of text 30 px above and below it
    const t = { x: 500, y: 300, w: 100, h: 50 };
    const avoid = [
      { x: 380, y: 300, w: 106, h: 50 },
      { x: 614, y: 300, w: 50, h: 50 },
      { x: 400, y: 380, w: 300, h: 50 },
      { x: 400, y: 220, w: 300, h: 50 },
    ];
    const { rx, ry } = fitEllipse(t, 8, avoid, { textH: 50 });
    expect(rx).toBeGreaterThanOrEqual(50 + 0.35 * 50 - 1e-9);
    expect(ry).toBeGreaterThanOrEqual(25 + 0.35 * 50 - 1e-9);
    // round the corners too
    expect((56 * 56) / (rx * rx) + (31 * 31) / (ry * ry)).toBeLessThanOrEqual(1.0001);
    // it does not grow into the lines above and below when it need not
    expect(cy(t) + ry).toBeLessThan(380 + 25);
  });
});

const cy = (t: { y: number; h: number }) => t.y + t.h / 2;

describe("a zoom snapped to whole lines", () => {
  const lines: [number, number, number, number][] = [
    [0.05, 0.3, 0.5, 0.04],
    [0.05, 0.36, 0.35, 0.04],
    [0.05, 0.42, 0.45, 0.04],
  ];
  it("widens to take in the lines it shows whole, with no fade", () => {
    const z = zoomWindow({ atMs: 0, region: [0.2, 0.36, 0.1, 0.04], textH: 0.03, lines }, 500, 1080)!;
    const [x, , w] = z.window;
    expect(z.fade).toBeUndefined();
    expect(x).toBeLessThanOrEqual(0.05);
    expect(x + w).toBeGreaterThanOrEqual(0.55);
  });
  it("fades the edge that cuts a line too long to fit, keeping the left edge", () => {
    const long: [number, number, number, number][] = [
      [0.02, 0.5, 0.96, 0.02],
      [0.02, 0.53, 0.9, 0.02],
    ];
    const z = zoomWindow({ atMs: 0, region: [0.1, 0.5, 0.1, 0.02], textH: 0.02, lines: long }, 500, 1080)!;
    expect(z.window[0]).toBeLessThanOrEqual(0.02);
    expect(z.fade?.right).toBe(CARD.zoom.fade);
    expect(z.fade?.left).toBeUndefined();
  });
  it("moves its bottom edge off a line it would cut", () => {
    const z = zoomWindow({ atMs: 0, region: [0.2, 0.3, 0.1, 0.04], textH: 0.04, lines }, 400, 1080)!;
    const bottom = z.window[1] + z.window[3];
    for (const l of lines) expect(bottom > l[1] && bottom < l[1] + l[3]).toBe(false);
  });
});

describe("an arrow near the card's edge", () => {
  it("stays on the card, coming from the side with room", () => {
    const space = { x: 0, y: 0, w: 900, h: 400 };
    const p: MarkProps = { kind: "arrow", on: "c", target: [0.82, 0.45, 0.15, 0.06] };
    for (const seed of [1, 2, 3, 4, 5]) {
      const s = markShape(p, space, seed)!;
      for (const st of s.strokes)
        for (const [x, y] of st.pts) {
          expect(x).toBeGreaterThan(0);
          expect(x).toBeLessThan(900);
          expect(y).toBeGreaterThan(0);
          expect(y).toBeLessThan(400);
        }
    }
  });
});

describe("an underline", () => {
  it("sits tight under the text, and never down at the card's edge", () => {
    const space = { x: 0, y: 0, w: 1000, h: 500 };
    const ys = (target: [number, number, number, number]) =>
      markShape({ kind: "underline", on: "c", target }, space, 3)!.strokes[0].pts.map((p) => p[1]);
    // a 40 px box at y 200..240: baseline near 232, the line about 0.15 text heights below it
    const mid = ys([0.1, 0.4, 0.3, 0.08]);
    const y = mid.reduce((a, b) => a + b, 0) / mid.length;
    expect(y).toBeGreaterThan(232);
    expect(y).toBeLessThan(250);
    // text on the card's last row: the line stays inside the card
    for (const v of ys([0.1, 0.88, 0.3, 0.08])) expect(v).toBeLessThan(500 - 5);
    // with no room below, it still stays under the baseline rather than striking through the text
    for (const v of ys([0.1, 0.92, 0.3, 0.08])) expect(v).toBeGreaterThan(460 + 0.8 * 40);
  });
});
