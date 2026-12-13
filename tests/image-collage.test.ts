import { describe, it, expect } from "vitest";
import { VERB_REGISTRY } from "../src/verb-registry";
import { behindOf } from "../src/compiler/resolve";
import type { AnchorRef, Token } from "../src/types/timeline";
import { COLLAGE_LEAD_MS, nameWords, timeCollage } from "../src/planner/collage-block";
import { COLLAGE, layoutCollage } from "../src/compositor/collage-layout";
import { collageOps, cutoutShadows, GRADE, matchLook, type CollageProps } from "../src/compositor/collage";
import { surfacesInFrame } from "../src/compositor/collage-plate";
import type { TypeContext } from "../src/compositor/type";
import type { DrawOp, FillOp, Rect } from "../src/compositor/types";
import type { Coverage } from "../src/compositor/type-layout";
import type { LayerEntry } from "../src/types/composition";
import { sourcesIn } from "../src/compositor/evaluate";
import type { Composition } from "../src/types/composition";

const anchor = { phrase: 0, index: 0 } as unknown as AnchorRef;
const collage = (args: Record<string, string>) =>
  VERB_REGISTRY.collage.toAction(anchor, args) as unknown as Record<string, unknown>;

describe("collage verb", () => {
  it("takes its images in order, goes behind the person, and reads at= per image", () => {
    const a = collage({ _target: "a.jpg b.png c.jpg", at: "race/-/salt lake", look: "card", size: "0.8" });
    expect(a.images).toEqual(["a.jpg", "b.png", "c.jpg"]);
    expect(a.behind).toEqual(["person"]);
    expect(a.at).toEqual(["race", undefined, "salt lake"]);
    expect(a.look).toBe("card");
    expect(a.scale).toBe(0.8);
  });
  it("refuses what it can't do", () => {
    expect(() => collage({})).toThrow(/at least one image/);
    expect(() => collage({ _target: "a.jpg", in: "wipe" })).toThrow(/in=/);
    expect(() => collage({ _target: "a.jpg", at: "x/y" })).toThrow(/at= has 2 words for 1/);
    expect(() => collage({ _target: "a.jpg", stack: "maybe" })).toThrow(/stack=/);
  });
  it("takes look=cutout and grade=match|off", () => {
    expect(collage({ _target: "a.jpg", look: "cutout" }).look).toBe("cutout");
    expect(collage({ _target: "a.jpg", grade: "off" }).grade).toBe("off");
    expect(() => collage({ _target: "a.jpg", grade: "warm" })).toThrow(/grade=/);
  });
  it("comes in front with behind=none", () => {
    expect(behindOf("collage", "none")).toEqual([]);
    expect(behindOf("collage", "person")).toEqual(["person"]);
  });
});

describe("collage timing", () => {
  const tok = (text: string, startMs: number, displayText?: string): Token => ({
    text,
    startMs,
    endMs: startMs + 200,
    ...(displayText ? { displayText } : {}),
  });
  const tokens = [
    tok("every", 500),
    tok("year", 800),
    tok("I", 1000),
    tok("race", 1200),
    tok("Malcolm", 1600),
    tok("in", 1900),
    tok("a", 2000),
    tok("trail", 2200),
    tok("race.", 2500),
    tok("WD-40", 3000, "WD-40"),
  ];
  it("enters each image a frame before its at= word, in order (a repeated word binds to its next use)", () => {
    const got = timeCollage(["a.jpg", "b.jpg", "c.jpg"], ["race", "trail", "race"], undefined, tokens, 400, 3500);
    expect(got.map((g) => g.startMs)).toEqual([1200, 2200, 2500].map((t) => t - COLLAGE_LEAD_MS));
  });
  it("finds an image's word from its file name when at= leaves it out", () => {
    expect(nameWords("media/collage/race-trail_02.jpg")).toEqual(["race", "trail"]);
    expect(nameWords("photo-wd40.png")).toEqual(["wd40"]);
    const got = timeCollage(["collage/malcolm-finish.jpg", "wd40.png"], undefined, undefined, tokens, 400, 3500);
    expect(got[0]).toMatchObject({ startMs: 1600 - COLLAGE_LEAD_MS, word: "Malcolm" });
    expect(got[1].startMs).toBe(3000 - COLLAGE_LEAD_MS);
  });
  it("spreads the images no word times, or puts them stagger= apart, never before the block", () => {
    const spread = timeCollage(["x.jpg", "y.jpg"], undefined, undefined, [], 1000, 5000);
    expect(spread.map((g) => g.startMs)).toEqual([1000, 2000]);
    const staggered = timeCollage(["x.jpg", "y.jpg", "z.jpg"], undefined, 0.4, [], 1000, 5000);
    expect(staggered.map((g) => g.startMs)).toEqual([1000, 1400, 1800]);
    // a word before the cue: the image waits for the block
    expect(timeCollage(["a.jpg"], ["every"], undefined, tokens, 700, 3000)[0].startMs).toBe(700);
  });
});

