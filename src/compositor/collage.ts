// Image collage, at a frame (docs/image-collage.md): the block's layout (./collage-layout.ts, once per block) and
// each image's entrance and the block's exit at this frame, as picture ops (still images) for the renderer. The
// entry's behind= (person, by default) goes on every op, so the person's occluder follows them (./occlude.ts).
//
//   cut    the image is there at once (Oren John's: every image on his talking-head shots, 0 frames)
//   pop    up from nothing in two frames while it settles from 92% (his card collages: a one-frame dissolve and a
//          slight growth)
//   scale  grows from nothing with a little overshoot (0.25 s)
//   slide  in from the nearest side of the frame (0.3 s)
//   flash  a cut under a white flash that fades (0.2 s)
//
// The images all leave together at the block's end: at once (cut, Oren's), fading (fade) or dropping away (drop,
// the card collages': down and out in 0.15 s).
import { blockFaces, type TypeContext, type TypeProps } from "./type";
import { COLLAGE, collageRefFrame, layoutCollage, type CollageLayout, type LayoutSurface } from "./collage-layout";
import type { MatteGrid } from "./type-matte";
import type { PlateGrid } from "./collage-plate";
import type { DrawOp, Effect, FillOp, LookEffect, Op, Rect } from "./types";
import type { LayerEntry } from "../types/composition";
import type { CollageImagePlan } from "../planner/collage-block";

export type CollageIn = "cut" | "pop" | "scale" | "slide" | "flash";
export type CollageOut = "cut" | "fade" | "drop";

/** A collage entry's props, as the planner (src/planner/collage-block.ts) and ./type-matte.ts leave them. */
export interface CollageProps {
  images: CollageImagePlan[];
  faces?: TypeProps["faces"];
  in?: CollageIn;
  out?: CollageOut;
  look?: "flat" | "card" | "cutout";
  grade?: "match" | "off";
  place?: "auto" | "wide";
  scale?: number;
  stack?: boolean;
  seed?: number;
  behind?: string[];
  /** the person's matte under the block (./type-matte.ts, stamped before the draw list is written) */
  matteGrid?: MatteGrid;
  /** grade=match: the scene's luma at the layout's frame, and each image's (./collage-plate.ts) */
  plate?: PlateGrid;
  imageLuma?: Record<string, [number, number]>;
  /** look=cutout: the room's surfaces in layout px, where a cast shadow falls, and how soft the room is (0 sharp,
   *  1 well out of focus) (./collage-plate.ts) */
  surfaces?: LayoutSurface[];
  light?: { dx: number; dy: number };
  soft?: number;
}

/** Entrance and exit timings, seconds; the card look's edge, corner and shadow, of the image's shorter side. */
export const CE = {
  pop: { fadeS: 0.067, settleS: 0.2, from: 0.92 },
  scale: { s: 0.25, overshoot: 1.6 },
  slide: { s: 0.3 },
  flash: { s: 0.2, from: 0.85 },
  exit: { fadeS: 0.15, dropS: 0.15, dropH: 0.08 },
  card: { radius: 0.045, border: 0.018, borderColor: "#FFFFFF", shadowDy: 0.025, shadowBlur: 0.06 },
  shadowColor: "rgba(0,0,0,0.35)",
  /**
   * look=cutout's shadows, of the cut-out's size, each its own silhouette blacked and blurred. Standing on a surface:
   * `contact`, the bottom `rows` of it squashed to a tight dark line where it touches; `occlusion`, a wider, softer
   * pool round the base; `cast`, the whole silhouette pushed along the room's light onto what is behind it, cut off
   * at the surface. The base shadows reach `below` of their height under the foot (on the surface in front of it),
   * the rest hidden behind the cut-out. Floating (no surface under it): `float`, a blob on an imagined ground below, and `drop`.
   */
  contact: { rows: 0.12, h: 0.045, below: 0.7, inset: 0.04, blur: 0.006, opacity: 0.9 },
  occlusion: { rows: 0.3, h: 0.1, below: 0.6, grow: 0.12, blur: 0.022, opacity: 0.6 },
  cast: { dx: 0.09, dy: 0.05, blur: 0.02, opacity: 0.5 },
  float: { h: 0.09, inset: 0.1, dy: 0.07, blur: 0.035, opacity: 0.6 },
  drop: { dx: 0.02, dy: 0.03, blur: 0.02, opacity: 0.35 },
  /** a cast shadow's direction when the room's light is not known: down and to the right */
  light: { dx: 0.45, dy: 0.89 },
};

