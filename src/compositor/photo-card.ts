// Photo cards (docs/photo-cards.md): a still photo cut into layers by its person matte, with big lines between
// them, and a camera that dollies past the layers. At a frame, the card is, back to front,
//
//   the plate                          the photo with the person taken out (src/tools/photo-plate.ts), soft, graded
//   the vignette                       a still with alpha, fixed to the frame
//   the lines marked behind            text ops
//   the person                         an occluder op: the photo again through its still matte (a PNG)
//   the other lines                    text ops
//
// each moved by the camera at its own depth (depth=, DEPTH): a push-in over the hold (zoom=a..b, drift=), an
// entrance and an exit (in=, out=: a fast zoom, a whip, a focus pull or a cut), scaled per layer, so the plate
// lags, the lines behind lag the person and the lines in front run ahead of it: 2.5D parallax. When the camera
// moves fast, the card is drawn at several instants across the shutter and averaged (each instant in an opacity
// layer of 1/(k+1) over the ones before), so a zoom smears radially and a whip along its path; each layer at each
// instant is also blurred by its share of its own smear, so the copies join and the fast layers smear most.
// Still frames draw the card once.
import { easeInCubic, easeInOutCubic, easeOutCubic } from "./ease";
import {
  CARD,
  layoutCard,
  type Affine,
  type CardCoverage,
  type CardLayout,
  type HoldInstant,
} from "./photo-card-layout";
import type { PlacedLine, ShapedLine } from "./type-layout";
import type { DrawOp, Effect, OccluderOp, Op, OpLayer, Rect, Sources, TextOp } from "./types";
import type { LayerEntry } from "../types/composition";

export type CardMove = "zoom" | "whip" | "focus" | "cut" | "freeze" | "unfreeze";

/** Where the camera's picture was on screen (docs/photo-cards.md § Freeze cards): its crop of the recording's frame
 *  (source px, which are the frozen image's px) and the box it filled (frame px). */
export interface LiveView {
  crop: Rect;
  dst: Rect;
}

/** A photo-card entry's props: the action's (src/verb-registry.ts) and what compile and the draw list stamp. */
export interface PhotoCardProps {
  src: string;
  lines: string[];
  /** the lines behind the person (indexes) */
  backLines: number[];
  /** the camera's scale at the card's start and end (the push over the hold) */
  push?: [number, number];
  in?: CardMove;
  out?: CardMove;
  /** motion blur by speed (default on) */
  blur?: boolean;
  /** each layer's share of the camera's move: a DEPTH preset or [plate, back, person, front] (default "strong") */
  depth?: string | [number, number, number, number];
  /** the lines drawn LOOK.big times bigger (indexes) */
  big?: number[];
  /** the type's ramp to this colour at the baseline; "" for none (default the theme's, CardTheme.ramp; none with
   *  color=) */
  ramp?: string;
  /** the photo's grade and vignette (default on) */
  grade?: boolean;
  /** the camera's drift over the card, of W and H */
  drift?: [number, number];
  /** the zoom's centre, 0..1 of the frame (default: the face) */
  zoomOrigin?: [number, number];
  /** the crop: "full" (the whole photo) or [x, y, w] fractions of it (default: framed on the person, FRAMING) */
  frame?: "full" | [number, number, number];
  color?: string;
  shadow?: string;
  stroke?: string;
  nudge?: ([number, number] | undefined)[];
  durationMs?: number;
  /** compile (src/photo-cards.ts): the still's matte and boxes, and its coverage over card space */
  matte?: StillMatteRef;
  grid?: { w: number; h: number; cell: number; px: string };
  /** compile: the clean plate (public path; the photo's size) and the vignette still */
  plate?: { src: string; how: string };
  vignette?: { src: string; size: [number, number] };
  /** "bold": one interior letter of a long behind word may be all but hidden, TYSON-style (default: readable) */
  occlude?: "bold";
  /** depth staging (STAGE, stage=on): the lines behind set this much of the lines in front, further off sideways;
   *  none or 1 is off */
  stage?: number;
  /** the near layer: "auto" (the default: drawn when it crosses the lines enough, FG) or "off" */
  fg?: "auto" | "off";
  /** "depth": the lines come in after the photo, each at its own depth (REVEAL); default: with the photo */
  lineReveal?: "depth";
  /** compile: the near mask (image size), the person's matte less it, the mask's coverage over card space, and the
   *  plate with the near objects filled in too (drawn when the near layer is, so they are not there twice) */
  near?: {
    src: string;
    personOnly: string;
    grid: { w: number; h: number; cell: number; px: string };
    plate?: string;
  };
  /** @freeze (docs/photo-cards.md § Freeze cards): the frame's offset from the cue's start; compile stamps where the
   *  camera's picture was at the card's start and end (the entrance punches in from the first, the exit returns to
   *  the second) and the picture's own grade, look and teeth (the frozen frame is the raw recording) */
  freeze?: { atMs: number; live?: { in: LiveView; out: LiveView }; effects?: Effect[]; matte?: string };
  /** compile: an outpainted photo's made pixels (`just prep outpaint`), the mask found beside the image
   *  (<name>.mask.png, white where made, the image's size): softened (LOOK.madeSoft) */
  made?: string;
  /** compile: an outpainted photo's planned move, a pull-out from the real framing (outpaintMove) */
  pullOut?: boolean;
  /** move=: a planned camera move. "truck": sideways, the layers parting by depth (truckMove); "pull": an outpainted
   *  photo's pull-out (outpaintMove) */
  move?: "truck" | "pull";
  /** compile, move=truck: the plate drawn past the frame by these shares of it (left, top, right, bottom), from the
   *  photo beyond the crop, so it can take its own share of the truck */
  plateRoom?: [number, number, number, number];
  /** compile, depth=map: the plate's slices by its depth map, far to near (src/tools/depth-map.ts) */
  slices?: { src: string; near: number; size: [number, number] }[];
  /** before the draw list (./type-shape.ts): each line, shaped by the renderer */
  shaped?: ShapedLine[];
  /** compile (src/look.ts): the project's theme, where it differs from CARD_THEME (docs/themes.md § Look) */
  theme?: Partial<CardTheme>;
}

/** A photo card's colours, from the project's theme (docs/themes.md § Look): the built-in default theme's
 *  look.yaml holds these, and a test holds them equal. A cue's color=, ramp=, shadow= and grade=off win. */
export interface CardTheme {
  /** the lines' fill */
  color: string;
  /** the fill's ramp to this colour at the baseline, or "off" (flat) */
  ramp: string;
  /** the lines' soft shadow */
  shadow: string;
  /** the photo's grade: the renderer's look effect */
  grade: { exposure: number; contrast: number; saturation: number; temperature?: number; tint?: number };
  /** the vignette over the plate, its darkness at the corners (0-1) */
  vignette: number;
}
export const CARD_THEME: CardTheme = {
  // flat, a cool off-white as DOAC's (measured 239-242 on TYSON / FURY): a blind judge preferred it in 4 of 4 pairs
  // to the white-to-grey ramp (2026-12-13: 4.0 against 2.0), which read as "a dated metallic template"
  color: "#EFEFF0",
  ramp: "off",
  shadow: "rgba(0,0,0,0.45)",
  grade: { exposure: -0.45, contrast: 1.12, saturation: 0.88 },
  vignette: 0.72,
};
/** ramp=on: the ramp the cards had before flat became the default, white-ish at the cap line to this grey */
export const RAMP_ON = "#C8C8C8";

/** A card's theme: the defaults, then what compile stamped. */
export const cardTheme = (p: PhotoCardProps): CardTheme => ({
  ...CARD_THEME,
  ...p.theme,
  grade: { ...CARD_THEME.grade, ...p.theme?.grade },
});

export interface StillMatteRef {
  /** the matte PNG (public path) and its size, the image's */
  src: string;
  size: [number, number];
  person: [number, number, number, number] | null;
  faces: [number, number, number, number][];
}

/** The type: a heavy geometric sans, all capitals, white with a soft shadow. */
/** Tracking tight, as DOAC's: the letters nearly touch. */
export const CARD_FONT = { file: "Montserrat-Black.ttf", trackingEm: -0.04, wordSpaceEm: 0.2 };
const SHADOW = { sigmaEm: 0.06, dyEm: 0.03 };
const STROKE_EM = 0.035;

/**
 * The motion. DOAC's cards come in over 6 frames at 24 fps (0.25 s) and leave over 4 (0.17 s), smeared heavily;
 * between, the photo pushes in about 1.0 → 1.27 over 1.4 s and drifts up and to the left. A little longer here, so
 * the move reads at 30 fps. These are the person's (depth 1); the other layers take their share (DEPTH).
 */
