import { describe, it, expect } from "vitest";
import { VERB_REGISTRY, parseCueArgs } from "../src/verb-registry";
import type { AnchorRef } from "../src/types/timeline";
import type { ShapedLine } from "../src/compositor/type-layout";
import { CARD, layoutCard, type CardCoverage } from "../src/compositor/photo-card-layout";
import { cameraAt, cardGrid, coverCrop, MOVE, photoCardOps, type PhotoCardProps } from "../src/compositor/photo-card";
import { evaluateFrame } from "../src/compositor/evaluate";
import type { Composition, LayerEntry } from "../src/types/composition";
import type { OccluderOp, TextOp } from "../src/compositor/types";

const anchor = { phrase: 0, index: 0 } as unknown as AnchorRef;
const W = 1920;
const H = 1080;

/** A line of capitals 0.7 em wide each, a space between words (no ink). */
function shaped(text: string): ShapedLine {
  let x = 0;
  const glyphs = Array.from(text).map((ch, i) => {
    const g =
      ch === " " ? { id: 3, x } : { id: 40 + i, x, ink: [0, 0.7, 0.7, 0.7] as [number, number, number, number] };
    x += ch === " " ? 0.25 : 0.72;
    return g;
  });
  return { text, font: "Montserrat-Black.ttf", capEm: 0.7, glyphs };
}

/** A person over card space: a head (a disc) on shoulders, and one raised arm left of the head. */
function person(): CardCoverage {
  const cell = 10;
  const w = W / cell;
  const h = H / cell;
  const px = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const X = x * cell + 5;
      const Y = y * cell + 5;
      const head = (X - 960) ** 2 + (Y - 420) ** 2 < 120 ** 2;
      const body = Y > 560 && Math.abs(X - 960) < 300;
      const arm = X > 640 && X < 720 && Y > 80 && Y < 600;
      if (head || body || arm) px[y * w + x] = 255;
    }
  return { w, h, cell, px };
}
const FACE = { x: 880, y: 330, w: 160, h: 180 };

describe("photo-card verb", () => {
  const card = (raw: string) =>
    VERB_REGISTRY["photo-card"].toAction(anchor, parseCueArgs(raw)) as unknown as Record<string, unknown>;

  it("takes the image, then the lines; the first line behind by default", () => {
    const a = card('media/fury.jpg "TYSON / FURY"');
    expect(a.src).toBe("media/fury.jpg");
    expect(a.lines).toEqual(["TYSON", "FURY"]);
    expect(a.backLines).toEqual([0]);
  });
  it("reads behind= as line numbers, zoom= as a range, the moves and the rest", () => {
    const a = card(
      'p.jpg "ANTHONY / JOSHUA" behind=1,2 zoom=1.05..1.2 in=whip out=focus parallax=0.2 drift=0.02,-0.01 origin="40% 30%" blur=off',
    );
    expect(a.backLines).toEqual([0, 1]);
    expect(a.push).toEqual([1.05, 1.2]);
    expect(a.in).toBe("whip");
    expect(a.out).toBe("focus");
    expect(a.parallax).toBe(0.2);
    expect(a.drift).toEqual([0.02, -0.01]);
    expect(a.zoomOrigin).toEqual([0.4, 0.3]);
    expect(a.blur).toBe(false);
    expect(card('p.jpg "A / B" zoom=1.1').push).toEqual([1, 1.1]);
    expect(card('p.jpg "A / B" behind=none').backLines).toEqual([]);
  });
  it("refuses what it cannot draw", () => {
    expect(() => card('"A / B"')).toThrow(/needs an image/);
    expect(() => card('p.jpg "A / B" behind=3')).toThrow(/behind=/);
    expect(() => card('p.jpg "A / B" in=spin')).toThrow(/in=/);
    expect(() => card('p.jpg "A / B" zoom=big')).toThrow(/zoom=/);
    expect(() => card('p.jpg "A / B" parallax=2')).toThrow(/parallax=/);
  });
});