/**
 * grade=match: how far each image is pulled toward the scene where it sits (its brightness and contrast measured
 * under its box at the layout's frame), and the softening and vignette that sit it in a camera's picture. Subtle:
 * the image must still read, so exposure is kept within `exposure` stops and contrast within `contrast`.
 */
export const GRADE = {
  pull: 0.4,
  /** a cut-out has no frame to read as a picture, so it is pulled further into the room, and may darken more */
  cutoutPull: 0.75,
  cutoutExposure: [-1.5, 0.1] as [number, number],
  cutoutContrast: [0.75, 1.05] as [number, number],
  /** a cut-out in a soft (out of focus) room is as soft: up to this much more blur, px at 1080 lines, at soft=1 */
  cutoutDefocusPx: 3.5,
  exposure: [-0.9, 0.2] as [number, number],
  contrast: [0.82, 1.05] as [number, number],
  /** saturation when it is darkened by a stop (a dim room is less colourful), scaled by the darkening */
  saturation: 0.88,
  /** the softening, px at a 1080-line frame */
  blurPx: 0.5,
  vignette: 0.16,
};

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const easeOut = (p: number) => 1 - (1 - p) ** 3;
const backOut = (p: number, k: number) => 1 + (k + 1) * (p - 1) ** 3 + k * (p - 1) ** 2;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

const layouts = new WeakMap<LayerEntry, CollageLayout>();

/** The block's layout, once per entry: the images round the face the pictures under it show. */
export function collageLayout(entry: LayerEntry, c: TypeContext): CollageLayout {
  const known = layouts.get(entry);
  if (known) return known;
  const p = entry.props as unknown as CollageProps;
  const faces = blockFaces(
    { faces: p.faces } as TypeProps,
    entry.startMs,
    entry.endMs,
    c,
    collageRefFrame(entry, c.fps),
  );
  const g = p.matteGrid;
  const matte = g
    ? { w: g.w, h: g.h, cell: g.cell, frames: g.frames.map((f) => new Uint8Array(Buffer.from(f, "base64"))) }
    : undefined;
  // arrival order: an image placed earlier keeps its place when the next one comes
  const order = p.images.map((_, i) => i).sort((a, b) => p.images[a].startMs - p.images[b].startMs || a - b);
  const sized = order.map((i) => {
    const info = c.sources[p.images[i].src];
    return {
      w: info?.width ?? 4,
      h: info?.height ?? 3,
      cutBottom: !!p.images[i].cut?.includes("bottom"),
      foot: p.images[i].foot,
    };
  });
  const lay = layoutCollage(sized, faces, c.width, c.height, {
    matte,
    place: p.place,
    size: p.scale,
    stack: p.stack,
    look: p.look,
    seed: p.seed,
    behind: !!p.behind?.length,
    surfaces: p.surfaces,
  });
  const images = new Array<CollageLayout["images"][number]>(p.images.length);
  order.forEach((i, k) => (images[i] = lay.images[k]));
  const out = { ...lay, images };
  layouts.set(entry, out);
  if (process.env.STUDIO_COLLAGE_DEBUG)
    console.error(
      `collage ${(entry.startMs / 1000).toFixed(2)}s: ${matte ? `matte ${matte.frames.length} frames` : `${faces.length} faces`}` +
        p.images
          .map((im, i) => {
            const r = images[i];
            return `\n  ${im.src} @${(im.startMs / 1000).toFixed(2)}s${im.word ? ` "${im.word}"` : ""}: ${[r.x, r.y, r.w, r.h].map(Math.round).join(",")} hidden ${Math.round(r.hidden * 100)}% scale ${r.scale}${r.rotation ? ` tilt ${r.rotation}°` : ""}${r.surface !== undefined ? ` on the surface at y ${Math.round(r.surface)}` : p.look === "cutout" ? " floating" : ""}`;
          })
          .join(""),
    );
  return out;
}

