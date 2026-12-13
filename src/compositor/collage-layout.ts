// Image collage layout (docs/image-collage.md): where each image of a `collage` block goes, once per block. Images
// go round the head, in the space that is not the face, tucked partly behind the hair or shoulders: the person's
// matte over the block (./type-matte.ts grid) says how much of each candidate place the person would hide, and the
// place is searched on a grid and scored against the numbers measured on Oren John's collages (COLLAGE, below;
// ~/para/projects/studio-next/research/r15-oren-image-collage.md).
//
// Greedy, in the order the images arrive: each image takes the best place left, so an image that is already up never
// moves when the next one comes.
import { areaTables, type Coverage, faceMatte, type FaceBox } from "./type-layout";
import type { Rect } from "./types";

/**
 * R15's measures of 11 images on Oren John's talking-head shots (`_kaiBqInDlQ`), in face-box units (fw, fh: the
 * face detector's box, brow to chin) and frame units. One place for them.
 */
export const COLLAGE = {
  /** a side image's area, of fw × fh (measured 0.67–0.82 fw wide by 1.00–1.07 fh tall: about 0.8) */
  sideArea: 0.8,
  /** its height kept within these shares of the frame's height, its width within `maxW` of the frame's width */
  minH: 0.1,
  maxH: 0.34,
  maxW: 0.36,
  /** a landscape frame: Oren's face units would leave the sides of a wide frame empty, so a side image fills the free
   *  space beside the head instead, tucked `tuck` face widths behind it, at `sideMinW`–`sideMaxW` of the width and at
   *  most `sideMaxH` of the height */
  sideMinW: 0.3,
  sideMaxW: 0.44,
  sideMaxH: 0.62,
  /** a cut-out's box is its subject, with no picture round it: at most this share of a landscape frame's height */
  cutoutMaxH: 0.45,
  tuck: 0.15,
  /** place=wide: one picture across the top, 0.74 of the width (measured 0.64–0.74 W, 2.0–2.6 fw); portrait keeps
   *  it within 2.6 fw. A landscape one is 0.68 W, cut to at most `wideMaxH` of the height (its middle kept). */
  wideW: 0.74,
  wideWLandscape: 0.68,
  wideFw: 2.6,
  wideMaxH: 0.42,
  wideMaxHLandscape: 0.36,
  /** how much of an image the person hides: side images 1–11% measured (median 3%), wide ones 15–32% */
  band: [0.02, 0.12] as [number, number],
  bandMax: 0.25,
  wideBand: [0.12, 0.3] as [number, number],
  wideBandMax: 0.36,
  /** margins: portrait (a phone's UI; every Oren image's top is at 0.17–0.19 H), landscape */
  topPortrait: 0.17,
  topLandscape: 0.07,
  sidePortrait: 0.06,
  sideLandscape: 0.03,
  /** an image's bottom stays above this share of the height (the caption lane) */
  bottomPortrait: 0.62,
  bottomLandscape: 0.9,
  /** the face kept clear: no image over the face box inset this much at the sides and from the top (the forehead
   *  may be behind an image the hair hides) */
  faceInsetX: 0.1,
  faceInsetTop: 0.2,
  /** at most this many images up at once, unless stacked: the next one replaces the oldest (Oren: 1 or 2, a pair one
   *  each side of the head; the WD-40 article replaced by the can) */
  maxUp: 2,
  /** two images kept this far apart (of the frame's width) unless stacked */
  gap: 0.015,
  /** stack=yes: the new image covers this share of the one under it (a pile: mostly on top, offset) */
  stackCover: [0.5, 0.8] as [number, number],
  /** the search: grid steps of the frame, and the scales tried */
  step: 0.0125,
  scales: [1, 0.9, 0.8, 0.7, 0.6, 0.5],
  /** a portrait frame with a close face (a webcam take cropped to 9:16): when the room beside the head, plus the
   *  tuck, is under `frontRoom` of the width, no place behind the person reads (the images shrink into the top
   *  corners), so they go in front, as Oren's card look does (`qkybC0n9uvs`): a pile over the chest, `frontW` of the
   *  width, the top `frontChin` face heights under the chin, each later image offset by `frontStep` (of W, H), and
   *  the bottom above `frontBottom` of the height */
  frontRoom: 0.25,
  frontW: 0.5,
  frontChin: 0.03,
  frontStep: [0.06, 0.015] as [number, number],
  frontBottom: 0.96,
  /** look=card: the tilt, degrees, at least and at most */
  tilt: [1.5, 5] as [number, number],
  /** look=cutout on a surface in the room (a shelf, a desk edge): how much a place resting on one is preferred, for
   *  a surface scored `sure` or more (a weaker one, in proportion); the base sinks `sink` of the height into the edge so it stands on the
   *  lip, not above it; `support` of the base's middle (inset `baseInset` each side) must be over the surface; a
   *  cut-out taller than `fit` times the height up to the shelf above costs more (a thing on a shelf is about the
   *  shelf's size: a bottle twice the height of the books beside it reads as pasted on) */
  ground: { bonus: 1.6, sure: 0.5, sink: 0.004, support: 0.75, baseInset: 0.1, fit: 1.4 },
  /** a landscape cut-out's width at most (Oren's are 0.18–0.29 of the width): a product, not a backdrop */
  cutoutMaxW: 0.3,
  /** the scales a cut-out may take: smaller than a photo's, so it can fit a shelf */
  cutoutScales: [1, 0.9, 0.8, 0.7, 0.6, 0.5, 0.42],
};

