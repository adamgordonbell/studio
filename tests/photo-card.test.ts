import { describe, it, expect } from "vitest";
import { VERB_REGISTRY, parseCueArgs } from "../src/verb-registry";
import type { AnchorRef } from "../src/types/timeline";
import type { ShapedLine } from "../src/compositor/type-layout";
import { CARD, layoutCard, type CardCoverage } from "../src/compositor/photo-card-layout";
import {
  cameraAt,
  cardCovers,
  cardGrid,
  cardLayout,
  coverCrop,
  DEPTH,
  FRAMING,
  depthOf,
  layerCam,
  CARD_THEME,
  LOOK,
  RAMP_ON,
  MOVE,
  photoCardOps,
  REVEAL,
  sliceDepth,
  slideOf,
  TRUCK,
  truckMove,
  type PhotoCardProps,
} from "../src/compositor/photo-card";
import { rowFill } from "../src/tools/photo-plate";
import { evaluateFrame } from "../src/compositor/evaluate";
import type { Composition, LayerEntry } from "../src/types/composition";
import type { DrawOp, OccluderOp, TextOp } from "../src/compositor/types";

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
      'p.jpg "ANTHONY / JOSHUA" behind=1,2 zoom=1.05..1.2 in=whip out=focus depth=soft drift=0.02,-0.01 origin="40% 30%" blur=off big=2 ramp=off grade=off plate=clean.png subject=any',
    );
    expect(a.backLines).toEqual([0, 1]);
    expect(a.push).toEqual([1.05, 1.2]);
    expect(a.in).toBe("whip");
    expect(a.out).toBe("focus");
    expect(a.depth).toBe("soft");
    expect(a.big).toEqual([1]);
    expect(a.ramp).toBe("");
    expect(a.grade).toBe(false);
    expect(a.plateFile).toBe("clean.png");
    expect(a.subject).toBe("any");
    expect(card('p.jpg "A / B" depth="0.4 0.7 1 1.5"').depth).toEqual([0.4, 0.7, 1, 1.5]);
    expect(card('p.jpg "A / B" frame=full').frame).toBe("full");
    expect(card('p.jpg "A / B" frame="10% 20% 50%"').frame).toEqual([0.1, 0.2, 0.5]);
    expect(a.drift).toEqual([0.02, -0.01]);
    expect(a.zoomOrigin).toEqual([0.4, 0.3]);
    expect(a.blur).toBe(false);
    expect(card('p.jpg "A / B" zoom=1.1').push).toEqual([1, 1.1]);
    expect(card('p.jpg "A / B" behind=none').backLines).toEqual([]);
  });
  it("reads stage= (off by default; on is STAGE's ratio, a number the ratio)", () => {
    expect(card('p.jpg "A / B"').stage).toBeUndefined();
    expect(card('p.jpg "A / B" stage=off').stage).toBeUndefined();
    expect(card('p.jpg "A / B" stage=on').stage).toBe(0.75);
    expect(card('p.jpg "A / B" stage=0.7').stage).toBe(0.7);
    expect(() => card('p.jpg "A / B" stage=2')).toThrow(/stage=/);
  });
  it("reads move= (truck | pull)", () => {
    expect(card('p.jpg "A / B"').move).toBeUndefined();
    expect(card('p.jpg "A / B" move=truck').move).toBe("truck");
    expect(card('p.jpg "A / B" move=pull').move).toBe("pull");
    expect(() => card('p.jpg "A / B" move=orbit')).toThrow(/move=/);
  });
  it("move=truck: travels toward the middle within the photo, a little push, the plate's room from the photo", () => {
    const W = 1920;
    const H = 1080;
    // a 3:2 photo framed at 16:9 in its middle: room beside the crop either way
    const crop = { x: 400, y: 0, w: 2400, h: 1350 };
    const left = truckMove(3200, 2133, W, H, crop, [0.3 * W, 0.4 * H])!;
    expect(left.push).toEqual([1, TRUCK.zoom]);
    expect(left.drift[0]).toBeCloseTo(TRUCK.travel); // a person left of middle comes right
    expect(left.drift[1]).toBe(0);
    const right = truckMove(3200, 2133, W, H, crop, [0.7 * W, 0.4 * H])!;
    expect(right.drift[0]).toBeCloseTo(-TRUCK.travel);
    expect(right.room[0]).toBeCloseTo(400 / 2400);
    expect(right.room[3]).toBeCloseTo(TRUCK.room);
    // at the photo's edge: the way out of the photo is refused, the other way taken
    const edge = truckMove(3200, 2133, W, H, { x: 800, y: 0, w: 2400, h: 1350 }, [0.7 * W, 0.4 * H])!;
    expect(edge.drift[0]).toBeGreaterThan(0);
    // the view never passes the photo's edge at the person's depth
    for (const [c, o] of [
      [crop, [0.3 * W, 0.4 * H]],
      [{ x: 100, y: 0, w: 2400, h: 1350 }, [0.3 * W, 0.4 * H]],
    ] as const) {
      const t = truckMove(3200, 2133, W, H, c, o as [number, number])!;
      const k = W / c.w;
      const d = t.drift[0] * W;
      const s = t.push[1];
      expect(o[0] + (-c.x * k - o[0]) * s + d).toBeLessThanOrEqual(0.5);
      expect(o[0] + ((3200 - c.x) * k - o[0]) * s + d).toBeGreaterThanOrEqual(W - 0.5);
    }
    // a photo framed whole: nothing beside it but what the push opens up
    const whole = truckMove(1920, 1080, W, H, { x: 0, y: 0, w: 1920, h: 1080 }, [0.5 * W, 0.5 * H])!;
    expect(Math.abs(whole.drift[0])).toBeLessThanOrEqual(((TRUCK.zoom - 1) * 0.5 * W) / W);
    expect(whole.room).toEqual([0, 0, 0, 0]);
    // no push, no room: no truck
    expect(truckMove(1920, 1080, W, H, { x: 0, y: 0, w: 1920, h: 1080 }, [0.5 * W, 0.5 * H], 1)).toBeUndefined();
  });
  it("refuses what it cannot draw", () => {
    expect(() => card('"A / B"')).toThrow(/needs an image/);
    expect(() => card('p.jpg "A / B" behind=3')).toThrow(/behind=/);
    expect(() => card('p.jpg "A / B" in=spin')).toThrow(/in=/);
    expect(() => card('p.jpg "A / B" zoom=big')).toThrow(/zoom=/);
    expect(() => card('p.jpg "A / B" depth=deep')).toThrow(/depth=/);
    expect(() => card('p.jpg "A / B" depth="1 2"')).toThrow(/depth=/);
    expect(() => card('p.jpg "A / B" big=5')).toThrow(/big=/);
    expect(() => card('p.jpg "A / B" subject=dog')).toThrow(/subject=/);
    expect(() => card('p.jpg "A / B" frame="1 2"')).toThrow(/frame=/);
    expect(() => card('p.jpg "A / B" fg=maybe')).toThrow(/fg=/);
    expect(card('p.jpg "A / B" fg=off').fg).toBe("off");
    expect(card('p.jpg "A / B" occlude=bold').occlude).toBe("bold");
    expect(() => card('p.jpg "A / B" occlude=all')).toThrow(/occlude=/);
    expect(card('p.jpg "A / B" reveal=depth').lineReveal).toBe("depth");
    expect(() => card('p.jpg "A / B" reveal=fly')).toThrow(/reveal=/);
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
  it("keeps every letter of a line behind readable at every instant of the hold, not only at rest", () => {
    const o = { W, H, visible, face: FACE, person: { x: 640, y: 80, w: 620, h: 1000 } };
    // the hold slides the person 40 px to the right under the line behind and grows it a little
    const hold = [0, 0.5, 1].map((u) => {
      const a = { s: 1 - 0.04 * u, x: -40 * u + 0.04 * u * 960, y: 0.04 * u * 420 };
      return { back: a, front: a, near: a, nearBack: a };
    });
    const lay = layoutCard([shaped("TYSON"), shaped("FURY")], [true, false], person(), { ...o, hold });
    expect(lay.report[0].behind).toBe(true);
    expect(lay.report[0].letters.length).toBeLessThanOrEqual(1);
    // a slide no placement survives: the line goes in front rather than lose two letters on the way
    const far = hold.map((h, i) => ({ ...h, back: { s: 1, x: -400 * (i / 2), y: 0 } }));
    const lost = layoutCard([shaped("TYSON"), shaped("FURY")], [true, false], person(), { ...o, hold: far });
    expect(lost.report[0].behind && lost.report[0].letters.length > 1).toBe(false);
  });
  it("staged: sets the line behind smaller than the line in front, and further off sideways", () => {
    const o = { W, H, visible, face: FACE, person: { x: 640, y: 80, w: 620, h: 1000 } };
    const flat = layoutCard([shaped("TYSON"), shaped("FURY")], [true, false], person(), o);
    const lay = layoutCard([shaped("TYSON"), shaped("FURY")], [true, false], person(), { ...o, stage: 0.75 });
    expect(lay.fallback).toBeUndefined();
    const [back, front] = lay.lines;
    expect(back.behind).toBe(true);
    expect(back.capH / front.capH).toBeCloseTo(0.75, 2);
    // unstaged, the line behind is only as much smaller as its width makes it
    expect(flat.lines[0].capH / flat.lines[1].capH).toBeGreaterThan(0.8);
    const mid = (l: { inkL: number; inkR: number }) => (l.inkL + l.inkR) / 2;
    expect(Math.abs(mid(front) - mid(back)) / W).toBeGreaterThanOrEqual(CARD.stageStagger[0]);
    // every line behind (or every line in front): nothing to stage against
    const all = layoutCard([shaped("ANTHONY"), shaped("JOSHUA")], [true, true], person(), { ...o, stage: 0.75 });
    expect(all.lines[0].capH).toBeCloseTo(all.lines[1].capH, 5);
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
  it("on a 9:16 frame keeps every line inside the width, found or fallen back", () => {
    const pv = { x: 0, y: 0, w: 1080, h: 1920 };
    for (const behind of [
      [false, false],
      [true, false],
    ]) {
      const lay = layoutCard([shaped("MONSTER"), shaped("OF MAZINAW")], behind, undefined, {
        W: 1080,
        H: 1920,
        visible: pv,
      });
      for (const l of lay.lines) {
        expect(l.inkL).toBeGreaterThanOrEqual(0);
        expect(l.inkR).toBeLessThanOrEqual(1080);
      }
    }
  });
});

describe("photo-card readable: one letter may go", () => {
  /** A pole: a column 2 × half px wide down the whole frame, so a behind word is hidden about a letter's width. */
  function pole(half: number, from = 0): CardCoverage {
    const cell = 10;
    const w = W / cell;
    const h = H / cell;
    const px = new Uint8Array(w * h);
    for (let y = Math.round(from / cell); y < h; y++)
      for (let x = 0; x < w; x++) if (Math.abs(x * cell + 5 - 960) < half) px[y * w + x] = 255;
    return { w, h, cell, px };
  }
  /** each letter's share hidden by the pole, from where the layout put the line */
  const covers = (lay: ReturnType<typeof layoutCard>, line: ShapedLine, half: number) => {
    const l = lay.lines[0];
    return line.glyphs.map((g, k) => {
      const a = l.xs[k] + g.ink![0] * l.size;
      const b = a + g.ink![2] * l.size;
      return Math.max(0, Math.min(b, 960 + half) - Math.max(a, 960 - half)) / (b - a);
    });
  };
  const o = { W, H, visible: { x: 0, y: 0, w: W, h: H } };
  it("puts a word behind what rises into it from below, its letters' tops kept", () => {
    // a head: a column from the middle of the frame down, so a line above can sit with its bottom in it
    const word = shaped("MONSTER");
    const lay = layoutCard([word, shaped("FURY")], [true, false], pole(110, 540), o);
    expect(lay.report[0].behind).toBe(true);
    expect(lay.report[0].hidden).toBeGreaterThanOrEqual(CARD.hidden[0]);
    expect(lay.lines[0].baseline - lay.lines[0].capH).toBeLessThan(540);
    const c = covers(lay, word, 110);
    expect(c[0]).toBeLessThanOrEqual(CARD.read.end);
    expect(c[c.length - 1]).toBeLessThanOrEqual(CARD.read.end);
  });
  it("a pole down the whole frame takes a letter's top, so the word goes in front; occlude=bold lets the letter go", () => {
    const word = shaped("MONSTER");
    const plain = layoutCard([word, shaped("FURY")], [true, false], pole(100), o);
    const bold = layoutCard([word, shaped("FURY")], [true, false], pole(100), { ...o, bold: true });
    expect(plain.report[0].behind).toBe(false);
    expect(bold.report[0].behind).toBe(true);
    const c = covers(bold, word, 100);
    const sorted = [...c].sort((x, y) => y - x);
    expect(sorted[0]).toBeGreaterThan(CARD.read.lostLong);
    expect(sorted[1]).toBeLessThanOrEqual(CARD.read.letter + 0.02);
    expect(c[0]).toBeLessThanOrEqual(CARD.read.end);
    expect(c[c.length - 1]).toBeLessThanOrEqual(CARD.read.end);
    // and in a 4-letter word too
    const adam = shaped("ADAM");
    const a = layoutCard([adam, shaped("FURY")], [true, false], pole(160), { ...o, bold: true });
    expect(a.report[0].behind).toBe(true);
    expect(Math.max(...covers(a, adam, 160))).toBeGreaterThan(CARD.read.lost);
  });
});

describe("photo-card camera", () => {
  const matte = { src: "m.png", size: [1920, 1080] as [number, number], person: null, faces: [] };
  const p: PhotoCardProps = { src: "p.jpg", lines: ["A"], backLines: [0], push: [1, 1.2], drift: [0, 0], matte };
  const o: [number, number] = [960, 400];
  const at = (q: PhotoCardProps, t: number, dur: number, k = 1, cover = false) =>
    layerCam(cameraAt(q, t, dur, o, W, H), k, W, H, cover);

  it("pushes in over the card and settles from the entrance", () => {
    expect(at(p, 1.25, 2.5).s).toBeCloseTo(1.1, 5);
    const start = cameraAt(p, 0, 2.5, o, W, H);
    expect(start.fx).toBeCloseTo(1 + MOVE.zoomIn, 5);
    expect(start.opacity).toBe(0);
    expect(at(p, 2.5 - 0.01, 2.5).s).toBeGreaterThan(1.2);
  });
  it("whips in from below and out to the left, the slowest layer clearing the frame", () => {
    const q = { ...p, in: "whip" as const, out: "whip" as const };
    const plate = DEPTH.strong[0];
    expect(at(q, 0, 2, plate).d[1]).toBeCloseTo(MOVE.whipIn * H, 3);
    expect(at(q, 2, 2, plate).d[0]).toBeCloseTo(-MOVE.whipOut * W, 3);
    // the lines in front travel further than the plate on the same whip
    expect(at(q, 0, 2, DEPTH.strong[3]).d[1]).toBeGreaterThan(MOVE.whipIn * H);
    expect(cameraAt(q, 1, 2, o, W, H).opacity).toBe(1);
  });
  it("keeps the plate's drift to what leaves the frame covered", () => {
    const c = at({ ...p, in: "cut", out: "cut", drift: [0.5, 0] }, 2, 2, 1, true);
    // at scale 1.2 about x 960 the picture reaches 192 px past each side: no more drift than that
    expect(c.d[0]).toBeLessThanOrEqual(0.2 * 960 + 1e-6);
  });
  it("carries each layer by its depth: the plate least, the lines in front most", () => {
    const q = { ...p, in: "cut" as const, out: "cut" as const };
    const [kp, kb, kh, kf] = depthOf(q);
    const s = [kp, kb, kh, kf].map((k) => at(q, 2, 2, k).s);
    expect(s[0]).toBeLessThan(s[1]);
    expect(s[1]).toBeLessThan(s[2]);
    expect(s[2]).toBeLessThan(s[3]);
    expect(s[0] - 1).toBeCloseTo((s[2] - 1) * kp, 6);
    expect(depthOf({ ...q, depth: "flat" })).toEqual([1, 1, 1, 1]);
    expect(depthOf({ ...q, depth: [0.2, 0.5, 1, 2] })).toEqual([0.2, 0.5, 1, 2]);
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

  it("draws the plate, the vignette, the line behind, the person (a still matte), then the line in front", () => {
    const p = props({
      plate: { src: "plate.png", how: "gemini" },
      vignette: { src: "v.png", size: [480, 270] },
      push: [1.1, 1.1],
      in: "cut",
      out: "cut",
    });
    const ops = photoCardOps(entry(p), where, 1200, ctx);
    expect(ops.map((o) => o.kind ?? "picture")).toEqual(["picture", "picture", "text", "occluder", "text"]);
    const [plate, vignette] = ops as DrawOp[];
    expect(plate.src).toBe("plate.png");
    expect(plate.effects.map((e) => e.type)).toEqual(["look", "blur"]);
    expect(vignette).toMatchObject({ src: "v.png", alpha: true, dst: { x: 0, y: 0, w: W, h: H } });
    const occ = ops[3] as OccluderOp;
    expect(occ.matte).toMatchObject({ src: "m.png", still: true, name: "person" });
    expect(occ.src).toBe("p.jpg");
    // the plate at its depth, the person at its own: the person bigger under the same push
    expect(occ.dst.w).toBeGreaterThan(plate.dst.w);
    const back = ops[2] as TextOp;
    expect(back.font).toBe("Montserrat-Black.ttf");
    // flat by default (the theme's), in the theme's colour; ramp=on fades it to grey at the baseline
    expect(CARD_THEME.ramp).toBe("off");
    expect(back.gradient).toBeUndefined();
    expect(back.color).toBe(CARD_THEME.color);
    const ramped = photoCardOps(entry({ ...p, ramp: RAMP_ON }), where, 1200, ctx).filter(
      (o): o is TextOp => o.kind === "text",
    );
    expect(ramped[0].gradient?.color).toBe(RAMP_ON);
    expect(ramped[1].gradient!.to[1]).toBe(ramped[1].y);
    const on = VERB_REGISTRY["photo-card"].toAction(anchor, parseCueArgs('p.jpg "A / B" ramp=on')) as unknown as {
      ramp?: string;
    };
    expect(on.ramp).toBe(RAMP_ON);
    // no ramp with ramp=off, no grade with grade=off
    const plain = photoCardOps(entry({ ...p, ramp: "", grade: false }), where, 1200, ctx);
    expect(plain.some((o) => o.kind === "text" && o.gradient)).toBe(false);
    expect(plain.map((o) => o.kind ?? "picture")).toEqual(["picture", "text", "occluder", "text"]);
  });
  it("an outpainted photo: draws the plate again, softer, through its made pixels' mask", () => {
    const p = props({ plate: { src: "plate.png", how: "gemini" }, made: "p.mask.png", in: "cut", out: "cut" });
    const ops = photoCardOps(entry(p), where, 1200, ctx);
    expect(ops.map((o) => o.kind ?? "picture")).toEqual(["picture", "occluder", "text", "occluder", "text"]);
    const [plate, made] = ops as [DrawOp, OccluderOp];
    expect(made.src).toBe("plate.png");
    expect(made.matte).toMatchObject({ name: "made", src: "p.mask.png", still: true });
    expect(made.dst).toEqual(plate.dst);
    const sigma = (o: DrawOp) => (o.effects.find((e) => e.type === "blur") as { sigmaX: number }).sigmaX;
    expect(sigma(made)).toBeGreaterThan(sigma(plate));
  });
  it("with depth=map, draws the plate's slices over it, far to near, each at its own depth", () => {
    const p = props({
      depth: "map",
      plate: { src: "plate.png", how: "gemini" },
      slices: [
        { src: "s1.png", near: 0.3, size: [960, 540] },
        { src: "s2.png", near: 0.8, size: [960, 540] },
      ],
      push: [1, 1.2],
      in: "cut",
      out: "cut",
      blur: false,
    });
    const ops = photoCardOps(entry(p), where, 2400, ctx);
    expect(ops.map((o) => o.kind ?? "picture").slice(0, 4)).toEqual(["picture", "occluder", "occluder", "text"]);
    const [plate, s1, s2] = ops as (DrawOp | OccluderOp)[];
    expect([s1, s2].map((o) => (o as OccluderOp).matte.src)).toEqual(["s1.png", "s2.png"]);
    expect([s1, s2].every((o) => o.src === "plate.png")).toBe(true);
    // nearer slices grow more under the push, and all less than the person
    expect(s1.dst.w).toBeGreaterThan(plate.dst.w);
    expect(s2.dst.w).toBeGreaterThan(s1.dst.w);
    const person = ops.find((o) => o.kind === "occluder" && o.matte.name === "person") as OccluderOp;
    expect(person.dst.w).toBeGreaterThan(s2.dst.w);
    expect(sliceDepth(p, 0)).toBeLessThan(sliceDepth(p, 1));
    expect(sliceDepth(p, 1)).toBeLessThan(1);
  });
  it("with reveal=depth, raises the line behind from below and slides the line in front in from the right", () => {
    const p = props({ push: [1, 1], drift: [0, 0], in: "cut", out: "cut", blur: false, lineReveal: "depth" });
    const at = (s: number) =>
      photoCardOps({ ...entry(p), endMs: 5000 } as LayerEntry, where, s * 1000, ctx).filter(
        (o): o is TextOp => o.kind === "text",
      );
    const still = at(4).map((o) => ({ x: o.xs[0], y: o.y }));
    // before its turn a line is not drawn; the line behind comes first
    expect(at(REVEAL.start - 0.01)).toHaveLength(0);
    const early = at(REVEAL.start + 0.1);
    expect(early).toHaveLength(1);
    expect(early[0].y).toBeGreaterThan(still[0].y);
    expect(early[0].xs[0]).toBeCloseTo(still[0].x, 1);
    expect(early[0].opacity).toBeLessThan(1);
    expect(early[0].blur![1]).toBeGreaterThan(early[0].blur?.[0] ?? 0);
    // the line in front, a stagger later, from the side slideOf picks, at its own height
    const mid = at(REVEAL.start + REVEAL.stagger + 0.1);
    expect(mid).toHaveLength(2);
    expect(Math.abs(mid[1].xs[0] - still[1].x)).toBeGreaterThan(10);
    expect(mid[1].y).toBeCloseTo(still[1].y, 1);
    // landed: where the layout put them, opaque, sharp
    const done = at(REVEAL.start + REVEAL.stagger + REVEAL.slideS + 0.05);
    expect(done.map((o) => [o.xs[0], o.y, o.opacity, o.blur])).toEqual(still.map((s) => [s.x, s.y, 1, undefined]));
    // without it, the lines are there from the start
    expect(
      photoCardOps(entry({ ...p, lineReveal: undefined }), where, 100, ctx).filter((o) => o.kind === "text"),
    ).toHaveLength(2);
  });

  it("slides a line in front in from the right, or from the left when the right has no room, inside title-safe", () => {
    const safe = { x: 96, y: 54, w: W - 192, h: H - 108 };
    const line = (inkL: number, inkR: number) => ({ inkL, inkR }) as Parameters<typeof slideOf>[0];
    expect(slideOf(line(400, 1000), safe, W)).toBeCloseTo(REVEAL.slide * W, 6);
    // near the right edge: from the left, as far as the slide asks
    expect(slideOf(line(800, 1800), safe, W)).toBeCloseTo(-REVEAL.slide * W, 6);
    // no room either side: only as far as keeps it inside
    expect(slideOf(line(150, 1780), safe, W)).toBeCloseTo(-(150 - 96), 6);
  });
  it("on a zoom exit, the lines blur alike and fade together, each layer's zoom closer to the person's", () => {
    const p = props({ push: [1, 1], drift: [0, 0], in: "cut", out: "zoom", blur: false });
    const at = (ms: number) => photoCardOps(entry(p), where, ms, ctx).filter((o): o is TextOp => o.kind === "text");
    const hold = at(2000);
    const exit = at(2450);
    expect(hold.every((o) => o.opacity === 1 && !o.blur)).toBe(true);
    expect(exit.every((o) => o.opacity < 1)).toBe(true);
    expect(exit[0].blur![0]).toBeGreaterThan(0.3);
    expect(exit[0].blur![0]).toBeCloseTo(exit[1].blur![0], 1);
    const c = cameraAt(p, 2.45, 2.5, [960, 540], W, H);
    expect(c.fxSpread).toBe(LOOK.exitSpread);
    const spread = (k: number) => layerCam(c, k, W, H).s / layerCam(c, 1, W, H).s;
    expect(spread(DEPTH.extreme[3]) / spread(DEPTH.extreme[1])).toBeLessThan(1.25);
  });
  it("falls back when no placement keeps the line behind readable: the other line, then every line in front", () => {
    // a person who covers the whole upper frame: no line behind can keep its letters
    const g = person();
    for (let i = 0; i < (g.px.length * 2) / 3; i++) g.px[i] = 255;
    const grid = { w: g.w, h: g.h, cell: g.cell, px: Buffer.from(g.px).toString("base64") };
    const lay = cardLayout(entry(props({ grid, in: "cut", out: "cut" })), ctx)!;
    expect(lay.layout.fallback).toBeUndefined();
    expect(lay.layout.lines.every((l) => !l.behind)).toBe(true);
  });
  it("draws the near layer last, over the front line, when it crosses the lines; the person less it", () => {
    // thin stalks up the lower half of the frame (grass): they cross the front line, but no letter loses more than a
    // sliver (CARD.read)
    const gw = W / 10;
    const stalk = Buffer.alloc(gw * (H / 10), 0);
    for (let y = H / 20; y < H / 10; y++) for (let x = 5; x < gw; x += 24) stalk[y * gw + x] = 255;
    const full = { w: gw, h: H / 10, cell: 10, px: stalk.toString("base64") };
    const near = { src: "near.png", personOnly: "person-only.png", grid: full };
    const p = props({ near, push: [1, 1.2], in: "cut", out: "cut", blur: false });
    const ops = photoCardOps(entry(p), where, 2400, ctx);
    const last = ops.at(-1) as OccluderOp;
    expect(last.kind).toBe("occluder");
    expect(last.matte).toMatchObject({ name: "near", src: "near.png", still: true });
    const who = ops.find((o) => o.kind === "occluder" && o.matte.name === "person") as OccluderOp;
    expect(who.matte.src).toBe("person-only.png");
    // the most parallax: bigger than the person under the push
    expect(last.dst.w).toBeGreaterThan(who.dst.w);
    // fg=off, or a near layer that crosses nothing: not drawn, the whole matte for the person
    const off = photoCardOps(entry({ ...p, fg: "off" }), where, 2400, ctx);
    expect(off.some((o) => o.kind === "occluder" && o.matte.name === "near")).toBe(false);
    const empty = { ...near, grid: { ...full, px: Buffer.alloc((W / 10) * (H / 10), 0).toString("base64") } };
    const none = photoCardOps(entry({ ...p, near: empty }), where, 2400, ctx);
    expect(none.some((o) => o.kind === "occluder" && o.matte.name === "near")).toBe(false);
    expect(none.find((o) => o.kind === "occluder")!.matte.src).toBe("m.png");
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
  it("draws a hold's push once, blurred by its smear; a whip at several instants", () => {
    // the default push over 2.5 s: a few px a frame at the corners, under MOVE.holdBelow
    const hold = photoCardOps(entry(props()), where, 1200, ctx);
    const pictures = hold.filter((o) => o.kind === undefined) as DrawOp[];
    expect(pictures).toHaveLength(1);
    expect(pictures[0].layers ?? []).toHaveLength(0);
    const front = hold.filter((o) => o.kind === "text").at(-1)!;
    expect(front.blur?.[0]).toBeGreaterThan(0.3);
    const whip = photoCardOps(entry(props({ in: "whip" })), where, 100, ctx);
    expect(whip.filter((o) => o.kind === undefined).length).toBeGreaterThan(3);
  });
  it("covers the frame while it holds, not while it comes in, fades or whips out", () => {
    const e = entry(props({ in: "zoom", out: "whip" }));
    expect(cardCovers(e, 1200, ctx)).toBe(true);
    expect(cardCovers(e, 2000, ctx)).toBe(true);
    // the entrance and the exit
    expect(cardCovers(e, 100, ctx)).toBe(false);
    expect(cardCovers(e, 2400, ctx)).toBe(false);
    // at the start of the push the plate is the frame's size: its soft edge would show what is under it
    expect(cardCovers(entry(props({ in: "cut", out: "cut", push: [1, 1] })), 1200, ctx)).toBe(false);
  });
  it("does not draw what a covering card hides; the recording under it only decodes", () => {
    const video = {
      name: "video",
      zIndex: 0,
      continuous: true,
      entries: [
        {
          startMs: 0,
          endMs: 3000,
          component: "video",
          props: { src: "v.mp4" },
        },
      ],
    };
    const composition = {
      width: W,
      height: H,
      durationMs: 3000,
      theme: { bg: "#000" },
      layers: [{ name: "cards", zIndex: 8, entries: [entry(props())] }],
    } as unknown as Composition;
    const sources = { ...ctx.sources, "v.mp4": { width: 1920, height: 1080, fps: 30, frames: 90 } };
    const covered = evaluateFrame({ ...composition, layers: [video, ...composition.layers] } as Composition, 36, {
      sources,
    });
    const [under, ...card] = covered.ops;
    expect(under).toMatchObject({ component: "video", src: "v.mp4", decodeOnly: true });
    expect(card.every((o) => o.component === "photo-card")).toBe(true);
    // during the entrance the card does not cover: the recording is drawn under it
    const entering = evaluateFrame({ ...composition, layers: [video, ...composition.layers] } as Composition, 3, {
      sources,
    });
    expect(entering.ops[0]).toMatchObject({ component: "video" });
    expect((entering.ops[0] as DrawOp).decodeOnly).toBeUndefined();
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
  it("frames on the face: a medium shot, the face in the upper third, inside the image", () => {
    // a wide shot: a 150 px face in a 3200 x 2133 photo
    const c = coverCrop(3200, 2133, W, H, { person: [800, 250, 600, 1800], faces: [[900, 300, 150, 150]] });
    expect(c.w / c.h).toBeCloseTo(W / H, 5);
    expect(150 / c.h).toBeCloseTo(FRAMING.face, 1);
    expect((300 + 75 - c.y) / c.h).toBeCloseTo(FRAMING.faceY, 2);
    // never past the image, never smaller than minWidth of it
    expect(c.w).toBeGreaterThanOrEqual(FRAMING.minWidth * 3200 - 1e-6);
    const tiny = coverCrop(3200, 2133, W, H, { person: null, faces: [[10, 10, 20, 20]] });
    expect(tiny.x).toBe(0);
    expect(tiny.y).toBe(0);
    expect(tiny.w).toBeCloseTo(FRAMING.minWidth * 3200, 5);
    // frame=full is the whole image; frame=[x, y, w] is that part
    expect(coverCrop(3200, 1800, W, H, undefined, "full")).toEqual({ x: 0, y: 0, w: 3200, h: 1800 });
    expect(coverCrop(3200, 1800, W, H, undefined, [0.25, 0.1, 0.5])).toMatchObject({ x: 800, y: 180, w: 1600 });
  });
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

describe("photo-card plate fallback", () => {
  it("fills the masked run of a row with a ramp between the colours beyond it", () => {
    const w = 12;
    const rgb = new Uint8Array(w * 3);
    for (let x = 0; x < w; x++) rgb.set(x < 6 ? [0, 0, 0] : [240, 240, 240], x * 3);
    const mask = new Uint8Array(w);
    for (let x = 4; x < 8; x++) mask[x] = 255;
    // a red person in the hole, which must not survive
    for (let x = 4; x < 8; x++) rgb.set([255, 0, 0], x * 3);
    const out = rowFill(rgb, mask, w, 1);
    const reds = [4, 5, 6, 7].map((x) => out[x * 3]);
    const greens = [4, 5, 6, 7].map((x) => out[x * 3 + 1]);
    expect(reds).toEqual(greens);
    expect(greens[0]).toBeLessThan(greens[3]);
  });
});