export const MOVE = {
  inS: 0.3,
  outS: 0.25,
  /** in=zoom starts this much bigger and settles; out=zoom grows this much */
  zoomIn: 0.5,
  zoomOut: 0.6,
  /** in=whip comes up from this far below (of H); out=whip leaves this far to the left (of W) */
  whipIn: 1.0,
  whipOut: 1.15,
  /** in=focus and out=focus: the defocus, a Gaussian sigma of H, and the settle from this scale */
  focusSigma: 0.035,
  focusFrom: 1.08,
  /** the fade at a zoom or focus entrance and exit, s */
  fadeIn: 0.07,
  fadeOut: 0.1,
  /** the default push over the card, and its drift (of W and H) */
  zoom: [1, 1.2] as [number, number],
  drift: [-0.02, -0.015] as [number, number],
  /** the shutter, of a frame (270°: a heavy smear, as the references), the instants per px of smear, and their most */
  shutter: 0.75,
  pxPerSample: 7,
  maxSamples: 12,
  /**
   * One instant, blurred by its whole smear, while the fastest layer moves less than this many px per frame (a
   * smear of 6 px): a hold's push, 5–6 px a frame at the frame's corners. It matches the two instants it replaces
   * (SSIM 0.995+); faster than this, copies apart by more than their blur would show, so the shutter is sampled.
   */
  holdBelow: 8,
};

/**
 * The freeze (in=freeze, out=unfreeze; docs/photo-cards.md § Freeze cards). At the card's first frame the picture is
 * the live frame exactly: same framing, same grade. Then an exposure flash with the colour drained, the punch from
 * the live framing into the card's (the layers parting as they go), the regrade into the card's look, and the
 * lines zooming in. The exit runs it back: the lines zoom on past the lens and fade, the picture returns to where
 * the camera's picture is at the card's end, its own grade, and dissolves into the live shot over `dissolveS`.
 */
export const FREEZE = {
  /** the push over a freeze card: a webcam's head fills the frame already, and a smaller push leaves the chest
   *  and the top of the head in view for the lines */
  zoom: [1, 1.06] as [number, number],
  /** readable, stricter than a photo card's CARD.read: a freeze card's line behind sits on the top of a big head,
   *  which takes a letter's whole lower half, and a blind judge could not read AI R_NNING with its U 55% hidden */
  read: { ...CARD.read, letter: 0.4, lost: 0.4, lostLong: 0.4 },
  /** the lines kept this far inside the frame, of W and of H, at every instant they are fully shown (a photo card's
   *  CARD.margin is the same, over its hold): title-safe at the top, where the line behind the head goes */
  margin: 0.05,
  /** before every line goes in front, the block may shrink until its widest line is this of W */
  smallest: 0.32,
  /** and its cap height down to this, of the short side (a photo card's CARD.capMin is 0.08) */
  capMin: 0.05,
  /** and its drift sideways only: the top of the head, where a line behind it goes, stays in view */
  drift: [-0.015, 0] as [number, number],
  inS: 0.42,
  outS: 0.36,
  /** the flash: stops of exposure at its peak (the second frame), gone after flashS; saturation at the peak */
  flash: 1.1,
  flashS: 0.2,
  /** and a white wash over the frame at the flash's peak, this opaque */
  wash: 0.4,
  desat: 0.15,
  /** the lines come in from this much bigger, starting `linesAt` s in, over `linesS` */
  linesZoom: 0.45,
  linesAt: 0.12,
  linesS: 0.28,
  /** on the way out, the lines zoom on this much and are gone in this share of the exit */
  linesOut: 0.5,
  linesGone: 0.55,
  /** the last part of the exit: the frozen frame dissolves into the live picture under it, over one frame (the
   *  head has moved by then, and a longer dissolve shows two heads) */
  dissolveS: 0.04,
};

const r2 = (n: number) => Math.round(n * 100) / 100;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const clamp01 = (v: number) => clamp(v, 0, 1);

/**
 * Auto-framing, from DOAC's cards: a medium shot, the person filling the frame. TYSON's face is about 17% of the
 * frame's height with its middle in the upper third, and his body runs off the bottom edge. Without a face, the
 * person's box fills 85% of the height. The crop never leaves the image, and never goes below `minWidth` of its
 * width (a small face in a big photo is not blown up past that).
 */
export const FRAMING = { face: 0.17, faceY: 0.33, person: 0.85, minWidth: 0.35 };

/**
 * The part of the image the card shows at rest (image px): the frame's aspect, framed on the person (FRAMING), or
 * `frame`: "full" (the whole image, covering) or [x, y, w] fractions of the image (left, top, width).
 */
export function coverCrop(
  iw: number,
  ih: number,
  W: number,
  H: number,
  m?: Pick<StillMatteRef, "person" | "faces">,
  frame?: "full" | [number, number, number],
): Rect {
  const aspect = W / H;
  // the largest crop of the frame's aspect inside the image
  const maxW = Math.min(iw, ih * aspect);
  if (Array.isArray(frame)) {
    const cw = clamp(frame[2] * iw, 16, maxW);
    const ch = cw / aspect;
    return { x: clamp(frame[0] * iw, 0, iw - cw), y: clamp(frame[1] * ih, 0, ih - ch), w: cw, h: ch };
  }
  const face = m?.faces.length ? [...m.faces].sort((a, b) => b[2] * b[3] - a[2] * a[3])[0] : undefined;
  const p = m?.person ?? undefined;
  let ch = maxW / aspect;
  if (frame !== "full") {
    if (face) ch = face[3] / FRAMING.face;
    else if (p) ch = p[3] / FRAMING.person;
  }
  const cw = clamp(ch * aspect, Math.min(maxW, FRAMING.minWidth * iw), maxW);
  ch = cw / aspect;
  const cx = face ? face[0] + face[2] / 2 : p ? p[0] + p[2] / 2 : iw / 2;
  // the face in the upper third; without one, the person's box centred, its top a little below the frame's
  const y = face
    ? face[1] + face[3] / 2 - FRAMING.faceY * ch
    : p
      ? p[1] - ((1 - FRAMING.person) / 2) * ch
      : (ih - ch) / 2;
  return { x: clamp(cx - cw / 2, 0, iw - cw), y: clamp(y, 0, ih - ch), w: cw, h: ch };
}

/**
 * An outpainted photo's camera move (`just prep outpaint`; docs/photo-cards.md § Outpainting): its record beside it
 * says where the real photo sits in it (`placed`, image px). The card starts framed as it would be on the real photo
 * alone, on real pixels only, and pulls out over the hold by `OUTPAINT.grow` (as far as the image allows) to show
 * the made margin round it. The extended image is the hard limit: no instant shows past its edges. Returns the crop
 * (the wide end, as `frame=`'s fractions), the push (start tight, end at 1) and the zoom's centre, the one point
 * that keeps the start on the real framing.
 */
export const OUTPAINT = { grow: 1.25 };
/** The move an outpainted photo plans when the cue names none */
export const OUTPAINT_MOVE: "truck" | "pull" = "pull";
/** An outpainted photo's framing on its real pixels alone: the auto-framing of the photo it was made from. */
export function realCrop(
  W: number,
  H: number,
  placed: [number, number, number, number],
  m?: Pick<StillMatteRef, "person" | "faces">,
): Rect {
  const [px, py, pw, ph] = placed;
  const shift = (b: [number, number, number, number]): [number, number, number, number] => [
    b[0] - px,
    b[1] - py,
    b[2],
    b[3],
  ];
  const own = m && { person: m.person && shift(m.person), faces: m.faces.map(shift) };
  const r = coverCrop(pw, ph, W, H, own);
  return { x: r.x + px, y: r.y + py, w: r.w, h: r.h };
}
export function outpaintMove(
  iw: number,
  ih: number,
  W: number,
  H: number,
  placed: [number, number, number, number],
  m?: Pick<StillMatteRef, "person" | "faces">,
  grow = OUTPAINT.grow,
): { frame: [number, number, number]; push: [number, number]; origin: [number, number] } | undefined {
  const real = realCrop(W, H, placed, m);
  const aspect = W / H;
  const ww = Math.min(real.w * grow, iw, ih * aspect);
  const wh = ww / aspect;
  if (ww <= real.w * 1.01) return undefined;
  // the growth shared out by the room on each side, so it goes where the made margin is (above a head cropped at
  // the hair, the sky; not the real ground under it)
  const share = (lo: number, hi: number) => (lo + hi > 0 ? lo / (lo + hi) : 0.5);
  const fx = share(real.x, iw - real.x - real.w);
  const fy = share(real.y, ih - real.y - real.h);
  const wide = {
    x: clamp(real.x - (ww - real.w) * fx, 0, iw - ww),
    y: clamp(real.y - (wh - real.h) * fy, 0, ih - wh),
    w: ww,
    h: wh,
  };
  // the wide crop holds the real one, so the start (s0, about o) shows the real framing exactly
  wide.x = clamp(wide.x, real.x + real.w - ww, real.x);
  wide.y = clamp(wide.y, real.y + real.h - wh, real.y);
  const s0 = ww / real.w;
  const k = W / ww;
  const o: [number, number] = [((real.x - wide.x) * k) / (1 - 1 / s0) / W, ((real.y - wide.y) * k) / (1 - 1 / s0) / H];
  return { frame: [wide.x / iw, wide.y / ih, ww / iw], push: [s0, 1], origin: o };
}