/** A person matte on a 10 px grid: a head (an ellipse round the face box, hair over it) and shoulders below. */
function personMatte(face: Rect, W: number, H: number): Coverage {
  const cell = 10;
  const w = Math.ceil(W / cell);
  const h = Math.ceil(H / cell);
  const m = new Uint8Array(w * h);
  const cx = face.x + face.w / 2;
  const cy = face.y + face.h * 0.3;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const px = (x + 0.5) * cell;
      const py = (y + 0.5) * cell;
      const head = ((px - cx) / (0.62 * face.w)) ** 2 + ((py - cy) / (0.95 * face.h)) ** 2 <= 1;
      const body = py > face.y + 1.25 * face.h && Math.abs(px - cx) < 1.6 * face.w;
      if (head || body) m[y * w + x] = 255;
    }
  return { w, h, cell, frames: [m] };
}

const intersects = (a: Rect, b: Rect) =>
  Math.min(a.x + a.w, b.x + b.w) > Math.max(a.x, b.x) && Math.min(a.y + a.h, b.y + b.h) > Math.max(a.y, b.y);

describe("collage layout", () => {
  // Oren John's framing (R15): 1080×1920, a face box 0.32 W wide with its top at 0.4 H
  const W = 1080;
  const H = 1920;
  const face = { x: 340, y: 760, w: 350, h: 350 };
  const matte = personMatte(face, W, H);
  const faceClear = {
    x: face.x + COLLAGE.faceInsetX * face.w,
    y: face.y + COLLAGE.faceInsetTop * face.h,
    w: face.w * (1 - 2 * COLLAGE.faceInsetX),
    h: face.h * (1 - COLLAGE.faceInsetTop),
  };
  const four = [
    { w: 1000, h: 1300 },
    { w: 1200, h: 1200 },
    { w: 1600, h: 1000 },
    { w: 800, h: 1200 },
  ];

  it("keeps the face clear, tucks each image a little behind the head, and keeps them apart", () => {
    const lay = layoutCollage(four, [face], W, H, { matte, behind: true });
    expect(lay.images).toHaveLength(4);
    for (const r of lay.images) {
      expect(intersects(r, faceClear)).toBe(false);
      expect(r.hidden).toBeLessThanOrEqual(COLLAGE.bandMax);
      expect(r.x).toBeGreaterThanOrEqual(0);
      expect(r.x + r.w).toBeLessThanOrEqual(W);
      expect(r.y).toBeGreaterThanOrEqual(COLLAGE.topPortrait * H - 1);
      expect(r.y + r.h).toBeLessThanOrEqual(COLLAGE.bottomPortrait * H + 1);
      expect(r.rotation).toBe(0);
    }
    // apart from the image up with it (at most COLLAGE.maxUp at once: the third replaces the first)
    for (let i = 0; i + 1 < 4; i++) expect(intersects(lay.images[i], lay.images[i + 1])).toBe(false);
    // the first two: R15's side images, about 0.8 fw × fh, either side of the head on one top line, a corner behind it
    const [a, b] = lay.images;
    expect(Math.sign(a.x + a.w / 2 - (face.x + face.w / 2))).not.toBe(Math.sign(b.x + b.w / 2 - (face.x + face.w / 2)));
    expect(Math.abs(a.y - b.y)).toBeLessThan(0.02 * H);
    expect((a.w * a.h) / (face.w * face.h)).toBeGreaterThan(0.5);
    expect((a.w * a.h) / (face.w * face.h)).toBeLessThan(1.0);
    expect(a.hidden).toBeGreaterThan(0);
    expect(a.hidden).toBeLessThanOrEqual(COLLAGE.band[1] + 0.02);
  });

  it("works on a tight landscape webcam frame too", () => {
    const lw = 1920;
    const lh = 1080;
    const big = { x: 820, y: 330, w: 420, h: 420 };
    const lay = layoutCollage(four.slice(0, 3), [big], lw, lh, { matte: personMatte(big, lw, lh), behind: true });
    for (const r of lay.images) {
      expect(intersects(r, { x: big.x + 42, y: big.y + 84, w: 336, h: 336 })).toBe(false);
      expect(r.hidden).toBeLessThanOrEqual(COLLAGE.bandMax);
    }
    // the free space beside the head, not the face's units: the first two fill the sides, one each, at one top line
    const [a, b] = lay.images;
    for (const r of [a, b]) {
      expect(r.w).toBeGreaterThanOrEqual(0.25 * lw);
      expect(r.w).toBeLessThanOrEqual(COLLAGE.sideMaxW * lw + 1);
    }
    expect(Math.sign(a.x + a.w / 2 - 1030)).not.toBe(Math.sign(b.x + b.w / 2 - 1030));
    expect(a.y).toBe(b.y);
    // place=wide: as wide as Oren's, cut to a band, behind the head
    const [wide] = layoutCollage([{ w: 1600, h: 1200 }], [big], lw, lh, {
      matte: personMatte(big, lw, lh),
      behind: true,
      place: "wide",
    }).images;
    expect(wide.w).toBeGreaterThan(0.45 * lw);
    expect(wide.h).toBeLessThanOrEqual(COLLAGE.wideMaxHLandscape * lh + 1);
    expect(wide.crop!.h).toBeLessThan(1);
    expect(wide.w / wide.h).toBeCloseTo((1600 * wide.crop!.w) / (1200 * wide.crop!.h), 2);
  });

  it("piles the images with stack=yes, tilts them with look=card, and goes big across the top with place=wide", () => {
    const stacked = layoutCollage(four.slice(0, 2), [face], W, H, { matte, behind: true, stack: true, look: "card" });
    // a pile: the second mostly on top of the first, offset, leaning the other way
    const [p0, p1] = stacked.images;
    const over =
      (Math.min(p0.x + p0.w, p1.x + p1.w) - Math.max(p0.x, p1.x)) *
      (Math.min(p0.y + p0.h, p1.y + p1.h) - Math.max(p0.y, p1.y));
    expect(over / Math.min(p0.w * p0.h, p1.w * p1.h)).toBeGreaterThanOrEqual(COLLAGE.stackCover[0] - 0.01);
    expect(p0.x !== p1.x || p0.y !== p1.y).toBe(true);
    expect(Math.sign(p0.rotation)).not.toBe(Math.sign(p1.rotation));
    for (const r of stacked.images) {
      expect(Math.abs(r.rotation)).toBeGreaterThanOrEqual(COLLAGE.tilt[0]);
      expect(Math.abs(r.rotation)).toBeLessThanOrEqual(COLLAGE.tilt[1]);
    }
    // the same seed, the same tilts
    const again = layoutCollage(four.slice(0, 2), [face], W, H, { matte, behind: true, stack: true, look: "card" });
    expect(again.images.map((r) => r.rotation)).toEqual(stacked.images.map((r) => r.rotation));
    const [wide] = layoutCollage([{ w: 1600, h: 900 }], [face], W, H, { matte, behind: true, place: "wide" }).images;
    expect(wide.w).toBeGreaterThan(0.5 * W);
    expect(wide.hidden).toBeGreaterThan(COLLAGE.band[1]);
    expect(wide.hidden).toBeLessThanOrEqual(COLLAGE.wideBandMax);
  });

  it("stands a cut-out on a shelf in the room with look=cutout, no taller than the shelf above allows", () => {
    const lw = 1920;
    const lh = 1080;
    const big = { x: 820, y: 330, w: 420, h: 420 };
    const m = personMatte(big, lw, lh);
    // two shelves left of the head, 215 px apart, and one right of it
    const surfaces = [
      { y: 430, x0: 540, x1: 860, score: 0.8, gap: 215 },
      { y: 645, x0: 540, x1: 860, score: 0.7, gap: 215 },
      { y: 450, x0: 1290, x1: 1650, score: 0.8, gap: 215 },
    ];
    const items = [
      { w: 400, h: 900 },
      { w: 1000, h: 500 },
    ];
    const lay = layoutCollage(items, [big], lw, lh, { matte: m, behind: true, look: "cutout", surfaces });
    for (const r of lay.images) {
      expect(r.surface).toBeDefined();
      const g = surfaces.find((s) => s.y === r.surface)!;
      expect(r.y + r.h).toBeCloseTo(g.y + COLLAGE.ground.sink * lh, 0);
      // its base (the middle of its width) over the surface
      const b0 = r.x + COLLAGE.ground.baseInset * r.w;
      const b1 = r.x + (1 - COLLAGE.ground.baseInset) * r.w;
      expect((Math.min(b1, g.x1) - Math.max(b0, g.x0)) / (b1 - b0)).toBeGreaterThanOrEqual(
        COLLAGE.ground.support - 0.01,
      );
      expect(r.h).toBeLessThanOrEqual(COLLAGE.ground.fit * g.gap * 1.1);
      expect(intersects(r, { x: big.x + 42, y: big.y + 84, w: 336, h: 336 })).toBe(false);
    }
    // either side of the head, as without surfaces
    const [a, b] = lay.images;
    expect(Math.sign(a.x + a.w / 2 - 1030)).not.toBe(Math.sign(b.x + b.w / 2 - 1030));
    // no surfaces (or not a cut-out): placed as before, resting on nothing
    const free = layoutCollage(items, [big], lw, lh, { matte: m, behind: true, look: "cutout" });
    expect(free.images.every((r) => r.surface === undefined)).toBe(true);
    const flat = layoutCollage(items, [big], lw, lh, { matte: m, behind: true, surfaces });
    expect(flat.images.every((r) => r.surface === undefined)).toBe(true);
    // a subject the photo cuts off at the bottom (a runner at the waist) stands on nothing
    const cropped = layoutCollage([{ ...items[0], cutBottom: true }], [big], lw, lh, {
      matte: m,
      behind: true,
      look: "cutout",
      surfaces,
    });
    expect(cropped.images[0].surface).toBeUndefined();
    // a cut-out with a margin under its subject stands on the subject's foot, not on the margin
    const [margin] = layoutCollage([{ ...items[0], foot: 0.9 }], [big], lw, lh, {
      matte: m,
      behind: true,
      look: "cutout",
      surfaces,
    }).images;
    expect(margin.y + 0.9 * margin.h).toBeCloseTo(margin.surface! + COLLAGE.ground.sink * lh, 0);
  });

  it("keeps the same place for an image when a later one is added", () => {
    const two = layoutCollage(four.slice(0, 2), [face], W, H, { matte, behind: true });
    const three = layoutCollage(four.slice(0, 3), [face], W, H, { matte, behind: true });
    expect(three.images.slice(0, 2)).toEqual(two.images);
  });

  it("on a 9:16 frame with a close face, piles the images in front over the chest, big and on the frame", () => {
    // a webcam take cropped to 9:16: the face box half the width, no room beside the head
    const close = { x: 270, y: 380, w: 540, h: 560 };
    const lay = layoutCollage(four.slice(0, 2), [close], W, H, {
      matte: personMatte(close, W, H),
      behind: true,
      look: "card",
    });
    for (const r of lay.images) {
      expect(r.front).toBe(true);
      expect(r.w).toBeGreaterThanOrEqual(0.4 * W);
      expect(r.y).toBeGreaterThan(close.y + close.h);
      expect(r.x).toBeGreaterThanOrEqual(0);
      expect(r.x + r.w).toBeLessThanOrEqual(W);
      expect(r.y + r.h).toBeLessThanOrEqual(COLLAGE.frontBottom * H + 1);
    }
    // a pile: the second offset from the first, tilted the other way
    const [a, b] = lay.images;
    expect(a.x).not.toBe(b.x);
    expect(Math.sign(a.rotation)).not.toBe(Math.sign(b.rotation));
    // Oren's framing still goes behind, beside the head
    expect(layoutCollage(four.slice(0, 2), [face], W, H, { matte, behind: true }).images.some((r) => r.front)).toBe(
      false,
    );
  });
});