/** grade=match's look for an image placed at `r` (layout px, the layout's frame): toward the scene under it. */
export function matchLook(p: CollageProps, src: string, r: Rect): LookEffect | undefined {
  const g = p.plate;
  const own = p.imageLuma?.[src];
  if (!g || !own) return undefined;
  const cells = Buffer.from(g.luma, "base64");
  const X0 = Math.max(0, Math.floor(r.x / g.cell));
  const X1 = Math.min(g.w, Math.ceil((r.x + r.w) / g.cell));
  const Y0 = Math.max(0, Math.floor(r.y / g.cell));
  const Y1 = Math.min(g.h, Math.ceil((r.y + r.h) / g.cell));
  const ys: number[] = [];
  for (let y = Y0; y < Y1; y++) for (let x = X0; x < X1; x++) ys.push(cells[y * g.w + x] / 255);
  if (!ys.length) return undefined;
  // the scene's typical brightness there (the median: a lamp or the face does not decide it) and its spread
  ys.sort((a, b) => a - b);
  const mp = ys[Math.floor(ys.length / 2)];
  const sp = Math.sqrt(ys.reduce((s, y) => s + (y - mp) ** 2, 0) / ys.length);
  const [mi, si] = own;
  const cutout = p.look === "cutout";
  const mt = mi + (cutout ? GRADE.cutoutPull : GRADE.pull) * (mp - mi);
  const clamp = (v: number, [lo, hi]: [number, number]) => Math.max(lo, Math.min(hi, v));
  // gamma-encoded luma to linear stops (about 2.2 per encoded doubling)
  const exposure = clamp(
    2.2 * Math.log2(Math.max(0.02, mt) / Math.max(0.02, mi)),
    cutout ? GRADE.cutoutExposure : GRADE.exposure,
  );
  const st = si + (cutout ? GRADE.cutoutPull : GRADE.pull) * (sp - si);
  const contrast = clamp(si > 0.01 ? st / si : 1, cutout ? GRADE.cutoutContrast : GRADE.contrast);
  const saturation = 1 - (1 - GRADE.saturation) * Math.max(0, -exposure);
  return {
    type: "look",
    exposure: r3(exposure),
    contrast: r3(contrast),
    saturation: r3(saturation),
    ...(p.look === "cutout" ? {} : { vignette: GRADE.vignette }),
  };
}

/** The biggest moving picture at frame n: the camera. */
function cameraAt(c: TypeContext, n: number) {
  return c
    .picturesAt(n)
    .filter((o) => !o.still && o.dst.w > 0 && o.dst.h > 0)
    .sort((a, b) => b.dst.w * b.dst.h - a.dst.w * a.dst.h)[0];
}

/** How the scene moved since the layout's frame: x' = kx·x + bx, y' = ky·y + by. The layout is made in the block's
 *  first frame; a zoom, a push or a reframe under the block carries the images with the scene, so the person keeps
 *  hiding the same part of each and the face stays clear. */
function pinAt(entry: LayerEntry, tMs: number, c: TypeContext) {
  const id = { kx: 1, bx: 0, ky: 1, by: 0 };
  const ref = cameraAt(c, collageRefFrame(entry, c.fps));
  const cur = cameraAt(c, Math.round((tMs / 1000) * c.fps));
  if (!ref || !cur) return id;
  if (ref.src !== cur.src) return id;
  // frame → recording through ref, recording → frame through cur
  const ax = ref.crop.w / ref.dst.w;
  const ay = ref.crop.h / ref.dst.h;
  const cx = cur.dst.w / cur.crop.w;
  const cy = cur.dst.h / cur.crop.h;
  return {
    kx: ax * cx,
    bx: cur.dst.x + (ref.crop.x - ref.dst.x * ax - cur.crop.x) * cx,
    ky: ay * cy,
    by: cur.dst.y + (ref.crop.y - ref.dst.y * ay - cur.crop.y) * cy,
  };
}

/** A cut-out's shadows, drawn before it and behind the person like it, each its own silhouette (the rows `rows` of
 *  its source, 0–1 from the top) blacked and blurred. On a surface (`grounded`): a tight contact line and a soft
 *  pool at its base, and a cast shadow along the room's light (`light`) cut off at the surface; else a blob on an
 *  imagined ground below it and a drop shadow. */