/**
 * move=truck (docs/photo-cards.md § The sideways move): the camera tracks sideways over the hold with a little push,
 * so the layers part by depth, the plate least, the line behind next, the person, then the line in front most. It
 * starts on the card's own framing and travels `travel` of the frame's width at the person's depth at most, toward
 * the middle of the frame if there is room that way, never showing past the image's edges at the person's depth (the
 * hard limit). An outpainted photo's truck is an arc: from the real pixels' framing, a pull-out of `pull` with the
 * truck on it. The photo's layers draw `room` beyond the crop (plateRoom) so the plate can take its share too.
 * Returns the push, the drift and that room, or undefined when there is no room to move.
 */
export const TRUCK = { travel: 0.14, zoom: 1.05, least: 0.02, room: 0.3, pull: 1.12 };
export function truckMove(
  iw: number,
  ih: number,
  W: number,
  H: number,
  crop: Rect,
  o: [number, number],
  s1 = TRUCK.zoom,
  /** where the person is across the frame (card px), for the way to go; the origin by default */
  at = o[0],
): { push: [number, number]; drift: [number, number]; room: [number, number, number, number] } | undefined {
  const k = W / crop.w;
  const ix0 = -crop.x * k;
  const ix1 = (iw - crop.x) * k;
  // the most the person's layer may move at the end, the view still inside the image: to the right (content
  // moving left) and to the left
  const right = s1 * (ix1 - o[0]) - (W - o[0]);
  const left = s1 * (o[0] - ix0) - o[0];
  // toward the frame's middle: the person (the origin) comes in from the side they are on, if there is room that way
  const inward = at > W / 2 ? -1 : 1;
  const room = (d: number) => Math.min(0.95 * (d < 0 ? right : left), TRUCK.travel * W);
  const dir = room(inward) >= TRUCK.least * W ? inward : -inward;
  const travel = room(dir);
  if (travel < TRUCK.least * W) return undefined;
  const share = (px: number, size: number) => clamp(px / size, 0, TRUCK.room);
  return {
    push: [1, s1],
    drift: [(dir * travel) / W, 0],
    room: [
      share(crop.x, crop.w),
      share(crop.y, crop.h),
      share(iw - crop.x - crop.w, crop.w),
      share(ih - crop.y - crop.h, crop.h),
    ],
  };
}

/** Image px → card px through the crop. */
const toCard = (b: [number, number, number, number], crop: Rect, W: number): Rect => {
  const k = W / crop.w;
  return { x: (b[0] - crop.x) * k, y: (b[1] - crop.y) * k, w: b[2] * k, h: b[3] * k };
};

/**
 * The person's coverage over card space, `cell` px cells, from the matte's pixels (grey, the image's size) through
 * the crop: each cell the mean of 3×3 samples. Compile stamps it (src/photo-cards.ts), as base64.
 */
export function cardGrid(
  matte: { w: number; h: number; px: Uint8Array },
  crop: Rect,
  W: number,
  H: number,
  cell = 10,
): CardCoverage {
  const w = Math.ceil(W / cell);
  const h = Math.ceil(H / cell);
  const px = new Uint8Array(w * h);
  const k = crop.w / W;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let sum = 0;
      for (let j = 0; j < 3; j++)
        for (let i = 0; i < 3; i++) {
          const mx = Math.floor(crop.x + (x + (i + 0.5) / 3) * cell * k);
          const my = Math.floor(crop.y + (y + (j + 0.5) / 3) * cell * k);
          if (mx >= 0 && my >= 0 && mx < matte.w && my < matte.h) sum += matte.px[my * matte.w + mx];
        }
      px[y * w + x] = Math.round(sum / 9);
    }
  return { w, h, cell, px };
}

/** The zoom's centre in card space: origin=, else the face, else the person's top part, else the middle. */
export function cardOrigin(p: PhotoCardProps, crop: Rect, W: number, H: number): [number, number] {
  if (p.zoomOrigin) return [p.zoomOrigin[0] * W, p.zoomOrigin[1] * H];
  const m = p.matte;
  const face = m?.faces.length ? [...m.faces].sort((a, b) => b[2] * b[3] - a[2] * a[3])[0] : undefined;
  if (face) {
    const f = toCard(face, crop, W);
    // a freeze card's head fills the frame: pushed in about the top of the face, the head's top stays in view for
    // the line behind it and the push crops the chest instead
    const y = p.freeze ? f.y : f.y + f.h / 2;
    return [clamp(f.x + f.w / 2, 0.1 * W, 0.9 * W), clamp(y, 0.1 * H, 0.9 * H)];
  }
  if (m?.person) {
    const b = toCard(m.person, crop, W);
    return [clamp(b.x + b.w / 2, 0.1 * W, 0.9 * W), clamp(b.y + 0.3 * b.h, 0.1 * H, 0.9 * H)];
  }
  return [W / 2, H / 2];
}
/** The card's layers, back to front. Each has a depth: how strongly the camera's move carries it (see DEPTH). */
export const CARD_LAYERS = ["plate", "back", "person", "front", "near"] as const;
export type CardLayer = (typeof CARD_LAYERS)[number];

/**
 * depth= presets: each layer's share of the camera's move, [plate, back, person, front]. The person is the
 * reference (1); a layer at 0.5 grows and travels half as much as the person, one at 1.35 a third more. A dolly
 * past cut-outs: the plate barely moves, the lines behind lag the person, the lines in front run ahead of it, so
 * the person slides across the lines behind and the lines in front sweep over the person. DOAC's TYSON / FURY,
 * measured over the hold: the photo grows 1.27, FURY (in front) 1.25, TYSON (behind) 1.19, and its exit zoom
 * takes FURY to 1.40 and TYSON to 1.30. "strong" spreads that wider, as Adam asked: the lines' scale differs from
 * the person's by about a third of the push, not a quarter.
 */
export const DEPTH: Record<string, [number, number, number, number]> = {
  flat: [1, 1, 1, 1],
  soft: [0.75, 0.9, 1, 1.15],
  strong: [0.5, 0.75, 1, 1.35],
  extreme: [0.3, 0.6, 1, 1.6],
};
export const DEFAULT_DEPTH = "strong";

/**
 * When no placement of the lines behind keeps them readable at every instant of the hold (CARD.read: no word more
 * than a third hidden, its ends seen, every letter but one interior one recognisable), the card tries, in order: the
 * same lines without the near layer (not drawn then); the other line behind; the same lines smaller, down to the widest line at
 * `smallest` of the width (the first try stops at `width`); the other line smaller; and last, every line in front.
 * Each try searches every height in the frame. Which one was used goes to stderr.
 */
export const FALLBACKS = { width: 0.5, smallest: 0.45 };

/**
 * Depth staging (stage=on, docs/photo-cards.md § Depth staging): a card with lines both behind and in front sets
 * the lines behind smaller, as if they stood further back, and the layout staggers them further from the lines in
 * front and prefers the person rising into them from below (CARD.stageStagger, CARD.stageClip). Measured on DOAC
 * (GfzOnhAAk48): TYSON's cap is 0.75-0.78 of FURY's, ANTHONY's 0.72 of JOSHUA's; the widths are about equal (the
 * names behind have more letters). The farther line already moves less with the camera (DEPTH: behind < person
 * < front), so the size and the parallax agree.
 */
export const STAGE = { ratio: 0.75 };

/**
 * The near layer (fg=auto): objects nearer than the type, as DOAC's crowd heads and cameras in front of FURY, cut
 * from the photo's depth map (src/tools/depth-map.ts ensureNearMatte) and drawn last, over the front lines, with the
 * most parallax (`depth`). Drawn only when it covers at least `cross` of the frame's area inside the lines' boxes:
 * a near layer that crosses no line adds a doubling at the edge and nothing else.
 */
export const FG = { depth: 1.5, cross: 0.005, soft: 0.003 };

/**
 * The look of the layers: the photo graded darker and a vignette over the plate (so the white lines carry), the
 * plate a little out of focus (the person is what is sharp); the colours are the theme's (CardTheme).
 */
export const LOOK = {
  /** the plate's defocus, a Gaussian sigma of H */
  plateSoft: 0.0022,
  /** an outpainted photo's made pixels (PhotoCardProps.made): softer still, a lens's falloff toward the frame's
   *  edge, so nobody looks at them closely */
  madeSoft: 0.008,
  /** big= lines: this much bigger than the others */
  big: 1.4,
  /** whips: a layer's distance grows by this share of its depth's distance from 1 (the parallax on a whip) */
  whipSpread: 0.5,
  /** the zoom exit: a layer's zoom takes this share of its depth's distance from 1, so the lines leave together.
   *  At full depth (extreme's 0.6 against 1.6) the line in front smeared out while the line behind stayed sharp,
   *  which a blind judge read as a mistake; DOAC's exit takes FURY to 1.40 and TYSON to 1.30, a spread of 1.33,
   *  and 0.35 gives extreme's lines 1.4 */
  exitSpread: 0.35,
  /** and over the zoom exit the lines blur together, each by the same defocus (to this, a Gaussian sigma of H, at
   *  the end) and fade, so they leave as one block ahead of the photo: a zoom about the face moves a line far from
   *  it fast and one near it hardly at all, and by speed alone the one smeared while the other stayed sharp */
  exitLineBlur: 0.02,
};