/** A level edge in the room a cut-out could stand on, layout px (src/tools/collage-surfaces.ts via
 *  ./collage-plate.ts): its row, its run, how sure (0–1), and the height up to the surface above it. */
export interface LayoutSurface {
  y: number;
  x0: number;
  x1: number;
  score: number;
  gap: number | null;
}

export interface CollageImageIn {
  /** natural size, px */
  w: number;
  h: number;
  /** a cut-out whose photo cuts it off at the bottom (a runner at the waist): it stands on nothing */
  cutBottom?: boolean;
  /** where a cut-out's subject ends, a share of its height from the top (the rest is margin); default 1 */
  foot?: number;
}

export interface PlacedImage extends Rect {
  /** degrees clockwise (look=card) */
  rotation: number;
  /** the part of the image shown, as shares of its width and height (a landscape place=wide cuts it to fit) */
  crop?: Rect;
  /** the share of the image the person hides, at the worst frame sampled */
  hidden: number;
  /** drawn in front of the person (a portrait frame with no room behind: COLLAGE.frontRoom) */
  front?: boolean;
  scale: number;
  /** look=cutout: the row of the room's surface it stands on (layout px), when it rests on one */
  surface?: number;
}

export interface CollageLayout {
  images: PlacedImage[];
  /** the face box the layout went round (median over the block) */
  face?: Rect;
}

export interface CollageOptions {
  matte?: Coverage;
  place?: "auto" | "wide";
  size?: number;
  stack?: boolean;
  look?: "flat" | "card" | "cutout";
  seed?: number;
  /** the images go behind the person (else the person's matte is only a guide) */
  behind?: boolean;
  /** look=cutout: the room's surfaces, where a cut-out is preferred to stand */
  surfaces?: LayoutSurface[];
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)] : 0;
};
const intersect = (a: Rect, b: Rect): number =>
  Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
const grow = (r: Rect, d: number): Rect => ({ x: r.x - d, y: r.y - d, w: r.w + 2 * d, h: r.h + 2 * d });

/** The frame a collage's layout is made in, the scene as it frames it: the block's first. */
export function collageRefFrame(entry: { startMs: number }, fps: number): number {
  return Math.round((entry.startMs / 1000) * fps);
}