export function cutoutShadows(
  base: { z: number; layer: string; entry: number; component: string },
  src: string,
  info: { width: number; height: number },
  dst: Rect,
  opacity: number,
  behind: string[],
  grounded: boolean,
  light: { dx: number; dy: number } = CE.light,
  footShare = 1,
): DrawOp[] {
  const big = Math.max(dst.w, dst.h);
  const shadow = (to: Rect, blur: number, k: number, rows: [number, number] = [0, 1]): DrawOp => ({
    ...base,
    src,
    srcTimeMs: 0,
    srcFrame: 0,
    alpha: true,
    crop: { x: 0, y: r3(rows[0] * info.height), w: info.width, h: r3((rows[1] - rows[0]) * info.height) },
    dst: { x: r3(to.x), y: r3(to.y), w: r3(to.w), h: r3(to.h) },
    cornerRadius: { rx: 0, ry: 0 },
    opacity: r3(Math.min(1, opacity) * k),
    effects: [
      { type: "look", gain: [0, 0, 0] },
      { type: "blur", sigmaX: r3(blur * big), sigmaY: r3(blur * big), stage: "layer" },
    ],
    still: true,
    behind,
  });
  // where the subject ends (the cut-out keeps a margin under it), and the rows of the source above that
  const foot = dst.y + footShare * dst.h;
  const end = footShare;
  if (!grounded) {
    const F = CE.float;
    const D = CE.drop;
    return [
      shadow({ x: dst.x + D.dx * dst.w, y: dst.y + D.dy * dst.h, w: dst.w, h: dst.h }, D.blur, D.opacity),
      shadow(
        {
          x: dst.x + F.inset * dst.w,
          y: foot + (F.dy - F.h / 2) * dst.h,
          w: dst.w * (1 - 2 * F.inset),
          h: dst.h * F.h,
        },
        F.blur,
        F.opacity,
      ),
    ];
  }
  const C = CE.contact;
  const O = CE.occlusion;
  const K = CE.cast;
  // the cast shadow, on what is behind: pushed along the light, and only down to the surface (its rows past the
  // surface would be on the shelf's lip, in front of it)
  const sx = light.dx * K.dx * dst.w;
  const sy = Math.max(0, light.dy * K.dy * dst.h);
  const keep = Math.max(0.05, footShare - sy / dst.h);
  return [
    shadow({ x: dst.x + sx, y: dst.y + sy, w: dst.w, h: dst.h * keep }, K.blur, K.opacity, [0, keep]),
    shadow(
      { x: dst.x - O.grow * dst.w, y: foot - (1 - O.below) * O.h * dst.h, w: dst.w * (1 + 2 * O.grow), h: dst.h * O.h },
      O.blur,
      O.opacity,
      [end - O.rows, end],
    ),
    shadow(
      {
        x: dst.x + C.inset * dst.w,
        y: foot - (1 - C.below) * C.h * dst.h,
        w: dst.w * (1 - 2 * C.inset),
        h: dst.h * C.h,
      },
      C.blur,
      C.opacity,
      [end - C.rows, end],
    ),
  ];
}