describe("collage ops", () => {
  const W = 1080;
  const H = 1920;
  const ctx: TypeContext = {
    width: W,
    height: H,
    fps: 30,
    sources: {
      "a.jpg": { width: 1200, height: 900, fps: 0, frames: 1, still: true },
      "cut.png": { width: 600, height: 900, fps: 0, frames: 1, still: true, alpha: true },
    },
    picturesAt: () => [],
  };
  const entry = (props: Partial<CollageProps>): LayerEntry =>
    ({
      startMs: 1000,
      endMs: 4000,
      component: "collage",
      props: {
        images: [
          { src: "a.jpg", startMs: 1000 },
          { src: "cut.png", startMs: 2000 },
        ],
        behind: ["person"],
        ...props,
      },
    }) as unknown as LayerEntry;
  const where = { z: 3, layer: "l", entry: 0 };
  const pics = (e: LayerEntry, t: number) => collageOps(e, where, t, ctx).filter((o): o is DrawOp => !o.kind);

  it("draws an image placed in front (a close face on a 9:16 frame) over the person", () => {
    const close = { "host.mp4": [{ tMs: 0, x: 0.25, y: 0.2, w: 0.5, h: 0.29 }] };
    const pic = {
      src: "host.mp4",
      dst: { x: 0, y: 0, w: W, h: H },
      crop: { x: 0, y: 0, w: W, h: H },
    } as unknown as DrawOp;
    const c2: TypeContext = {
      ...ctx,
      sources: { ...ctx.sources, "host.mp4": { width: W, height: H, fps: 30 } },
      picturesAt: () => [pic],
    };
    const e = entry({ faces: close } as Partial<CollageProps>);
    const ops = collageOps(e, where, 2500, c2).filter((o): o is DrawOp => !o.kind);
    expect(ops.length).toBeGreaterThan(0);
    for (const o of ops) expect(o.behind).toEqual([]);
  });

  it("cuts each image in on its time and all out at the block's end, every op behind the person", () => {
    const e = entry({});
    expect(pics(e, 990)).toHaveLength(0);
    expect(pics(e, 1000)).toHaveLength(1);
    expect(pics(e, 1000)[0].opacity).toBe(1);
    const both = pics(e, 2500);
    expect(both.map((o) => o.src)).toEqual(["a.jpg", "cut.png"]);
    for (const o of both) {
      expect(o.behind).toEqual(["person"]);
      expect(o.still).toBe(true);
      expect(o.border).toBeUndefined();
    }
    expect(pics(e, 4000)).toHaveLength(0);
  });

  it("pops in and drops out with look=card, edged and shadowed except a cut-out", () => {
    const e = entry({ look: "card" });
    // up from nothing: not drawn on its first frame, half there on the next
    expect(pics(e, 1000)).toHaveLength(0);
    expect(pics(e, 1033)[0].opacity).toBeLessThan(1);
    const early = pics(e, 1033)[0];
    expect(early.dst.w).toBeLessThan(pics(e, 1500)[0].dst.w);
    const [photo, cutout] = pics(e, 2500);
    expect(photo.border).toBeDefined();
    expect(photo.shadow).toBeDefined();
    expect(photo.cornerRadius.rx).toBeGreaterThan(0);
    expect(cutout.border).toBeUndefined();
    expect(cutout.shadow).toBeUndefined();
    // the drop: in the last 0.15 s it moves down and fades
    const settled = pics(e, 3500)[0];
    const leaving = pics(e, 3950)[0];
    expect(leaving.dst.y).toBeGreaterThan(settled.dst.y);
    expect(leaving.opacity).toBeLessThan(1);
  });

  it("matches each image a little to the dim scene under it: darker, flatter, softened, a faint vignette", () => {
    // a dark room (luma 40/255) under a bright photo (mean 0.6)
    const plate = { w: 27, h: 48, cell: 40, luma: Buffer.alloc(27 * 48, 40).toString("base64") };
    const p = { images: [], plate, imageLuma: { "a.jpg": [0.6, 0.25] as [number, number] } } as unknown as CollageProps;
    const look = matchLook(p, "a.jpg", { x: 100, y: 300, w: 300, h: 200 })!;
    expect(look.exposure).toBeLessThan(0);
    expect(look.exposure).toBeGreaterThanOrEqual(GRADE.exposure[0]);
    expect(look.contrast).toBeLessThan(1);
    expect(look.contrast).toBeGreaterThanOrEqual(GRADE.contrast[0]);
    expect(look.saturation).toBeLessThan(1);
    expect(look.vignette).toBe(GRADE.vignette);
    // on the ops: the look and a slight softening, and none of it with grade=off
    const e = entry({ plate, imageLuma: { "a.jpg": [0.6, 0.25] } } as Partial<CollageProps>);
    const [photo] = pics(e, 1500);
    expect(photo.effects.map((f) => f.type)).toEqual(["look", "blur"]);
    const off = entry({ plate, grade: "off", imageLuma: { "a.jpg": [0.6, 0.25] } } as Partial<CollageProps>);
    expect(pics(off, 1500)[0].effects).toEqual([]);
  });

  it("gives a floating cut-out with look=cutout a drop shadow and a blob on an imagined ground below it", () => {
    const e = entry({ look: "cutout" });
    const ops = pics(e, 2500);
    const cut = ops.filter((o) => o.src === "cut.png");
    // the drop shadow, the ground blob, then the cut-out
    expect(cut).toHaveLength(3);
    const [drop, blob, picture] = cut;
    for (const s of [drop, blob]) {
      expect(s.effects[0]).toEqual({ type: "look", gain: [0, 0, 0] });
      expect(s.effects[1]).toMatchObject({ type: "blur", stage: "layer" });
      expect(s.opacity).toBeLessThan(1);
      expect(s.behind).toEqual(["person"]);
    }
    expect(blob.dst.h).toBeLessThan(picture.dst.h * 0.2);
    expect(blob.dst.y).toBeGreaterThan(picture.dst.y + picture.dst.h);
    expect(picture.border).toBeUndefined();
    // a photo with no alpha in a cutout block is drawn as it is, with no silhouette shadows
    expect(ops.filter((o) => o.src === "a.jpg")).toHaveLength(1);
  });

  it("grounds a cut-out on a surface: a tight contact line and a pool at its base, a cast shadow along the light", () => {
    const dst = { x: 100, y: 200, w: 200, h: 300 };
    const base = { z: 3, layer: "l", entry: 0, component: "collage" };
    const info = { width: 600, height: 900 };
    // the light from the left: the shadow falls right, and down onto the wall, cut off at the surface
    const [cast, pool, contact] = cutoutShadows(base, "cut.png", info, dst, 1, ["person"], true, { dx: 0.6, dy: 0.8 });
    expect(cast.dst.x).toBeGreaterThan(dst.x);
    expect(cast.dst.y).toBeGreaterThan(dst.y);
    expect(cast.dst.y + cast.dst.h).toBeCloseTo(dst.y + dst.h, 1);
    expect(cast.crop.h).toBeLessThan(info.height);
    // the base: the bottom rows of the silhouette, squashed across the foot and mostly under it (on the surface in
    // front), the contact darker and tighter
    for (const s of [pool, contact]) {
      expect(s.crop.y + s.crop.h).toBeCloseTo(info.height, 3);
      expect(s.dst.y).toBeLessThan(dst.y + dst.h);
      expect(s.dst.y + s.dst.h / 2).toBeGreaterThan(dst.y + dst.h);
    }
    expect(contact.dst.h).toBeLessThan(pool.dst.h);
    expect(contact.opacity).toBeGreaterThan(pool.opacity);
    expect(contact.opacity).toBeGreaterThan(cast.opacity);
    // light from the right: the shadow falls left
    const [left] = cutoutShadows(base, "cut.png", info, dst, 1, [], true, { dx: -0.6, dy: 0.8 });
    expect(left.dst.x).toBeLessThan(dst.x);
  });

  it("softens a cut-out as much as the room is out of focus, and shadows only what a cropped subject shows", () => {
    const blurOf = (e: LayerEntry) => {
      const pic = pics(e, 2500)
        .filter((o) => o.src === "cut.png")
        .pop()!;
      return pic.effects.find((f) => f.type === "blur") as { sigmaX: number };
    };
    const sharp = blurOf(entry({ look: "cutout" }));
    const soft = blurOf(entry({ look: "cutout", soft: 1 }));
    expect(soft.sigmaX).toBeGreaterThan(sharp.sigmaX * 3);
    // the photo cut the runner off at the bottom: the drop shadow only, no blob under the faded-out legs
    const cropped = entry({
      look: "cutout",
      images: [
        { src: "a.jpg", startMs: 1000 },
        { src: "cut.png", startMs: 2000, cut: ["bottom"] },
      ],
    });
    expect(pics(cropped, 2500).filter((o) => o.src === "cut.png")).toHaveLength(2);
  });

  it("pulls a cut-out further into the room than a photo", () => {
    const plate = { w: 27, h: 48, cell: 40, luma: Buffer.alloc(27 * 48, 40).toString("base64") };
    const own = { "a.jpg": [0.6, 0.25] as [number, number] };
    const photo = matchLook({ images: [], plate, imageLuma: own } as unknown as CollageProps, "a.jpg", {
      x: 100,
      y: 300,
      w: 300,
      h: 200,
    })!;
    const cut = matchLook({ images: [], plate, imageLuma: own, look: "cutout" } as unknown as CollageProps, "a.jpg", {
      x: 100,
      y: 300,
      w: 300,
      h: 200,
    })!;
    expect(cut.exposure!).toBeLessThan(photo.exposure!);
    expect(cut.exposure!).toBeGreaterThanOrEqual(GRADE.cutoutExposure[0]);
    expect(cut.vignette).toBeUndefined();
  });

  it("keeps two up at once: a third image replaces the first, unless stacked", () => {
    const three = (stack: boolean) =>
      entry({
        stack,
        images: [
          { src: "a.jpg", startMs: 1000 },
          { src: "a.jpg", startMs: 1500 },
          { src: "cut.png", startMs: 2000 },
        ],
      });
    expect(pics(three(false), 1900)).toHaveLength(2);
    expect(pics(three(false), 2000).map((o) => o.src)).toEqual(["a.jpg", "cut.png"]);
    expect(pics(three(true), 2000)).toHaveLength(3);
  });

  it("flashes white over a photo with in=flash", () => {
    const e = entry({ in: "flash" });
    const fills = collageOps(e, where, 1050, ctx).filter((o): o is FillOp => o.kind === "fill");
    expect(fills).toHaveLength(1);
    expect(fills[0].color).toBe("#FFFFFF");
    expect(collageOps(e, where, 1500, ctx).some((o) => o.kind === "fill")).toBe(false);
  });

  it("moves the images with the scene when the camera moves under the block", () => {
    // a 1.2× push in on the frame's middle between the block's first frame and t = 2.5 s
    const cam = (n: number): DrawOp => {
      const k = n >= 75 ? 1.2 : 1;
      const cw = W / k;
      const ch = H / k;
      return {
        src: "cam.mp4",
        crop: { x: (W - cw) / 2, y: (H - ch) / 2, w: cw, h: ch },
        dst: { x: 0, y: 0, w: W, h: H },
      } as DrawOp;
    };
    const moving = { ...ctx, picturesAt: (n: number) => [cam(n)] };
    const e = entry({});
    const [before] = collageOps(e, where, 2400, moving).filter((o): o is DrawOp => !o.kind);
    const [after] = collageOps(e, where, 2600, moving).filter((o): o is DrawOp => !o.kind);
    expect(after.dst.w).toBeCloseTo(before.dst.w * 1.2, 1);
    expect(after.dst.x - W / 2).toBeCloseTo((before.dst.x - W / 2) * 1.2, 1);
    expect(after.dst.y - H / 2).toBeCloseTo((before.dst.y - H / 2) * 1.2, 1);
  });

  it("names its images as stills the renderer has to load", () => {
    const comp = { layers: [{ name: "l", zIndex: 3, entries: [entry({})] }] } as unknown as Composition;
    expect(sourcesIn(comp).stills).toEqual(["a.jpg", "cut.png"]);
  });
});

describe("collage surfaces", () => {
  it("maps the room's surfaces through the camera's picture into the frame, dropping what falls outside", () => {
    // a 3840×2160 recording, its middle half shown full frame on a 1920×1080 frame (a 2× zoom)
    const info = { width: 3840, height: 2160 };
    const pic = { crop: { x: 960, y: 540, w: 1920, h: 1080 }, dst: { x: 0, y: 0, w: 1920, h: 1080 } };
    const got = surfacesInFrame(
      [
        { y: 0.5, x0: 0.3, x1: 0.45, score: 0.9, gap: 0.2 },
        { y: 0.1, x0: 0.3, x1: 0.45, score: 0.9, gap: null },
        { y: 0.6, x0: 0.05, x1: 0.26, score: 0.9, gap: null },
      ],
      info,
      pic,
      1920,
    );
    expect(got).toHaveLength(1);
    expect(got[0]).toEqual({ y: 540, x0: 192, x1: 768, score: 0.9, gap: 432 });
  });
});