/** A small seeded generator (mulberry32), so a block's tilts are the same every frame and every render. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Place the images (in arrival order) in a W×H frame round `faces` (frame px; none: a head in the middle). */
export function layoutCollage(
  imgs: CollageImageIn[],
  faces: FaceBox[],
  W: number,
  H: number,
  opts: CollageOptions = {},
): CollageLayout {
  const portrait = H > W;
  const face: Rect = faces.length
    ? {
        x: median(faces.map((f) => f.x)),
        y: median(faces.map((f) => f.y)),
        w: median(faces.map((f) => f.w)),
        h: median(faces.map((f) => f.h)),
      }
    : { x: 0.4 * W, y: 0.3 * H, w: 0.2 * W, h: 0.2 * W };
  const cover = opts.matte ?? (faces.length ? faceMatte(faces, W, H) : undefined);
  const tables = cover ? areaTables(cover) : [];
  /** the share of rect r the person covers, at the worst frame */
  const hiddenOf = (r: Rect): number => {
    if (!cover) return 0;
    const c = cover.cell;
    const X0 = Math.max(0, Math.floor(r.x / c));
    const X1 = Math.min(cover.w, Math.ceil((r.x + r.w) / c));
    const Y0 = Math.max(0, Math.floor(r.y / c));
    const Y1 = Math.min(cover.h, Math.ceil((r.y + r.h) / c));
    if (X1 <= X0 || Y1 <= Y0) return 0;
    const cells = (X1 - X0) * (Y1 - Y0);
    let worst = 0;
    for (const t of tables) {
      const s =
        t[Y1 * (cover.w + 1) + X1] -
        t[Y0 * (cover.w + 1) + X1] -
        t[Y1 * (cover.w + 1) + X0] +
        t[Y0 * (cover.w + 1) + X0];
      worst = Math.max(worst, s / cells);
    }
    return worst;
  };

  const wide = opts.place === "wide";
  const top = (portrait ? COLLAGE.topPortrait : COLLAGE.topLandscape) * H;
  const side = (portrait ? COLLAGE.sidePortrait : COLLAGE.sideLandscape) * W;
  const bottom = (portrait ? COLLAGE.bottomPortrait : COLLAGE.bottomLandscape) * H;
  const [lo, hi] = wide ? COLLAGE.wideBand : COLLAGE.band;
  const max = wide ? COLLAGE.wideBandMax : COLLAGE.bandMax;
  const faceClear: Rect = {
    x: face.x + COLLAGE.faceInsetX * face.w,
    y: face.y + COLLAGE.faceInsetTop * face.h,
    w: face.w * (1 - 2 * COLLAGE.faceInsetX),
    h: face.h * (1 - COLLAGE.faceInsetTop),
  };
  // the head: hair over the box to the chin, a little wider than the box (what the images tuck behind)
  const head: Rect = { x: face.x - 0.1 * face.w, y: face.y - 0.55 * face.h, w: face.w * 1.2, h: face.h * 1.55 };
  const faceCx = face.x + face.w / 2;
  const size = opts.size ?? 1;
  const rand = rng(opts.seed ?? 7);

  /** the free width beside the head, left (-1) and right (+1), to the side margin */
  const free = (s: number): number => (s < 0 ? head.x - side : W - side - (head.x + head.w));

  /** an image's size at scale 1 (on side `s` of the head, landscape): the measured area, or a landscape frame's free
   *  space, kept within the frame's bounds; `crop` when the image is cut to fit */
  const baseSize = (im: CollageImageIn, s: number): { w: number; h: number; crop?: Rect } => {
    const a = im.w / Math.max(1, im.h);
    if (wide && !portrait) {
      // as wide as Oren's, cut to a band: the middle of the picture, its full width
      const w = Math.min(COLLAGE.wideWLandscape * W, W - 2 * side) * size;
      const h = Math.min(w / a, COLLAGE.wideMaxHLandscape * H);
      // the image at width w is w/a tall; the box shows h of it
      const ch = Math.min(1, h / (w / a));
      return { w, h, crop: { x: 0, y: (1 - ch) / 2, w: 1, h: ch } };
    }
    if (wide) {
      let w = Math.min(COLLAGE.wideW * W, COLLAGE.wideFw * face.w) * size;
      let h = w / a;
      if (h > COLLAGE.wideMaxH * H) [h, w] = [COLLAGE.wideMaxH * H, COLLAGE.wideMaxH * H * a];
      return { w, h };
    }
    if (!portrait) {
      const maxW = (opts.look === "cutout" ? COLLAGE.cutoutMaxW : COLLAGE.sideMaxW) * W;
      let w = Math.max(Math.min(COLLAGE.sideMinW * W, maxW), Math.min(maxW, free(s) + COLLAGE.tuck * face.w)) * size;
      let h = w / a;
      const maxH = (opts.look === "cutout" ? COLLAGE.cutoutMaxH : COLLAGE.sideMaxH) * H * size;
      if (h > maxH) [h, w] = [maxH, maxH * a];
      return { w, h };
    }
    const area = COLLAGE.sideArea * face.w * face.h * size * size;
    let h = Math.sqrt(area / a);
    h = Math.max(COLLAGE.minH * H * size, Math.min(COLLAGE.maxH * H * size, h));
    let w = h * a;
    if (w > COLLAGE.maxW * W * size) [w, h] = [COLLAGE.maxW * W * size, (COLLAGE.maxW * W * size) / a];
    return { w, h };
  };

  // look=cutout: the surfaces a cut-out may rest on (only those off the face: the face is never covered anyway)
  const grounds = opts.look === "cutout" ? (opts.surfaces ?? []) : [];
  const sink = COLLAGE.ground.sink * H;
  /** the surface a place at (x, y, w, h) stands on: its base (`foot` of the way down) on the edge, sunk a little,
   *  and over it */
  const restsOn = (x: number, y: number, w: number, h: number, foot = 1): LayoutSurface | undefined => {
    const b0 = x + COLLAGE.ground.baseInset * w;
    const b1 = x + (1 - COLLAGE.ground.baseInset) * w;
    let best: LayoutSurface | undefined;
    for (const g of grounds) {
      if (Math.abs(y + foot * h - (g.y + sink)) > 1) continue;
      const over = Math.max(0, Math.min(b1, g.x1) - Math.max(b0, g.x0)) / (b1 - b0);
      if (over < COLLAGE.ground.support) continue;
      if (!best || g.score > best.score) best = g;
    }
    return best;
  };
  const scales = opts.look === "cutout" ? COLLAGE.cutoutScales : COLLAGE.scales;

  const placed: PlacedImage[] = [];
  // a close face on a portrait frame: no room behind, so a pile in front over the chest (COLLAGE.frontRoom)
  const room = Math.max(free(-1), free(1)) + COLLAGE.tuck * face.w;
  if (portrait && !wide && opts.look !== "cutout" && faces.length && room < COLLAGE.frontRoom * W) {
    const y0 = face.y + face.h + COLLAGE.frontChin * face.h;
    imgs.forEach((im, i) => {
      const a = im.w / Math.max(1, im.h);
      const dy = i * COLLAGE.frontStep[1] * H;
      let w = COLLAGE.frontW * W * size;
      let h = w / a;
      // every image of the pile the same height room, the pile's offsets included
      const maxH = Math.max(
        COLLAGE.minH * H,
        COLLAGE.frontBottom * H - y0 - (imgs.length - 1) * COLLAGE.frontStep[1] * H,
      );
      if (h > maxH) [h, w] = [maxH, maxH * a];
      const dx = i === 0 ? 0 : (i % 2 ? 1 : -1) * COLLAGE.frontStep[0] * W;
      const x = Math.min(Math.max((W - w) / 2 + dx, side), W - side - w);
      const y = Math.min(y0 + dy, COLLAGE.frontBottom * H - h);
      const tilt = COLLAGE.tilt[0] + (COLLAGE.tilt[1] - COLLAGE.tilt[0]) * rand();
      const rotation = opts.look === "card" ? (i % 2 ? 1 : -1) * tilt : 0;
      const r3 = (n: number) => Math.round(n * 1000) / 1000;
      placed.push({ x: r3(x), y: r3(y), w: r3(w), h: r3(h), rotation: r3(rotation), hidden: 0, scale: 1, front: true });
    });
    return { images: placed, face };
  }
  const stepX = COLLAGE.step * W;
  const stepY = COLLAGE.step * H;
  // a landscape side image is sized by its side's free space, so each side is its own search
  const sides = portrait || wide ? [0] : [-1, 1];
  for (const im of imgs) {
    let best: { r: Rect; pen: number; hidden: number; scale: number; crop?: Rect; surface?: number } | undefined;
    const prev = placed[placed.length - 1];
    const prevSide = prev ? Math.sign(prev.x + prev.w / 2 - faceCx) : 0;
    for (const onSide of sides)
      for (const scale of scales) {
        const b = baseSize(im, onSide);
        const w = b.w * scale;
        const h = b.h * scale;
        // the grid's rows, and for a cut-out each row that stands it on a surface
        const ys: number[] = [];
        for (let y = top; y + h <= bottom + 1e-6; y += stepY) ys.push(y);
        for (const g of grounds) {
          const y = g.y + sink - (im.foot ?? 1) * h;
          if (y >= top - 1e-6 && y + h <= bottom + 1e-6) ys.push(y);
        }
        for (const y of ys)
          for (let x = side; x + w <= W - side + 1e-6; x += stepX) {
            if (onSide && Math.sign(x + w / 2 - faceCx) !== onSide) continue;
            const r = { x, y, w, h };
            if (intersect(r, faceClear) > 0) continue;
            const hidden = opts.behind === false ? 0 : hiddenOf(r);
            if (hidden > max) continue;
            let pen = 0;
            // apart from the images already up, or (stack=yes) partly over the last one
            let clash = false;
            // the images still up when this one comes: all of a pile, else the last maxUp - 1
            const up = opts.stack ? placed : placed.slice(placed.length - (COLLAGE.maxUp - 1));
            for (const p of up) {
              const o = intersect(grow(r, COLLAGE.gap * W * 0.5), grow(p, COLLAGE.gap * W * 0.5));
              if (!o) continue;
              if (!opts.stack) clash = true;
              else if (p !== prev) pen += (4 * intersect(r, p)) / (w * h);
            }
            if (clash) continue;
            if (opts.stack && prev) {
              const share = intersect(r, prev) / Math.min(w * h, prev.w * prev.h);
              const [a0, a1] = COLLAGE.stackCover;
              pen += share < a0 ? 1 + 8 * (a0 - share) : share > a1 ? 6 * (share - a1) : 0;
            }
            // in the band: the head hides a corner, not the picture
            pen += hidden > hi ? 10 * (hidden - hi) : hidden < lo ? 2 * (lo - hidden) : 0;
            // close to the head: the gap between the image and the head, of the face width
            const gx = Math.max(0, head.x - (x + w), x - (head.x + head.w));
            const gy = Math.max(0, head.y - (y + h), y - (head.y + head.h));
            pen += (0.8 * Math.hypot(gx, gy)) / face.w;
            // a shared top line (Oren's images all top out at one height): the first image's, else the margin
            const want = placed.length ? placed[0].y : top;
            pen += (2 * Math.abs(y - want)) / H;
            // up by the head rather than down by the chest (a landscape side image is as tall as the free space)
            pen += ((portrait ? 0.5 : 0.15) * Math.max(0, y + h - (face.y + 0.5 * face.h))) / face.h;
            // the other side of the head from the image before (a pile stays where it is)
            const s = Math.sign(x + w / 2 - faceCx);
            if (prev && !wide && !opts.stack && s === prevSide) pen += 0.35;
            // big rather than small
            pen += 1.2 * (1 - scale);
            if (wide) pen += (3 * Math.abs(x + w / 2 - faceCx)) / W;
            // a cut-out standing on a shelf or a desk edge, no taller than the room above it allows
            const g = grounds.length && !im.cutBottom ? restsOn(x, y, w, h, im.foot) : undefined;
            if (g) {
              pen -= COLLAGE.ground.bonus * Math.min(1, g.score / COLLAGE.ground.sure);
              if (g.gap && h > COLLAGE.ground.fit * g.gap) pen += 3 * (h / (COLLAGE.ground.fit * g.gap) - 1);
            }
            if (!best || pen < best.pen) best = { r, pen, hidden, scale, crop: b.crop, surface: g?.y };
          }
      }
    if (!best) {
      // nowhere clear: the smallest size in the top corner on the side away from the image before (reported)
      const b = baseSize(im, prevSide < 0 ? 1 : -1);
      const w = b.w * 0.5;
      const h = b.h * 0.5;
      const x = prevSide < 0 ? W - side - w : side;
      best = { r: { x, y: top, w, h }, pen: Infinity, hidden: hiddenOf({ x, y: top, w, h }), scale: 0.5 };
    }
    const s = Math.sign(best.r.x + best.r.w / 2 - faceCx) || 1;
    const tilt = COLLAGE.tilt[0] + (COLLAGE.tilt[1] - COLLAGE.tilt[0]) * rand();
    const flip = rand() < 0.25 ? -1 : 1;
    // a pile's cards lean alternately, so each one reads as a new card on top
    const rotation =
      opts.look !== "card" ? 0 : opts.stack && prev ? -(Math.sign(prev.rotation) || s) * tilt : s * tilt * flip;
    const r3 = (n: number) => Math.round(n * 1000) / 1000;
    placed.push({
      x: r3(best.r.x),
      y: r3(best.r.y),
      w: r3(best.r.w),
      h: r3(best.r.h),
      rotation: r3(rotation),
      ...(best.crop ? { crop: best.crop } : {}),
      hidden: r3(best.hidden),
      scale: best.scale,
      ...(best.surface !== undefined ? { surface: best.surface } : {}),
    });
  }
  return { images: placed, face };
}