/**
 * depth=map: the plate is a stack of slices by its depth map, the far end at DEPTH_MAP.far × the plate's depth and
 * the near end `near` of the way from the plate's depth to the person's. With strong's depths, the far trees move
 * 0.4 and the near ground 0.675 of the person's move: a spread kept small, as slices that part too far double
 * what crosses their edges (a sapling's stem). Each slice is a soft mask over the whole plate, which is under
 * it at the far depth, so what a slice uncovers is plate: no holes.
 */
export const DEPTH_MAP = { far: 0.8, near: 0.35 };

/** The depth of a plate slice at nearness `near` (0..1), and of the plate under the slices. */
export function sliceDepth(p: PhotoCardProps, near: number): number {
  const [kp, , kh] = depthOf(p);
  const far = kp * DEPTH_MAP.far;
  const close = kp + (kh - kp) * DEPTH_MAP.near;
  return far + (close - far) * clamp01(near);
}

/**
 * reveal=depth: the lines come in one after another once the photo has settled, each in a way that shows its
 * depth. A line behind rises from below its place (`rise` of its cap height), so it comes up from behind the
 * person, who hides it on the way; a line in front slides in from the right (`slide` of the frame's width) over
 * the person, or from the left when the right has no room, never from outside title-safe (`slideOf`). Each eases out over its `*S`, fading in over `fadeS`, `stagger` s after the one before (behind lines
 * first, top to bottom), the first `start` s into the card, and is smeared along its path by its own speed. The
 * camera's push and drift carry them as they come in, so the parallax is already running when they land.
 */
export const REVEAL = { start: 0.35, stagger: 0.32, rise: 0.75, riseS: 0.85, slide: 0.16, slideS: 0.75, fadeS: 0.12 };

/** A line's reveal at `t` s into the card: its offset in card px, opacity, and speed (px a second). */
export function revealAt(
  p: PhotoCardProps,
  order: number,
  behind: boolean,
  capH: number,
  t: number,
  /** a line in front: where it slides in from, card px from its place (+ right, − left; slideOf) */
  slide: number,
): { dx: number; dy: number; opacity: number; vx: number; vy: number } {
  const none = { dx: 0, dy: 0, opacity: 1, vx: 0, vy: 0 };
  if (p.lineReveal !== "depth") return none;
  const t0 = REVEAL.start + order * REVEAL.stagger;
  const span = behind ? REVEAL.riseS : REVEAL.slideS;
  const u = clamp01((t - t0) / span);
  if (u >= 1) return none;
  const e = 1 - easeOutCubic(u);
  // the ease's slope at u: d(1 − (1 − u)³)/du = 3(1 − u)², per second over the span
  const v = u > 0 ? (3 * (1 - u) ** 2) / span : 0;
  const opacity = clamp01((t - t0) / REVEAL.fadeS);
  if (behind) {
    const d = REVEAL.rise * capH;
    return { dx: 0, dy: d * e, opacity, vx: 0, vy: d * v };
  }
  return { dx: slide * e, dy: 0, opacity, vx: slide * v, vy: 0 };
}

/**
 * Where a line in front slides in from (card px from its place, + from the right): REVEAL.slide of the width from
 * the right, so it sweeps over the person; when the line sits too far right for that, from the side with more room,
 * only as far as keeps its ink inside `safe` (what the camera shows, less title-safe) all the way in.
 */
export function slideOf(line: PlacedLine, safe: Rect, W: number): number {
  const want = REVEAL.slide * W;
  const right = safe.x + safe.w - line.inkR;
  const left = line.inkL - safe.x;
  if (right >= want) return want;
  return right >= left ? Math.max(0, right) : -Math.min(want, Math.max(0, left));
}

/** The camera at one instant, before depth: the push (with the entrance's and exit's zoom), drift, whip, defocus. */
export interface Camera {
  /** the zoom's centre, card px */
  o: [number, number];
  /** the push over the hold, and the entrance's or exit's zoom on top of it */
  hold: number;
  fx: number;
  /** the drift so far (px, before depth) and the whip (px, before depth) */
  drift: [number, number];
  whip: [number, number];
  /** defocus, a Gaussian sigma in frame px */
  sigma: number;
  opacity: number;
  /** a freeze card: how far the layers are pulled back to the live picture's framing (1: all the way) and that
   *  framing; the card's look mixed in (0: the live picture's own); the flash, stops; the lines' extra zoom and opacity */
  live?: { w: number; cam: LayerCam };
  look?: number;
  flash?: number;
  lineFx?: number;
  lineOpacity?: number;
  /** the share of each layer's depth the entrance's or exit's zoom takes (LOOK.exitSpread; default all of it) */
  fxSpread?: number;
  /** the zoom exit: a defocus every line takes alike, frame px (LOOK.exitLineBlur) */
  lineSigma?: number;
}

/** One layer's transform: card space → frame, p' = o + (p − o)·s + d. */
export interface LayerCam {
  o: [number, number];
  s: number;
  d: [number, number];
}

export function depthOf(p: PhotoCardProps): [number, number, number, number] {
  if (Array.isArray(p.depth)) return p.depth;
  return DEPTH[p.depth === undefined || p.depth === "map" ? DEFAULT_DEPTH : p.depth] ?? DEPTH[DEFAULT_DEPTH];
}

/** The camera at `t` s into a card `dur` s long. */
export function cameraAt(
  p: PhotoCardProps,
  t: number,
  dur: number,
  o: [number, number],
  W: number,
  H: number,
  /** a freeze card's live framing at its start and end, card space → frame (liveCam) */
  live?: { in: LayerCam; out: LayerCam },
): Camera {
  const [z0, z1] = p.push ?? (p.freeze ? FREEZE.zoom : MOVE.zoom);
  const u = dur > 0 ? clamp01(t / dur) : 0;
  const hold = z0 + (z1 - z0) * u;
  const drift = p.drift ?? (p.freeze ? FREEZE.drift : MOVE.drift);
  // the slowest layer drawn has to clear the frame on a whip, so the base distance is that much further
  const k = depthOf(p);
  const slowest = 1 + (Math.min(...(p.matte ? k : [k[1], k[2], k[3]])) - 1) * LOOK.whipSpread;
  let fx = 1;
  let sigma = 0;
  let opacity = 1;
  let wx = 0;
  let wy = 0;
  const kin = clamp01(t / MOVE.inS);
  const kout = clamp01((t - (dur - MOVE.outS)) / MOVE.outS);
  if (kin < 1) {
    const e = 1 - easeOutCubic(kin);
    switch (p.in ?? "zoom") {
      case "zoom":
        fx *= 1 + MOVE.zoomIn * e;
        opacity *= clamp01(t / MOVE.fadeIn);
        break;
      case "whip":
        wy += (MOVE.whipIn * H * e) / slowest;
        break;
      case "focus":
        sigma = Math.max(sigma, MOVE.focusSigma * H * e);
        fx *= 1 + (MOVE.focusFrom - 1) * e;
        opacity *= clamp01(t / (2 * MOVE.fadeIn));
        break;
      case "cut":
      case "freeze":
        break;
    }
  }
  if (kout > 0) {
    const e = easeInCubic(kout);
    switch (p.out ?? "zoom") {
      case "zoom":
        fx *= 1 + MOVE.zoomOut * e;
        opacity *= clamp01((dur - t) / MOVE.fadeOut);
        break;
      case "whip":
        wx -= (MOVE.whipOut * W * e) / slowest;
        break;
      case "focus":
        sigma = Math.max(sigma, MOVE.focusSigma * H * e);
        opacity *= clamp01((dur - t) / (2 * MOVE.fadeOut));
        break;
      case "cut":
      case "unfreeze":
        break;
    }
  }
  const cam: Camera = {
    o,
    hold,
    fx,
    drift: [drift[0] * u * W, drift[1] * u * H],
    whip: [wx, wy],
    sigma,
    opacity,
    ...(kout > 0 && (p.out ?? "zoom") === "zoom"
      ? { fxSpread: LOOK.exitSpread, lineSigma: LOOK.exitLineBlur * H * kout ** 1.5, lineOpacity: 1 - kout ** 2 }
      : {}),
  };
  return live ? { ...cam, ...freezeAt(p, t, dur, live) } : cam;
}