/** The ops of a collage entry at composition time `tMs`. */
export function collageOps(
  entry: LayerEntry,
  where: { z: number; layer: string; entry: number },
  tMs: number,
  c: TypeContext,
): Op[] {
  const p = entry.props as unknown as CollageProps;
  const lay = collageLayout(entry, c);
  const card = p.look === "card";
  const entrance: CollageIn = p.in ?? (card ? "pop" : "cut");
  const exit: CollageOut = p.out ?? (card ? "drop" : "cut");
  const behind = p.behind ?? [];
  const toEnd = (entry.endMs - tMs) / 1000;
  if (toEnd <= 0) return [];
  // the exit: every image together
  let exitK = 1;
  let exitDy = 0;
  if (exit === "fade") exitK = clamp01(toEnd / CE.exit.fadeS);
  if (exit === "drop") {
    const e = 1 - clamp01(toEnd / CE.exit.dropS);
    exitK = 1 - e;
    exitDy = easeOut(e) * CE.exit.dropH * c.height;
  }
  if (exitK <= 0) return [];

  const ops: Op[] = [];
  const base = { ...where, component: "collage" };
  const pin = pinAt(entry, tMs, c);
  // in arrival order, so a later image lands on top of an earlier one
  const order = p.images.map((_, i) => i).sort((a, b) => p.images[a].startMs - p.images[b].startMs || a - b);
  // unless stacked, at most COLLAGE.maxUp up: an image leaves, on a cut, when the one maxUp after it comes
  const leaves = new Map(
    p.stack ? [] : order.slice(0, -COLLAGE.maxUp).map((i, k) => [i, p.images[order[k + COLLAGE.maxUp]].startMs]),
  );
  for (const i of order) {
    const im = p.images[i];
    if (tMs >= (leaves.get(i) ?? Infinity)) continue;
    const placed = lay.images[i];
    const info = c.sources[im.src];
    if (!placed || !info) continue;
    const r = {
      ...placed,
      x: pin.kx * placed.x + pin.bx,
      y: pin.ky * placed.y + pin.by,
      w: pin.kx * placed.w,
      h: pin.ky * placed.h,
    };
    const cut = placed.crop ?? { x: 0, y: 0, w: 1, h: 1 };
    const t = (tMs - im.startMs) / 1000;
    if (t < 0) continue;
    let k = 1;
    let opacity = exitK;
    let dx = 0;
    let dy = exitDy;
    let flash = 0;
    if (entrance === "pop") {
      opacity *= clamp01(t / CE.pop.fadeS);
      k = CE.pop.from + (1 - CE.pop.from) * easeOut(clamp01(t / CE.pop.settleS));
    } else if (entrance === "scale") {
      const q = clamp01(t / CE.scale.s);
      k = Math.max(0.001, backOut(q, CE.scale.overshoot));
      opacity *= clamp01(q * 4);
    } else if (entrance === "slide") {
      const q = easeOut(clamp01(t / CE.slide.s));
      // from the nearest side: off the frame by its own width (or height, from the top)
      const left = r.x + r.w;
      const right = c.width - r.x;
      const up = r.y + r.h;
      const m = Math.min(left, right, up);
      if (m === up) dy -= (1 - q) * up;
      else dx = (m === left ? -1 : 1) * (1 - q) * m;
    } else if (entrance === "flash") {
      flash = CE.flash.from * (1 - clamp01(t / CE.flash.s));
    }
    if (opacity <= 0) continue;
    const dst: Rect = {
      x: r3(r.x + dx + (r.w * (1 - k)) / 2),
      y: r3(r.y + dy + (r.h * (1 - k)) / 2),
      w: r3(r.w * k),
      h: r3(r.h * k),
    };
    const short = Math.min(dst.w, dst.h);
    const effects: Effect[] = [];
    if (p.grade !== "off") {
      const look = matchLook(p, im.src, placed);
      if (look) effects.push(look);
      // a cut-out stands in the room, so it is as out of focus as the room is
      const px = GRADE.blurPx + (p.look === "cutout" && info.alpha ? GRADE.cutoutDefocusPx * (p.soft ?? 0) : 0);
      const sigma = r3((px * c.height) / 1080);
      effects.push({ type: "blur", sigmaX: sigma, sigmaY: sigma, stage: "content" });
    }
    if (p.look === "cutout" && info.alpha) {
      const grounded = placed.surface !== undefined;
      const shadows = cutoutShadows(base, im.src, info, dst, opacity, behind, grounded, p.light, im.foot);
      // a subject the photo cuts off at the bottom fades out there: no shadow under what is not drawn
      ops.push(...(im.cut?.includes("bottom") ? shadows.slice(0, 1) : shadows));
    }
    // a cut-out (a png with alpha) gets no edge, corners or shadow: they would draw its box
    const decorate = card && !info.alpha;
    const radius = decorate ? r3(CE.card.radius * short) : 0;
    const pic: DrawOp = {
      ...base,
      src: im.src,
      srcTimeMs: 0,
      srcFrame: 0,
      alpha: !!info.alpha,
      crop: {
        x: r3(cut.x * info.width),
        y: r3(cut.y * info.height),
        w: r3(cut.w * info.width),
        h: r3(cut.h * info.height),
      },
      dst,
      cornerRadius: { rx: radius, ry: radius },
      opacity: r3(Math.min(1, opacity)),
      effects,
      still: true,
      behind: placed.front ? [] : behind,
      ...(r.rotation ? { rotation: r.rotation } : {}),
      ...(decorate
        ? {
            border: { width: r3(CE.card.border * short), color: CE.card.borderColor },
            shadow: {
              dx: 0,
              dy: r3(CE.card.shadowDy * short),
              blur: r3(CE.card.shadowBlur * short),
              color: CE.shadowColor,
            },
          }
        : {}),
    };
    ops.push(pic);
    if (flash > 0.01 && !info.alpha) {
      const f: FillOp = {
        kind: "fill",
        ...base,
        dst,
        cornerRadius: { rx: radius, ry: radius },
        color: "#FFFFFF",
        opacity: r3(flash * Math.min(1, opacity)),
        behind: placed.front ? [] : behind,
        ...(r.rotation ? { rotation: r.rotation } : {}),
      };
      ops.push(f);
    }
  }
  return ops;
}