describe("photo-card layout", () => {
  const visible = { x: 0, y: 0, w: W, h: H };

  it("puts the behind line where the person clips it, inside the band, its ends clear", () => {
    const lay = layoutCard([shaped("TYSON"), shaped("FURY")], [true, false], person(), {
      W,
      H,
      visible,
      face: FACE,
      person: { x: 640, y: 80, w: 620, h: 1000 },
    });
    expect(lay.fallback).toBeUndefined();
    const [back, front] = lay.report;
    expect(back.behind).toBe(true);
    expect(back.hidden).toBeGreaterThanOrEqual(CARD.hidden[0]);
    expect(back.hidden).toBeLessThanOrEqual(CARD.hidden[1]);
    expect(back.letters.length).toBeLessThanOrEqual(1);
    expect(back.letters.join()).not.toMatch(/\((1|5)\)/);
    // the front line under it, clear of the face
    expect(front.behind).toBe(false);
    const f = lay.lines[1];
    expect(f.baseline).toBeGreaterThan(lay.lines[0].baseline + CARD.gapMin * lay.capH * 0.55);
    const overFace =
      f.inkR > FACE.x && f.inkL < FACE.x + FACE.w && f.baseline > FACE.y && f.baseline - f.capH < FACE.y + FACE.h;
    expect(overFace).toBe(false);
  });
  it("keeps every line inside what the camera shows", () => {
    const v = { x: 200, y: 100, w: 1500, h: 850 };
    const lay = layoutCard([shaped("ANTHONY"), shaped("JOSHUA")], [true, true], person(), { W, H, visible: v });
    for (const l of lay.lines) {
      expect(l.inkL).toBeGreaterThanOrEqual(v.x);
      expect(l.inkR).toBeLessThanOrEqual(v.x + v.w);
      expect(l.baseline - l.capH).toBeGreaterThanOrEqual(v.y);
      expect(l.baseline).toBeLessThanOrEqual(v.y + v.h);
    }
  });
  it("without a matte, stacks the lines in front", () => {
    const lay = layoutCard([shaped("A NAME"), shaped("SURNAME")], [false, false], undefined, { W, H, visible });
    expect(lay.lines.every((l) => !l.behind)).toBe(true);
  });
});

describe("photo-card camera", () => {
  const p: PhotoCardProps = { src: "p.jpg", lines: ["A"], backLines: [0], push: [1, 1.2] };
  const o: [number, number] = [960, 400];

  it("pushes in over the card and settles from the entrance", () => {
    const mid = cameraAt(p, 1.25, 2.5, o, W, H);
    expect(mid.s).toBeCloseTo(1.1, 5);
    const start = cameraAt(p, 0, 2.5, o, W, H);
    expect(start.s).toBeCloseTo(1 + MOVE.zoomIn, 5);
    expect(start.opacity).toBe(0);
    const out = cameraAt(p, 2.5 - 0.01, 2.5, o, W, H);
    expect(out.s).toBeGreaterThan(1.2);
  });
  it("whips in from below and out to the left", () => {
    const q = { ...p, in: "whip" as const, out: "whip" as const };
    expect(cameraAt(q, 0, 2, o, W, H).d[1]).toBeCloseTo(MOVE.whipIn * H, 3);
    expect(cameraAt(q, 2, 2, o, W, H).d[0]).toBeCloseTo(-MOVE.whipOut * W, 3);
    expect(cameraAt(q, 1, 2, o, W, H).opacity).toBe(1);
  });
  it("keeps the drift to what leaves the frame covered", () => {
    const c = cameraAt({ ...p, in: "cut", out: "cut", drift: [0.5, 0] }, 2, 2, o, W, H);
    // at scale 1.2 about x 960 the picture reaches 192 px past each side: no more drift than that
    expect(c.d[0]).toBeLessThanOrEqual(0.2 * 960 + 1e-6);
  });
  it("moves the photo less than the person with parallax", () => {
    const c = cameraAt({ ...p, parallax: 0.5, in: "cut", out: "cut" }, 2, 2, o, W, H);
    expect(c.sBg - 1).toBeCloseTo((c.s - 1) * 0.5, 6);
  });
});