/** The freeze's share of the camera at `t` s into a card `dur` s long (FREEZE). */
function freezeAt(p: PhotoCardProps, t: number, dur: number, live: { in: LayerCam; out: LayerCam }): Partial<Camera> {
  const out: Partial<Camera> = {};
  if (p.in === "freeze" && t < FREEZE.inS) {
    const k = clamp01(t / FREEZE.inS);
    out.live = { w: 1 - easeInOutCubic(k), cam: live.in };
    out.look = easeOutCubic(clamp01((t - 0.04) / (FREEZE.inS - 0.04)));
    // up over the first frame, then down
    const f = 1 / 30;
    out.flash = FREEZE.flash * (t < f ? t / f : Math.max(0, 1 - (t - f) / FREEZE.flashS)) ** 2;
  }
  if (p.in === "freeze") {
    const k = clamp01((t - FREEZE.linesAt) / FREEZE.linesS);
    out.lineFx = 1 + FREEZE.linesZoom * (1 - easeOutCubic(k));
    out.lineOpacity = clamp01((t - FREEZE.linesAt) / 0.1);
  }
  const t0 = dur - FREEZE.outS;
  if (p.out === "unfreeze" && t > t0) {
    const k = clamp01((t - t0) / (FREEZE.outS - FREEZE.dissolveS));
    out.live = { w: easeInOutCubic(k), cam: live.out };
    out.look = 1 - easeInOutCubic(k);
    const g = clamp01((t - t0) / (FREEZE.outS * FREEZE.linesGone));
    out.lineFx = (out.lineFx ?? 1) * (1 + FREEZE.linesOut * easeInCubic(g));
    out.lineOpacity = Math.min(out.lineOpacity ?? 1, 1 - easeInCubic(g));
    out.opacity = clamp01((dur - t) / FREEZE.dissolveS);
  }
  return out;
}

/**
 * The live picture's framing as a layer transform: card px → image px (through the card's crop) → frame px (through
 * the camera picture's crop and box). One plane: every layer of the frozen frame sits there at the freeze.
 */
export function liveCam(view: LiveView, crop: Rect, W: number): LayerCam {
  const kx = view.dst.w / view.crop.w;
  const ky = view.dst.h / view.crop.h;
  const s = (crop.w / W) * kx;
  return {
    o: [0, 0],
    s,
    d: [view.dst.x + (crop.x - view.crop.x) * kx, view.dst.y + (crop.y - view.crop.y) * ky],
  };
}

/** A freeze card's live framing at its start and end as layer transforms (the whole image, covering, if compile found
 *  none); undefined for a photo card. */
export function liveViews(
  p: PhotoCardProps,
  crop: Rect,
  info: { width: number; height: number },
  W: number,
  H: number,
): { in: LayerCam; out: LayerCam } | undefined {
  if (!p.freeze) return undefined;
  const whole: LiveView = { crop: { x: 0, y: 0, w: info.width, h: info.height }, dst: { x: 0, y: 0, w: W, h: H } };
  return {
    in: liveCam(p.freeze.live?.in ?? whole, crop, W),
    out: liveCam(p.freeze.live?.out ?? p.freeze.live?.in ?? whole, crop, W),
  };
}

/** `a` pulled `w` of the way to `b` (0: a, 1: b): the scale in log space, the offset straight. */
export function towards(a: LayerCam, b: LayerCam, w: number): LayerCam {
  if (w <= 0) return a;
  if (w >= 1) return b;
  // as p' = s·p + t
  const ta = [a.o[0] * (1 - a.s) + a.d[0], a.o[1] * (1 - a.s) + a.d[1]];
  const tb = [b.o[0] * (1 - b.s) + b.d[0], b.o[1] * (1 - b.s) + b.d[1]];
  return {
    o: [0, 0],
    s: Math.exp(Math.log(a.s) + (Math.log(b.s) - Math.log(a.s)) * w),
    d: [ta[0] + (tb[0] - ta[0]) * w, ta[1] + (tb[1] - ta[1]) * w],
  };
}

/**
 * A layer's transform at depth `k`: the push and the zoom scaled by k about the same centre, the drift and the
 * whip carried k times (the whip less spread, see LOOK.whipSpread). `cover`: the plate, whose drift is kept to what
 * leaves the frame covered at its hold scale. `kFast`: the depth the entrance's and exit's zoom and whip use, when
 * it is not k (a depth map's slices take the hold's parallax only: their copies would part on a fast zoom).
 */
export function layerCam(
  c: Camera,
  k: number,
  W: number,
  H: number,
  cover = false,
  kFast = k,
  /** `cover`: the plate drawn past the frame by this much each side (left, top, right, bottom, card px), which
   *  its drift may use too (PhotoCardProps.plateRoom) */
  room: [number, number, number, number] = [0, 0, 0, 0],
): LayerCam {
  const sHold = 1 + (c.hold - 1) * k;
  const s = sHold * (1 + (c.fx - 1) * (1 + (kFast - 1) * (c.fxSpread ?? 1)));
  const keep = (d: number, at: number, size: number, lo: number, hi: number) =>
    cover ? clamp(d, -(size - at) * (sHold - 1) - hi, at * (sHold - 1) + lo) : d;
  const w = 1 + (kFast - 1) * LOOK.whipSpread;
  return {
    o: c.o,
    s,
    d: [
      keep(c.drift[0] * k, c.o[0], W, room[0], room[2]) + c.whip[0] * w,
      keep(c.drift[1] * k, c.o[1], H, room[1], room[3]) + c.whip[1] * w,
    ],
  };
}

/** The plate's room past the frame, card px (PhotoCardProps.plateRoom). */
const roomOf = (p: PhotoCardProps, W: number, H: number): [number, number, number, number] => {
  const r = p.plateRoom ?? [0, 0, 0, 0];
  return [r[0] * W, r[1] * H, r[2] * W, r[3] * H];
};

/** Every layer's transform at one instant. Without a matte the photo is one plane with the person. */
function layerCams(p: PhotoCardProps, c: Camera, W: number, H: number): Record<CardLayer, LayerCam> {
  const [kp, kb, kh, kf] = depthOf(p);
  const plate = !p.matte ? kh : p.slices?.length ? sliceDepth(p, 0) : kp;
  // a freeze's lines zoom in and out on their own (FREEZE), each by its depth
  const lc = c.lineFx && c.lineFx !== 1 ? { ...c, fx: c.fx * c.lineFx } : c;
  const pull = (cam: LayerCam) => (c.live ? towards(cam, c.live.cam, c.live.w) : cam);
  return {
    plate: pull(layerCam(c, plate, W, H, true, plate, roomOf(p, W, H))),
    back: pull(layerCam(lc, kb, W, H)),
    person: pull(layerCam(c, kh, W, H)),
    front: pull(layerCam(lc, kf, W, H)),
    // the near layer, as far beyond the front lines as strong puts it (1.5), scaled with the others; flat stays flat
    near: pull(layerCam(c, 1 + ((FG.depth - 1) * (kf - 1)) / (DEPTH.strong[3] - 1), W, H)),
  };
}

const mapX = (c: LayerCam, x: number) => c.o[0] + (x - c.o[0]) * c.s + c.d[0];
const mapY = (c: LayerCam, y: number) => c.o[1] + (y - c.o[1]) * c.s + c.d[1];
const mapRect = (c: LayerCam, r: Rect): Rect => {
  const x = mapX(c, r.x);
  const y = mapY(c, r.y);
  return { x, y, w: mapX(c, r.x + r.w) - x, h: mapY(c, r.y + r.h) - y };
};

/** How far a layer's corners and centre move between two instants, px. */
function travel(a: LayerCam, b: LayerCam, W: number, H: number): number {
  let most = 0;
  for (const [x, y] of [
    [0, 0],
    [W, 0],
    [0, H],
    [W, H],
    [W / 2, H / 2],
  ])
    most = Math.max(most, Math.hypot(mapX(a, x) - mapX(b, x), mapY(a, y) - mapY(b, y)));
  return most;
}

export interface CardContext {
  width: number;
  height: number;
  fps: number;
  sources: Sources;
}

interface Laid {
  crop: Rect;
  origin: [number, number];
  layout: CardLayout;
  /** reveal=depth: where each line in front slides in from (slideOf; 0 for a line behind) */
  slide: number[];
  /** the near layer is drawn (it crosses the lines enough) */
  fg: boolean;
}
const laid = new WeakMap<LayerEntry, Laid>();

/** The instants of the hold the layout checks: from the entrance's end to the exit's start, `HOLD_SAMPLES` of them,
 *  both ends included (the push and the drift are linear, so a letter's cover changes smoothly between). */
const HOLD_SAMPLES = 5;
export function holdInstants(dur: number): number[] {
  const from = MOVE.inS;
  const to = Math.max(from, dur - MOVE.outS);
  return Array.from({ length: HOLD_SAMPLES }, (_, k) => from + ((to - from) * k) / (HOLD_SAMPLES - 1));
}

/** Layer `a`'s card space → layer `b`'s card space, at one instant: a point of `a` drawn where `b`'s point is. */
export function relative(a: LayerCam, b: LayerCam): Affine {
  const ta = [a.o[0] * (1 - a.s) + a.d[0], a.o[1] * (1 - a.s) + a.d[1]];
  const tb = [b.o[0] * (1 - b.s) + b.d[0], b.o[1] * (1 - b.s) + b.d[1]];
  return { s: a.s / b.s, x: (ta[0] - tb[0]) / b.s, y: (ta[1] - tb[1]) / b.s };
}

/**
 * What a freeze card's camera shows of each line layer at every instant from the lines' landing (their zoom in
 * done) to the exit's start, the live pull and the push's far end included (FREEZE), every 1/30 s. The layout keeps
 * its lines inside all of them, so no instant of the hold crops a word; the lines' fast zoom in and out, as a photo
 * card's entrance and exit, may cross the margin.
 */
export function freezeViews(
  p: PhotoCardProps,
  crop: Rect,
  origin: [number, number],
  dur: number,
  info: { width: number; height: number },
  W: number,
  H: number,
): Rect[] {
  const live = liveViews(p, crop, info, W, H);
  const from = p.in === "freeze" ? Math.max(FREEZE.inS, FREEZE.linesAt + FREEZE.linesS) : MOVE.inS;
  const to = Math.max(from, dur - (p.out === "unfreeze" ? FREEZE.outS : MOVE.outS));
  const out: Rect[] = [];
  for (let t = from; t <= to + 1e-9; t += 1 / 30) {
    const c = cameraAt(p, t, dur, origin, W, H, live);
    if ((c.lineOpacity ?? 1) < 0.99) continue;
    const cams = layerCams(p, c, W, H);
    for (const cam of [cams.back, cams.front]) {
      const x0 = (0 - cam.d[0] - cam.o[0]) / cam.s + cam.o[0];
      const y0 = (0 - cam.d[1] - cam.o[1]) / cam.s + cam.o[1];
      out.push({ x: x0, y: y0, w: W / cam.s, h: H / cam.s });
    }
  }
  return out;
}

/** The card's crop, zoom centre and line layout, once per entry. Undefined until its lines are shaped. */
export function cardLayout(entry: LayerEntry, c: CardContext): Laid | undefined {
  const known = laid.get(entry);
  if (known) return known;
  const p = entry.props as unknown as PhotoCardProps;
  if (p.shaped?.length !== p.lines.length) return undefined;
  const info = c.sources[p.src];
  if (!info) return undefined;
  const W = c.width;
  const H = c.height;
  const crop = coverCrop(info.width, info.height, W, H, p.matte, p.frame);
  const origin = cardOrigin(p, crop, W, H);
  const dur = (entry.endMs - entry.startMs) / 1000;
  // what the camera shows of a line layer all through the hold (the entrance and exit are too quick to read in)
  const view = (t: number, k: number): Rect => {
    const cam = layerCam(cameraAt({ ...p, in: "cut", out: "cut" }, t, dur, origin, W, H), k, W, H);
    const x0 = (0 - cam.d[0] - cam.o[0]) / cam.s + cam.o[0];
    const y0 = (0 - cam.d[1] - cam.o[1]) / cam.s + cam.o[1];
    return { x: x0, y: y0, w: W / cam.s, h: H / cam.s };
  };
  const [, kb, , kf] = depthOf(p);
  const holdTimes = holdInstants(dur);
  // an outpainted photo's pull-out (outpaintMove): the lines are placed in what the wide end shows and come into
  // view as the camera pulls back from the real framing
  const viewTimes = p.pullOut ? holdTimes.slice(-1) : holdTimes;
  const views = p.freeze
    ? freezeViews(p, crop, origin, dur, info, W, H)
    : [kb, kf].flatMap((k) => viewTimes.map((t) => view(t, k)));
  // where each line layer sits against the person (and a front line against the near layer) through the hold, so
  // the layout keeps every letter readable all the way, not only at rest
  const hold: HoldInstant[] = holdTimes.map((t) => {
    const cams = layerCams(
      { ...p, in: "cut", out: "cut" },
      cameraAt({ ...p, in: "cut", out: "cut" }, t, dur, origin, W, H),
      W,
      H,
    );
    return {
      back: relative(cams.back, cams.person),
      front: relative(cams.front, cams.person),
      near: relative(cams.front, cams.near),
      nearBack: relative(cams.back, cams.near),
    };
  });
  const vx0 = Math.max(0, ...views.map((v) => v.x));
  const vy0 = Math.max(0, ...views.map((v) => v.y));
  const visible = {
    x: vx0,
    y: vy0,
    w: Math.min(W, ...views.map((v) => v.x + v.w)) - vx0,
    h: Math.min(H, ...views.map((v) => v.y + v.h)) - vy0,
  };
  const g = p.grid;
  const cov: CardCoverage | undefined = g
    ? { w: g.w, h: g.h, cell: g.cell, px: new Uint8Array(Buffer.from(g.px, "base64")) }
    : undefined;
  const m = p.matte;
  const face = m?.faces.length ? [...m.faces].sort((x, y) => y[2] * y[3] - x[2] * x[3])[0] : undefined;
  const opts = {
    W,
    H,
    visible,
    face: face && toCard(face, crop, W),
    person: m?.person ? toCard(m.person, crop, W) : undefined,
    nudge: p.nudge,
    bold: p.occlude === "bold",
    read: p.freeze ? FREEZE.read : undefined,
    margin: p.freeze ? FREEZE.margin : undefined,
    // the shrinking passes may go below a photo card's smallest cap, so the line behind keeps its place
    capMin: p.freeze ? FREEZE.capMin : undefined,
    hold,
    near:
      p.near && p.fg !== "off"
        ? {
            w: p.near.grid.w,
            h: p.near.grid.h,
            cell: p.near.grid.cell,
            px: new Uint8Array(Buffer.from(p.near.grid.px, "base64")),
          }
        : undefined,
  };
  // the asked-for lines behind; when no placement keeps them readable, the fallbacks in order (FALLBACKS)
  const asked = p.lines.map((_, i) => !!cov && p.backLines.includes(i));
  const other = asked.some(Boolean) && p.lines.length > 1 ? asked.map((b) => !b) : undefined;
  const passes: { name: string; behind: boolean[]; minWidth?: number; noNear?: boolean; stage?: number }[] = [
    { name: "as asked", behind: asked, minWidth: FALLBACKS.width },
    // the near layer (its leaves cross a letter at some instant of the hold): the line behind keeps its place and
    // the near layer is not drawn, a smaller loss of depth than every line in front
    ...(opts.near ? [{ name: "without the near layer", behind: asked, minWidth: FALLBACKS.width, noNear: true }] : []),
    ...(other ? [{ name: "the other line behind", behind: other, minWidth: FALLBACKS.width }] : []),
    { name: "smaller", behind: asked, minWidth: FALLBACKS.smallest },
    ...(other ? [{ name: "the other line behind, smaller", behind: other, minWidth: FALLBACKS.smallest }] : []),
    // a freeze card's line behind is squeezed between the frame's top and a big head: smaller still, before
    // giving up its depth
    ...(p.freeze ? [{ name: "smaller still", behind: asked, minWidth: FREEZE.smallest }] : []),
    { name: "every line in front", behind: asked.map(() => false) },
  ];
  const scale = p.lines.map((_, i) => (p.big?.includes(i) ? LOOK.big : 1));
  const stage = p.stage ?? 1;
  // staged (STAGE), and when no staged placement keeps a line behind, the same passes unstaged before every line goes
  // in front: a smaller line behind can lose a letter that the full-size one keeps
  if (stage < 1)
    passes.splice(
      passes.length - 1,
      0,
      ...passes.slice(0, -1).map((x) => ({ ...x, name: `${x.name}, not staged`, stage: 1 })),
    );
  const run = (o: typeof opts, behind: boolean[], minWidth?: number, st = stage) =>
    layoutCard(p.shaped!, behind, cov, { ...o, minWidth, scale, stage: st });
  let layout = run(opts, passes[0].behind, passes[0].minWidth);
  let used = passes[0].name;
  let noNear = false;
  for (const pass of passes.slice(1)) {
    if (!layout.fallback || !asked.some(Boolean)) break;
    const o = pass.noNear ? { ...opts, near: undefined } : opts;
    layout = run(o, pass.behind, pass.minWidth, pass.stage);
    used = pass.name;
    noNear = !!pass.noNear;
  }
  if (used !== passes[0].name)
    console.error(
      `photo-card ${(entry.startMs / 1000).toFixed(2)}s "${p.lines.join(" / ")}": no readable placement as asked, ` +
        `so ${used}${layout.fallback ? " (and even that failed: stacked in the middle)" : ""}`,
    );
  // the near layer, when it crosses the lines enough to matter
  let fg = false;
  if (p.near && p.fg !== "off" && !noNear) {
    const g = p.near.grid;
    const px = Buffer.from(g.px, "base64");
    let crossed = 0;
    for (const line of layout.lines) {
      const r = { x: line.inkL, y: line.baseline - line.capH, w: line.inkR - line.inkL, h: line.capH };
      for (let cy = Math.max(0, Math.floor(r.y / g.cell)); cy < Math.min(g.h, Math.ceil((r.y + r.h) / g.cell)); cy++)
        for (let cx = Math.max(0, Math.floor(r.x / g.cell)); cx < Math.min(g.w, Math.ceil((r.x + r.w) / g.cell)); cx++)
          crossed += (px[cy * g.w + cx] / 255) * g.cell * g.cell;
    }
    fg = crossed / (W * H) >= FG.cross;
    if (process.env.STUDIO_TYPE_DEBUG)
      console.error(
        `photo-card near layer: ${((100 * crossed) / (W * H)).toFixed(1)}% of the frame over the lines, ${fg ? "on" : "off"}`,
      );
  }
  const mg = p.freeze ? FREEZE.margin : CARD.margin;
  const safe = { x: visible.x + mg * W, y: visible.y + mg * H, w: visible.w - 2 * mg * W, h: visible.h - 2 * mg * H };
  const slide = layout.lines.map((l) => (l.behind ? 0 : slideOf(l, safe, W)));
  const out = { crop, origin, layout, fg, slide };
  laid.set(entry, out);
  if (process.env.STUDIO_TYPE_DEBUG)
    console.error(
      `photo-card ${(entry.startMs / 1000).toFixed(2)}s: cap ${layout.capH.toFixed(0)}${layout.fallback ? " (fallback)" : ""}` +
        layout.report
          .map(
            (r) =>
              `\n  ${r.text}: ${r.behind ? "behind" : "front"} ${Math.round(r.hidden * 100)}% letters ${r.letters.join(" ") || "none"}` +
              (r.behind ? `, a letter at most ${Math.round(r.worst * 100)}% hidden over the hold` : ""),
          )
          .join(""),
    );
  return out;
}