describe("photo-card ops", () => {
  const props = (over: Partial<PhotoCardProps> = {}): PhotoCardProps => ({
    src: "p.jpg",
    lines: ["TYSON", "FURY"],
    backLines: [0],
    shaped: [shaped("TYSON"), shaped("FURY")],
    matte: { src: "m.png", size: [1920, 1080], person: [640, 80, 620, 1000], faces: [[880, 330, 160, 180]] },
    grid: (() => {
      const g = person();
      return { w: g.w, h: g.h, cell: g.cell, px: Buffer.from(g.px).toString("base64") };
    })(),
    ...over,
  });
  const ctx = {
    width: W,
    height: H,
    fps: 30,
    sources: { "p.jpg": { width: 1920, height: 1080, fps: 0, still: true } },
  };
  const entry = (p: PhotoCardProps): LayerEntry =>
    ({ startMs: 0, endMs: 2500, component: "photo-card", props: p }) as unknown as LayerEntry;
  const where = { z: 8, layer: "cards", entry: 0 };

  it("draws the photo, the line behind, the person (a still matte), then the line in front", () => {
    const ops = photoCardOps(entry(props()), where, 1200, ctx);
    expect(ops.map((o) => o.kind ?? "picture")).toEqual(["picture", "text", "occluder", "text"]);
    const occ = ops[2] as OccluderOp;
    expect(occ.matte).toMatchObject({ src: "m.png", still: true, name: "person" });
    expect(occ.dst).toEqual((ops[0] as { dst: unknown }).dst);
    expect((ops[1] as TextOp).font).toBe("Montserrat-Black.ttf");
  });
  it("draws several instants in averaging layers while the camera moves fast, once when it holds", () => {
    const moving = photoCardOps(entry(props()), where, 34, ctx);
    const pictures = moving.filter((o) => o.kind === undefined);
    expect(pictures.length).toBeGreaterThan(1);
    expect(pictures.map((o) => o.layers?.at(-1)?.opacity)).toEqual(
      pictures.map((_, k) => Math.round(1000 / (k + 1)) / 1000),
    );
    const still = photoCardOps(entry(props({ push: [1, 1] })), where, 1200, ctx);
    expect(still.filter((o) => o.kind === undefined)).toHaveLength(1);
    expect(
      photoCardOps(entry(props({ blur: false })), where, 34, ctx).filter((o) => o.kind === undefined),
    ).toHaveLength(1);
  });
  it("is drawn by evaluate(), unshaped cards drawing nothing yet", () => {
    const composition = {
      width: W,
      height: H,
      durationMs: 3000,
      theme: { bg: "#000" },
      layers: [{ name: "cards", zIndex: 8, entries: [entry(props())] }],
    } as unknown as Composition;
    const frame = evaluateFrame(composition, 36, { sources: ctx.sources });
    expect(frame.ops.some((o) => o.kind === "occluder")).toBe(true);
    const bare = {
      ...composition,
      layers: [{ name: "cards", zIndex: 8, entries: [entry(props({ shaped: undefined }))] }],
    };
    expect(evaluateFrame(bare as unknown as Composition, 36, { sources: ctx.sources }).ops).toHaveLength(0);
  });
});

describe("photo-card crop and grid", () => {
  it("covers the frame, centred on the face", () => {
    const c = coverCrop(4000, 3000, W, H, { person: null, faces: [[3000, 1000, 400, 400]] });
    expect(c.w / c.h).toBeCloseTo(W / H, 5);
    expect(c.x + c.w).toBeLessThanOrEqual(4000);
    expect(c.x + c.w / 2).toBeCloseTo(3200 > 4000 - c.w / 2 ? 4000 - c.w / 2 : 3200, 3);
  });
  it("reads the matte through the crop onto card cells", () => {
    const m = { w: 200, h: 100, px: new Uint8Array(200 * 100) };
    for (let y = 0; y < 100; y++) for (let x = 100; x < 200; x++) m.px[y * 200 + x] = 255;
    const g = cardGrid(m, { x: 0, y: 0, w: 200, h: 100 }, 200, 100, 10);
    expect(g.px[0]).toBe(0);
    expect(g.px[g.w - 1]).toBe(255);
  });
});