/**
 * The shutter at `t` s into the card: how many instants it is drawn at, when, and how far each layer travels across
 * the shutter. One instant while the fastest layer moves less than MOVE.holdBelow px over a frame; faster, one per
 * MOVE.pxPerSample px of its smear, 2 to MOVE.maxSamples.
 */
function shutterAt(p: PhotoCardProps, L: Laid, t: number, dur: number, c: CardContext) {
  const W = c.width;
  const H = c.height;
  const live = liveViews(p, L.crop, c.sources[p.src], W, H);
  const cam = (at: number) => cameraAt(p, at, dur, L.origin, W, H, live);
  const moving = (span: number): Record<CardLayer, number> => {
    const a = layerCams(p, cam(t - span / 2), W, H);
    const b = layerCams(p, cam(t + span / 2), W, H);
    return Object.fromEntries(
      CARD_LAYERS.map((l) => [l, p.blur === false || (l === "near" && !L.fg) ? 0 : travel(a[l], b[l], W, H)]),
    ) as Record<CardLayer, number>;
  };
  const half = (MOVE.shutter / c.fps) * 0.5;
  const perFrame = Math.max(...Object.values(moving(1 / c.fps)));
  const smear = moving(2 * half);
  const most = Math.max(...Object.values(smear));
  const n = perFrame < MOVE.holdBelow ? 1 : clamp(Math.ceil(most / MOVE.pxPerSample) + 1, 2, MOVE.maxSamples);
  const instants = n === 1 ? [t] : Array.from({ length: n }, (_, k) => t - half + (2 * half * k) / (n - 1));
  return { n, instants, smear, cam };
}

/**
 * The card hides everything under it at `tMs`: it is up, past its entrance and before its exit, fully opaque, and
 * at every instant drawn its plate covers the frame by more than the plate's blur reaches in. evaluate() then
 * leaves out what is under it, so the recording it covers is neither decoded nor drawn.
 */
export function cardCovers(entry: LayerEntry, tMs: number, c: CardContext): boolean {
  const p = entry.props as unknown as PhotoCardProps;
  const L = cardLayout(entry, c);
  if (!L || !c.sources[p.src]) return false;
  const W = c.width;
  const H = c.height;
  const dur = (entry.endMs - entry.startMs) / 1000;
  const t = (tMs - entry.startMs) / 1000;
  if (t < MOVE.inS || t > dur - MOVE.outS) return false;
  const { n, instants, smear, cam } = shutterAt(p, L, t, dur, c);
  const share = smear.plate / Math.max(1, n - 1) / Math.sqrt(12);
  const soft = p.matte ? LOOK.plateSoft * H : 0;
  return instants.every((at) => {
    const cm = cam(at);
    // a freeze card near the live framing (FREEZE) shows the frame as the camera has it, not the card's cover
    if (cm.opacity < 1 || cm.whip[0] !== 0 || cm.whip[1] !== 0 || (cm.live?.w ?? 0) > 0) return false;
    const [rl, rt, rr, rb] = roomOf(p, W, H);
    const r = mapRect(layerCams(p, cm, W, H).plate, { x: -rl, y: -rt, w: W + rl + rr, h: H + rt + rb });
    const m = 3 * Math.hypot(share, soft, cm.sigma) + 1;
    return r.x <= -m && r.y <= -m && r.x + r.w >= W + m && r.y + r.h >= H + m;
  });
}

/** The ops of a photo-card entry at composition time `tMs`. */
export function photoCardOps(
  entry: LayerEntry,
  where: { z: number; layer: string; entry: number },
  tMs: number,
  c: CardContext,
): Op[] {
  const p = entry.props as unknown as PhotoCardProps;
  const L = cardLayout(entry, c);
  const info = c.sources[p.src];
  if (!L || !info) return [];
  const W = c.width;
  const H = c.height;
  const dur = (entry.endMs - entry.startMs) / 1000;
  const t = (tMs - entry.startMs) / 1000;
  const { n, instants, smear, cam } = shutterAt(p, L, t, dur, c);
  const now = cam(t);
  const theme = cardTheme(p);
  // reveal=depth: the order the lines come in, behind lines first, then front, each top to bottom
  const revealOrder: number[] = [];
  [...L.layout.lines.map((l, i) => ({ l, i }))]
    .sort((a, b) => Number(b.l.behind) - Number(a.l.behind) || a.l.baseline - b.l.baseline)
    .forEach(({ i }, k) => (revealOrder[i] = k));
  if (now.opacity <= 0) return [];
  // each instant's layer blurred by its own share of its own smear (a box of that width: sigma = w / √12); one
  // instant takes the whole smear
  const share = (l: CardLayer) => smear[l] / Math.max(1, n - 1) / Math.sqrt(12);
  const outer: OpLayer[] =
    now.opacity < 1 ? [{ id: `card-${where.layer}-${where.entry}`, opacity: r3(now.opacity) }] : [];
  const ops: Op[] = [];
  instants.forEach((at, k) => {
    const cm = cam(at);
    const layers: OpLayer[] = [
      ...outer,
      ...(n > 1 ? [{ id: `card-${where.layer}-${where.entry}-s${k}`, opacity: r3(1 / (k + 1)) }] : []),
    ];
    ops.push(...instantOps(layerCams(p, cm, W, H), cm, layers, at));
  });
  return ops;

  function instantOps(cams: Record<CardLayer, LayerCam>, sliceCam: Camera, layers: OpLayer[], at: number): Op[] {
    const defocus = sliceCam.sigma;
    const frame: Rect = { x: 0, y: 0, w: W, h: H };
    const sigmaOf = (l: CardLayer, extra = 0) => Math.hypot(share(l), defocus, extra);
    const blurOf = (s: number): Effect[] =>
      s > 0.3 ? [{ type: "blur", sigmaX: r2(s), sigmaY: r2(s), stage: "layer" }] : [];
    const graded = p.grade !== false && !!p.matte;
    const gradeOf = { type: "look" as const, ...theme.grade };
    // the card's look; on a freeze card mixed in from the live picture's (none) and through the flash (FREEZE)
    const mix = sliceCam.look ?? 1;
    const flash = sliceCam.flash ?? 0;
    const look: Effect[] = (() => {
      if (!p.freeze) return graded ? [gradeOf] : [];
      const g = graded ? gradeOf : { type: "look" as const, exposure: 0, contrast: 1, saturation: 1 };
      const drain = 1 - (1 - FREEZE.desat) * (flash / FREEZE.flash);
      const e = {
        type: "look" as const,
        exposure: r3(g.exposure * mix + flash),
        contrast: r3(1 + (g.contrast - 1) * mix),
        saturation: r3((1 + (g.saturation - 1) * mix) * drain),
      };
      return e.exposure === 0 && e.contrast === 1 && e.saturation === 1 ? [] : [e];
    })();
    // the frozen frame's own grade, look and teeth (the live picture's), before the card's
    const own = (teeth: boolean): Effect[] => (p.freeze?.effects ?? []).filter((e) => teeth || e.type !== "teeth");
    const w = sliceCam.live?.w ?? 0;
    const picture = (src: string, dst: Rect, effects: Effect[], alpha = !!info.alpha, crop = L!.crop): DrawOp => ({
      z: where.z,
      layer: where.layer,
      component: "photo-card",
      entry: where.entry,
      src,
      srcTimeMs: 0,
      srcFrame: 0,
      alpha,
      crop: round(crop),
      dst: round(dst),
      cornerRadius: { rx: 0, ry: 0 },
      opacity: 1,
      effects,
      still: true,
      ...(layers.length ? { layers } : {}),
    });
    const m = p.matte;
    const out: Op[] = [];
    // the photo's layers drawn past the frame by the plate's room (move=truck), the crop grown to match, so a
    // sideways move shows photo, not its cut edge
    const [rl, rt, rr, rb] = roomOf(p, W, H);
    const wide: Rect = { x: -rl, y: -rt, w: W + rl + rr, h: H + rt + rb };
    const kc = L!.crop.w / W;
    const wideCrop: Rect = {
      x: L!.crop.x - rl * kc,
      y: L!.crop.y - rt * kc,
      w: L!.crop.w + (rl + rr) * kc,
      h: L!.crop.h + (rt + rb) * kc,
    };
    const plateSrc = L!.fg && p.near?.plate ? p.near.plate : (p.plate?.src ?? p.src);
    // the plate: the clean plate when there is one, a little soft, graded; the vignette over it
    const plateSoft = m ? LOOK.plateSoft * H * mix : 0;
    // a freeze card near the live framing: the frozen frame whole under the plate, the plate fading in as the layers
    // part, so the first frame is the live one exactly (no plate edge round the person)
    if (p.freeze && w > 0)
      out.push(picture(p.src, mapRect(cams.person, frame), [...own(true), ...look, ...blurOf(sigmaOf("person"))]));
    out.push({
      ...picture(
        plateSrc,
        mapRect(cams.plate, wide),
        [...own(false), ...look, ...blurOf(sigmaOf("plate", plateSoft))],
        !!info.alpha,
        wideCrop,
      ),
      opacity: r3(1 - w),
    });
    // depth=map: the slices over it, far to near, each the plate through its mask at its own depth
    for (const [i, sl] of (p.slices ?? []).entries()) {
      const k = sliceDepth(p, sl.near);
      const cm = layerCam(sliceCam, k, W, H, true, sliceDepth(p, 0));
      const { kind: _k, ...pic } = picture(plateSrc, mapRect(cm, frame), [
        ...own(false),
        ...look,
        ...blurOf(sigmaOf("plate", plateSoft)),
      ]);
      pic.opacity = r3(1 - w);
      const kx = sl.size[0] / info.width;
      const ky = sl.size[1] / info.height;
      const cr = L!.crop;
      out.push({
        ...pic,
        kind: "occluder",
        matte: {
          name: `depth-${i + 1}`,
          src: sl.src,
          srcTimeMs: 0,
          crop: round({ x: cr.x * kx, y: cr.y * ky, w: cr.w * kx, h: cr.h * ky }),
          still: true,
        },
      } satisfies OccluderOp);
    }
    // an outpainted photo: its made pixels softer, the plate again through their mask
    if (p.made) {
      const { kind: _k, ...pic } = picture(
        plateSrc,
        mapRect(cams.plate, wide),
        [...own(false), ...look, ...blurOf(sigmaOf("plate", LOOK.madeSoft * H))],
        !!info.alpha,
        wideCrop,
      );
      pic.opacity = r3(1 - w);
      out.push({
        ...pic,
        kind: "occluder",
        matte: { name: "made", src: p.made, srcTimeMs: 0, crop: round(wideCrop), still: true },
      } satisfies OccluderOp);
    }
    if (graded && p.vignette && mix > 0)
      out.push({
        ...picture(p.vignette.src, frame, [], true, { x: 0, y: 0, w: p.vignette.size[0], h: p.vignette.size[1] }),
        opacity: r3(mix * theme.vignette),
      });
    const text = (line: PlacedLine, i: number, cm: LayerCam, sigma: number): TextOp | undefined => {
      const s = p.shaped![i];
      const size = line.size * cm.s;
      const inked = s.glyphs.map((g, k) => (g.ink ? k : -1)).filter((k) => k >= 0);
      const rv = revealAt(p, revealOrder[i], line.behind, line.capH, at, L!.slide[i]);
      if (rv.opacity <= 0) return undefined;
      // smeared along its own path by its own speed over the shutter, on top of the camera's smear
      const smearX = (rv.vx * cm.s * MOVE.shutter) / c.fps / Math.max(1, n) / Math.sqrt(12);
      const smearY = (rv.vy * cm.s * MOVE.shutter) / c.fps / Math.max(1, n) / Math.sqrt(12);
      const bx = Math.hypot(sigma, smearX);
      const by = Math.hypot(sigma, smearY);
      const y = mapY(cm, line.baseline + rv.dy);
      const themed = theme.ramp === "off" ? undefined : theme.ramp;
      const ramp = p.ramp === undefined ? (p.color ? undefined : themed) : p.ramp || undefined;
      return {
        kind: "text",
        ...where,
        component: "photo-card",
        font: CARD_FONT.file,
        size: r2(size),
        color: p.color ?? theme.color,
        ...(ramp ? { gradient: { color: ramp, from: [0, r2(y - line.capH * cm.s)], to: [0, r2(y)] } } : {}),
        ...(p.stroke ? { stroke: { color: p.stroke, width: r2(STROKE_EM * size) } } : {}),
        ...(p.shadow !== "off"
          ? {
              shadow: {
                color: p.shadow ?? theme.shadow,
                sigma: r2(SHADOW.sigmaEm * size),
                dy: r2(SHADOW.dyEm * size),
              },
            }
          : {}),
        glyphs: inked.map((k) => s.glyphs[k].id),
        xs: inked.map((k) => r2(mapX(cm, line.xs[k] + rv.dx))),
        y: r2(y),
        opacity: r3(rv.opacity * lineOpacity),
        ...(Math.max(bx, by) > 0.3 ? { blur: [r2(bx), r2(by)] as [number, number] } : {}),
        ...(layers.length ? { layers } : {}),
      };
    };
    const lineOpacity = sliceCam.lineOpacity ?? 1;
    const lines = lineOpacity > 0 ? L!.layout.lines.map((line, i) => ({ line, i })) : [];
    const push = (op: TextOp | undefined) => op && out.push(op);
    for (const { line, i } of lines.filter((l) => l.line.behind))
      push(text(line, i, cams.back, sigmaOf("back", sliceCam.lineSigma ?? 0)));
    // the person over the lines behind and the plate: the photo again, through its matte, at the person's depth
    if (m) {
      const { kind: _k, ...pic } = picture(
        p.src,
        mapRect(cams.person, wide),
        [...own(true), ...look, ...blurOf(sigmaOf("person"))],
        !!info.alpha,
        wideCrop,
      );
      const kx = m.size[0] / info.width;
      const ky = m.size[1] / info.height;
      const cr = wideCrop;
      out.push({
        ...pic,
        kind: "occluder",
        matte: {
          name: "person",
          src: L!.fg && p.near ? p.near.personOnly : m.src,
          srcTimeMs: 0,
          crop: round({ x: cr.x * kx, y: cr.y * ky, w: cr.w * kx, h: cr.h * ky }),
          still: true,
        },
      } satisfies OccluderOp);
    }
    for (const { line, i } of lines.filter((l) => !l.line.behind))
      push(text(line, i, cams.front, sigmaOf("front", sliceCam.lineSigma ?? 0)));
    if (L!.fg && p.near && m) {
      const { kind: _k, ...pic } = picture(
        p.src,
        mapRect(cams.near, wide),
        [...own(true), ...look, ...blurOf(sigmaOf("near", FG.soft * H))],
        !!info.alpha,
        wideCrop,
      );
      const kx = m.size[0] / info.width;
      const ky = m.size[1] / info.height;
      const cr = wideCrop;
      out.push({
        ...pic,
        kind: "occluder",
        matte: {
          name: "near",
          src: p.near.src,
          srcTimeMs: 0,
          crop: round({ x: cr.x * kx, y: cr.y * ky, w: cr.w * kx, h: cr.h * ky }),
          still: true,
        },
      } satisfies OccluderOp);
    }
    // a freeze's flash: a white wash over the frame, with the exposure
    if (flash > 0.01)
      out.push({
        kind: "fill",
        ...where,
        component: "photo-card",
        dst: frame,
        cornerRadius: { rx: 0, ry: 0 },
        color: "#FFFFFF",
        opacity: r3((FREEZE.wash * flash) / FREEZE.flash),
        ...(layers.length ? { layers } : {}),
      });
    return out;
  }
}

const round = (r: Rect): Rect => ({ x: r3(r.x), y: r3(r.y), w: r3(r.w), h: r3(r.h) });
