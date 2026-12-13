// Screenshot cards (docs/callouts.md): an image over the frame in a rounded box with a soft shadow, popping or
// sliding in on its word, pushing in slowly while it holds, and going off again. The layout is frozen per entry
// (beside the face the pictures under it show, or a side, or the middle); the motion is per frame. Marks on a card
// (./callout-mark.ts) ask cardState for where the card is at their frame and draw in its space.
//
//   pop    scale 0.86 → 1 on a spring (a touch of overshoot), fading in over 0.12 s, turning a few degrees to rest
//   slide  in from the frame edge on the card's side (the middle: from below), ease-out, motion-blurred
//   fade   opacity only
//   cut    there at once
//
// The push is linear over the card's whole life, about its focus point (the middle unless focus= says).
//
// A card with marks on it zooms to them (src/callouts/resolve.ts stamps `zoom`): the card's frame stays put and
// the image inside it moves in to the marked region, so its text is CARD.zoom.textH of the frame's height, landing
// just as the first mark starts to draw. With too little time before that mark, the card opens already zoomed.
import { motionBlurSigmas } from "./blur";
import { easeInCubic, easeInOutCubic, easeOutCubic, ramp } from "./ease";
import { rect, scaleAbout } from "./rect";
import { spring } from "./spring";
import { blockFaces, type TypeContext } from "./type";
import type { TypeFaceSample } from "../planner/type-block";
import type { CardMotion, CardPlace } from "../types/timeline";
import type { DrawOp, FillOp, Op, Rect, Sources } from "./types";

/** A screenshot entry's props, as the planner leaves them (the action's fields, plus faces). */
export interface CardProps {
  src: string;
  id: string;
  place?: CardPlace;
  in?: CardMotion;
  out?: CardMotion;
  cardWidth?: number | "auto";
  /** cardWidth came from size=auto (src/callouts/resolve.ts): it keeps to the room beside the face */
  autoSized?: boolean;
  markZoom?: boolean;
  push?: number;
  crop?: [number, number, number, number];
  focus?: [number, number];
  tilt?: number;
  dim?: number;
  radius?: number;
  shadow?: boolean;
  faces?: Record<string, TypeFaceSample[]>;
  /** zoom to the marks: when the first starts (composition ms), the region they cover and their smallest text
   *  height, both fractions of the shown part (src/callouts/resolve.ts) */
  zoom?: {
    atMs: number;
    region: [number, number, number, number];
    textH: number;
    /** the text lines OCR read in the shown part (fractions of it): the window snaps to whole lines */
    lines?: [number, number, number, number][];
  };
}

/** Just what the card's geometry needs of its entry: a mark carries a copy of its card's (src/callouts/resolve.ts). */
export interface CardEntry {
  startMs: number;
  endMs: number;
  props: CardProps;
}

export type CardContext = TypeContext;

/** The look's numbers, in one place. Lengths are layout px of a 1920-wide frame unless said otherwise. */
export const CARD = {
  /** width as a fraction of the frame's: beside the face, and in the middle */
  sideWidth: 0.56,
  centerWidth: 0.62,
  /** never narrower than this beside the face (it overlaps the face's edge rather than shrink further) */
  minSideWidth: 0.42,
  /** how far past its room a size=auto card may reach toward the face, of the frame's width */
  autoReach: 0,
  /** the tallest a card may be, of the frame's height */
  maxHeight: 0.8,
  /** space kept from the frame's edge and from the face box, of the frame's width */
  margin: 0.045,
  faceGap: 0.03,
  /** where the card's centre sits, of the frame's height */
  centerY: 0.48,
  /** a portrait frame (9:16) has no room beside the face: the card goes across it under the chin, this wide (of
   *  the width) unless size= asks, its top `chinGap` of the height below the face box, its bottom above `bottom` */
  portrait: { width: 0.9, chinGap: 0.03, bottom: 0.92, minH: 0.12 },
  radius: 14,
  /** CSS box-shadow: 0 16px 48px rgba(0,0,0,0.5), and a hairline edge so a dark card reads on a dark frame */
  shadow: { dx: 0, dy: 16, blur: 48, color: "rgba(0,0,0,0.5)" },
  edge: { width: 1, color: "rgba(255,255,255,0.14)" },
  push: 1.05,
  pop: { s: 0.3, from: 0.86, fadeS: 0.12, turn: 3.5, spring: { damping: 12, stiffness: 170, mass: 0.9 } },
  slide: { s: 0.45, outS: 0.3 },
  /** the slide's motion blur, at most this sigma in px (more smears the card into a grey slab) */
  slideBlur: { scale: 0.35, max: 14 },
  /** zoom to the marks: text this tall of the frame's height, at most `max`×, not for less than `min`×; the
   *  region kept in view with `pad` (of the shown part, or `padText` text heights if more) round it; `s` to move */
  zoom: { textH: 0.032, minTextH: 0.024, max: 2.4, min: 1.15, pad: 0.05, padText: 2.2, s: 0.6, fade: 0.05 },
  fade: { s: 0.25 },
  popOut: { s: 0.2, to: 0.94 },
} as const;

export interface CardLayout {
  /** the card at rest, unscaled: where the image's shown part lands */
  box: Rect;
  /** the shown part of the image, in its pixels */
  crop: Rect;
  side: "left" | "right" | "center";
  /** the part of the shown image in view once zoomed to the marks (fractions of it), when it zooms */
  zoomTo?: [number, number, number, number];
  /** the zoomed card's edges that cut lines of text, faded out (fractions of the card) */
  zoomFade?: EdgeFade;
}

export interface CardState {
  /** the card this frame (pushed and popped), unrotated */
  dst: Rect;
  /** the layout's box, for marks drawn in the card's own space */
  box: Rect;
  crop: Rect;
  /** degrees clockwise about dst's centre */
  rotation: number;
  opacity: number;
  /** motion blur while it slides */
  blur?: { sigmaX: number; sigmaY: number };
  /** the frame darkened behind it this much (0 = none) */
  dim: number;
  /** the card's overall scale this frame (marks scale their widths with it) */
  scale: number;
  /** the part of the layout's crop in view this frame (fractions of it): [0,0,1,1] until it zooms to its marks */
  view: [number, number, number, number];
  /** the edges faded out this frame (a zoom that cuts lines) */
  fade?: EdgeFade;
}

export interface EdgeFade {
  left?: number;
  right?: number;
  top?: number;
  bottom?: number;
}

const layouts = new WeakMap<object, CardLayout>();
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/** The card's frozen layout (once per entry's props). */
export function cardLayout(e: CardEntry, c: CardContext): CardLayout | undefined {
  const known = layouts.get(e.props);
  if (known) return known;
  const p = e.props;
  const info = c.sources[p.src];
  if (!info) return undefined;
  const [fx, fy, fw, fh] = p.crop ?? [0, 0, 1, 1];
  const crop = rect(fx * info.width, fy * info.height, fw * info.width, fh * info.height);
  const lay = layoutCard(p, crop, faceBox(p, e, c), c.width, c.height);
  if (p.zoom) {
    const z = zoomWindow(p.zoom, lay.box.h, c.height);
    if (z) {
      lay.zoomTo = z.window;
      if (z.fade) lay.zoomFade = z.fade;
    }
  }
  layouts.set(e.props, lay);
  return lay;
}

/** The median face over the card's window, frame px (none: no face samples, or no picture shows them). */
function faceBox(p: CardProps, e: CardEntry, c: CardContext): Rect | undefined {
  // a portrait frame needs the face whatever place= says: left and right of it there is no room
  if (!p.faces || ((p.place ?? "auto") !== "auto" && c.height <= c.width)) return undefined;
  const faces = blockFaces({ faces: p.faces, lines: [] }, e.startMs, e.endMs, c);
  if (!faces.length) return undefined;
  const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  return rect(
    med(faces.map((f) => f.x)),
    med(faces.map((f) => f.y)),
    med(faces.map((f) => f.w)),
    med(faces.map((f) => f.h)),
  );
}

/**
 * Where the card goes. Beside the face (place=auto with a face): on the side with more room, as wide as the room
 * allows up to CARD.sideWidth, centred in that room. Left or right without a face: centred in that half. In the
 * middle (place=center, or auto with no face): CARD.centerWidth. Always within CARD.maxHeight of the height.
 */
export function layoutCard(p: CardProps, crop: Rect, face: Rect | undefined, W: number, H: number): CardLayout {
  const aspect = crop.w / crop.h;
  const margin = CARD.margin * W;
  const place = p.place ?? "auto";
  // a portrait frame: no room beside the face for any place but center, so across the frame under the chin
  if (H > W && face && place !== "center") {
    const P = CARD.portrait;
    const top = face.y + face.h + P.chinGap * H;
    const room = P.bottom * H - top;
    if (room >= P.minH * H) {
      const asked = typeof p.cardWidth === "number" && !p.autoSized ? p.cardWidth : undefined;
      let w = Math.min((asked ?? P.width) * W, W - 2 * margin);
      let h = w / aspect;
      if (h > room) [h, w] = [room, room * aspect];
      return { box: rect((W - w) / 2, top, w, h), crop, side: "center" };
    }
  }
  let side: CardLayout["side"];
  let room: [number, number];
  if (place === "center" || (place === "auto" && !face)) {
    side = "center";
    room = [margin, W - margin];
  } else if (place === "auto" && face) {
    const leftRoom = face.x - CARD.faceGap * W - margin;
    const rightRoom = W - margin - (face.x + face.w + CARD.faceGap * W);
    side = rightRoom >= leftRoom ? "right" : "left";
    room = side === "right" ? [face.x + face.w + CARD.faceGap * W, W - margin] : [margin, face.x - CARD.faceGap * W];
    // too little room: keep a usable card and let it reach toward the face, holding the frame's edge
    const minW = CARD.minSideWidth * W;
    if (room[1] - room[0] < minW) room = side === "right" ? [W - margin - minW, W - margin] : [margin, margin + minW];
  } else {
    side = place as "left" | "right";
    room = side === "left" ? [margin, W / 2 - CARD.faceGap * W] : [W / 2 + CARD.faceGap * W, W - margin];
  }
  const asked = typeof p.cardWidth === "number" ? p.cardWidth : undefined;
  const want = (asked ?? (side === "center" ? CARD.centerWidth : CARD.sideWidth)) * W;
  // a size=auto card may reach a little past its room toward the face (over the shoulder), never past the frame
  const reach = p.autoSized && side !== "center" ? CARD.autoReach * W : 0;
  let w = Math.min(want, asked && !p.autoSized ? want : room[1] - room[0] + reach, W - 2 * margin);
  let h = w / aspect;
  const maxH = CARD.maxHeight * H;
  if (h > maxH) {
    h = maxH;
    w = h * aspect;
  }
  // centred in its room; a card wider than the room holds the frame's edge and reaches toward the middle
  let cx = (room[0] + room[1]) / 2;
  if (w > room[1] - room[0]) cx = side === "right" ? W - margin - w / 2 : side === "left" ? margin + w / 2 : cx;
  cx = Math.min(Math.max(cx, margin + w / 2), W - margin - w / 2);
  const cy = Math.min(Math.max(CARD.centerY * H, h / 2 + margin * 0.5), H - h / 2 - margin * 0.5);
  return { box: rect(cx - w / 2, cy - h / 2, w, h), crop, side };
}

/**
 * The window to zoom to: about the marks' region, as far in as puts their text at CARD.zoom.textH of the frame's
 * height, then snapped to whole lines. Each line the window takes in is kept whole across, the window widening
 * (zooming out, down to text CARD.zoom.minTextH tall) until they fit; above and below, its edges move off any line
 * they would cut. When even the widest window cuts a line, that edge is faded out. Undefined when that is hardly a
 * zoom.
 */
export function zoomWindow(
  z: NonNullable<CardProps["zoom"]>,
  boxH: number,
  H: number,
): { window: [number, number, number, number]; fade?: EdgeFade } | undefined {
  const Z = CARD.zoom;
  const [rx, ry, rw, rh] = z.region;
  const pad = Math.max(Z.pad, Z.padText * z.textH);
  const fit = Math.min(1 / (rw + 2 * pad), 1 / (rh + 2 * pad));
  const scaleFor = (textH: number) => (textH * H) / Math.max(1e-6, z.textH * boxH);
  const kWant = Math.min(Z.max, scaleFor(Z.textH), fit);
  if (kWant < Z.min) return undefined;
  const kLeast = Math.max(Z.min, Math.min(kWant, scaleFor(Z.minTextH)));
  const lines = z.lines ?? [];
  const clampTo = (v: number, w: number) => Math.min(Math.max(v, 0), 1 - w);
  let last: { window: [number, number, number, number]; fade?: EdgeFade } | undefined;
  for (let k = kWant; k >= kLeast - 1e-9; k *= 0.96) {
    const w = 1 / k;
    const y = snapY(clampTo(ry + rh / 2 - w / 2, w), w, lines, [ry, ry + rh]);
    // the lines the window takes in (most of their height inside it), and how wide they run
    const taken = lines.filter((l) => Math.min(l[1] + l[3], y + w) - Math.max(l[1], y) > 0.5 * l[3]);
    const left = Math.min(rx, ...taken.map((l) => l[0]));
    const right = Math.max(rx + rw, ...taken.map((l) => l[0] + l[2]));
    const margin = 0.01;
    if (right - left + 2 * margin <= w) {
      const x = clampTo(Math.min(Math.max(rx + rw / 2 - w / 2, right + margin - w), left - margin), w);
      return { window: [x, y, w, w] };
    }
    // too long to fit: keep the left edge in view when the region allows, fade the edges that cut a line
    const x = rx + rw + pad <= w ? clampTo(left - margin, w) : clampTo(rx + rw / 2 - w / 2, w);
    const fade: EdgeFade = {};
    if (taken.some((l) => l[0] < x - 1e-3)) fade.left = Z.fade;
    if (taken.some((l) => l[0] + l[2] > x + w + 1e-3)) fade.right = Z.fade;
    last = { window: [x, y, w, w], ...(fade.left || fade.right ? { fade } : {}) };
  }
  return last;
}

/**
 * The window's top moved so that neither of its edges cuts through a line of text, if it can be without losing
 * the marks' rows `[top, bottom]`: off a cut line at the bottom by moving up above it (or down past it), then the
 * same at the top. Unchanged when no move works.
 */
function snapY(y: number, w: number, lines: [number, number, number, number][], keep: [number, number]): number {
  const gap = 0.004;
  const cuts = (yy: number, edge: number) => lines.find((l) => l[1] < edge - 1e-4 && l[1] + l[3] > edge + 1e-4);
  const ok = (yy: number) => yy >= 0 && yy + w <= 1 && keep[0] >= yy && keep[1] <= yy + w;
  let out = y;
  const bottom = cuts(out, out + w);
  if (bottom) {
    const up = bottom[1] - gap - w;
    const down = bottom[1] + bottom[3] + gap - w;
    if (ok(up) && !cuts(up, up)) out = up;
    else if (ok(down) && !cuts(down, down)) out = down;
  }
  const top = cuts(out, out);
  if (top) {
    const down = top[1] + top[3] + gap;
    const up = top[1] - gap;
    if (ok(down) && !cuts(down, down + w)) out = down;
    else if (ok(up) && !cuts(up, up + w)) out = up;
  }
  return out;
}

/** How far the card has zoomed to its marks at `tMs` (0..1), and the part of the shown image in view then. */
function cardZoom(e: CardEntry, lay: CardLayout, tMs: number): { k: number; view: [number, number, number, number] } {
  const to = lay.zoomTo;
  const z = e.props.zoom;
  if (!to || !z) return { k: 0, view: [0, 0, 1, 1] };
  const t1 = z.atMs - 50;
  const t0 = Math.max(e.startMs + CARD.pop.s * 1000, t1 - CARD.zoom.s * 1000);
  // too little time to move before the mark: open zoomed
  const k = t1 - t0 < 250 ? 1 : easeInOutCubic(clamp01((tMs - t0) / (t1 - t0)));
  return { k, view: [to[0] * k, to[1] * k, 1 + (to[2] - 1) * k, 1 + (to[3] - 1) * k] };
}

/** The card at composition time `tMs`, or null when it is not on screen. */
export function cardState(e: CardEntry, tMs: number, c: CardContext): CardState | null {
  if (tMs < e.startMs || tMs >= e.endMs) return null;
  const lay = cardLayout(e, c);
  if (!lay) return null;
  const p = e.props;
  const fps = c.fps;
  const t = (tMs - e.startMs) / 1000;
  const left = (e.endMs - tMs) / 1000;
  const life = Math.max(0.001, (e.endMs - e.startMs) / 1000);
  const into = p.in ?? "pop";
  const out = p.out ?? (into === "slide" ? "slide" : into === "cut" ? "cut" : "pop");
  const tilt = p.tilt ?? 0;

  let scale = 1 + ((p.push ?? CARD.push) - 1) * clamp01(t / life);
  let opacity = 1;
  let rotation = tilt;
  let inP = 1;
  let outP = 1;
  if (into === "pop") {
    const sp = spring({ frame: t * fps, fps, config: CARD.pop.spring, durationInFrames: CARD.pop.s * fps });
    scale *= CARD.pop.from + (1 - CARD.pop.from) * sp;
    opacity *= ramp(t, [0, CARD.pop.fadeS], [0, 1]);
    rotation += (1 - sp) * CARD.pop.turn * (lay.side === "left" ? -1 : 1);
    inP = clamp01(t / CARD.pop.s);
  } else if (into === "fade") {
    opacity *= ramp(t, [0, CARD.fade.s], [0, 1]);
    inP = opacity;
  } else if (into === "slide") inP = clamp01(t / CARD.slide.s);
  if (out === "pop") {
    const e2 = easeInCubic(clamp01(1 - left / CARD.popOut.s));
    scale *= 1 - (1 - CARD.popOut.to) * e2;
    opacity *= 1 - e2;
    outP = 1 - e2;
  } else if (out === "fade") {
    opacity *= ramp(left, [0, CARD.fade.s], [0, 1]);
    outP = clamp01(left / CARD.fade.s);
  } else if (out === "slide") outP = clamp01(left / CARD.slide.outS);

  const origin = { x: p.focus?.[0] ?? 0.5, y: p.focus?.[1] ?? 0.5 };
  let dst = scaleAbout(lay.box, scale, lay.box, origin);
  // the slide: an offset that takes the card fully off the frame at its far end
  const offset = (frame: number): [number, number] => {
    const tt = frame / fps;
    const ll = life - tt;
    let k = 0;
    if (into === "slide" && tt < CARD.slide.s) k = 1 - easeOutCubic(clamp01(tt / CARD.slide.s));
    if (out === "slide" && ll < CARD.slide.outS) k = Math.max(k, easeInCubic(clamp01(1 - ll / CARD.slide.outS)));
    return slideOffset(lay, k, c.width, c.height);
  };
  const f = t * fps;
  const [ox, oy] = offset(f);
  dst = rect(dst.x + ox, dst.y + oy, dst.w, dst.h);
  let blur: CardState["blur"];
  if (into === "slide" || out === "slide") {
    const a = offset(f - 0.5);
    const b = offset(f + 0.5);
    const B = CARD.slideBlur;
    const v = { dx: (b[0] - a[0]) * B.scale, dy: (b[1] - a[1]) * B.scale };
    const sig = motionBlurSigmas(v) ?? undefined;
    blur = sig && { sigmaX: Math.min(B.max, sig.sigmaX), sigmaY: Math.min(B.max, sig.sigmaY) };
  }
  const dim = (p.dim ?? 0) * Math.min(inP, outP);
  const { k: zk, view } = cardZoom(e, lay, tMs);
  const zf = lay.zoomFade;
  const fade: EdgeFade | undefined =
    zf && zk > 0
      ? Object.fromEntries(Object.entries(zf).map(([side, v]) => [side, Math.round(v * zk * 1000) / 1000]))
      : undefined;
  const crop = rect(
    lay.crop.x + view[0] * lay.crop.w,
    lay.crop.y + view[1] * lay.crop.h,
    view[2] * lay.crop.w,
    view[3] * lay.crop.h,
  );
  return {
    dst,
    box: lay.box,
    crop,
    rotation,
    opacity: clamp01(opacity),
    blur,
    dim,
    scale,
    view,
    ...(fade ? { fade } : {}),
  };
}

/** How far the card is moved off its place at slide progress k (0 at rest, 1 fully off the frame). */
function slideOffset(lay: CardLayout, k: number, W: number, H: number): [number, number] {
  if (k <= 0) return [0, 0];
  const b = lay.box;
  const pad = 80; // the shadow and the turn reach past the box
  if (lay.side === "right") return [k * (W - b.x + pad), 0];
  if (lay.side === "left") return [-k * (b.x + b.w + pad), 0];
  return [0, k * (H - b.y + pad)];
}

/** A point of the card's shown part (fractions u, v) where it is on the frame this frame, turn included. */
export function cardPoint(s: CardState, u: number, v: number): [number, number] {
  const x = s.dst.x + u * s.dst.w;
  const y = s.dst.y + v * s.dst.h;
  if (!s.rotation) return [x, y];
  const cx = s.dst.x + s.dst.w / 2;
  const cy = s.dst.y + s.dst.h / 2;
  const a = (s.rotation * Math.PI) / 180;
  const cos = Math.cos(a);
  const sin = Math.sin(a);
  return [cx + (x - cx) * cos - (y - cy) * sin, cy + (x - cx) * sin + (y - cy) * cos];
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** The card's ops at `tMs`: the dim behind it (when asked), then the picture. */
export function cardOps(
  e: CardEntry,
  where: { z: number; layer: string; entry: number },
  tMs: number,
  c: CardContext & { sources: Sources },
): Op[] {
  const s = cardState(e, tMs, c);
  if (!s || s.opacity <= 0) return [];
  const p = e.props;
  const info = c.sources[p.src];
  const base = { z: where.z, layer: where.layer, component: "screenshot", entry: where.entry };
  const ops: Op[] = [];
  if (s.dim > 0) {
    const dim: FillOp = {
      kind: "fill",
      ...base,
      dst: rect(0, 0, c.width, c.height),
      cornerRadius: { rx: 0, ry: 0 },
      color: "#000000",
      opacity: r3(s.dim),
    };
    ops.push(dim);
  }
  const radius = (p.radius ?? CARD.radius) * s.scale;
  const noShadow = p.shadow === false;
  const pic: DrawOp = {
    z: where.z,
    layer: where.layer,
    component: "screenshot",
    entry: where.entry,
    src: p.src,
    srcTimeMs: 0,
    srcFrame: 0,
    alpha: !!info?.alpha,
    crop: { x: r3(s.crop.x), y: r3(s.crop.y), w: r3(s.crop.w), h: r3(s.crop.h) },
    dst: { x: r3(s.dst.x), y: r3(s.dst.y), w: r3(s.dst.w), h: r3(s.dst.h) },
    cornerRadius: { rx: r3(radius), ry: r3(radius) },
    opacity: r3(s.opacity),
    effects: s.blur ? [{ type: "blur", ...s.blur, stage: "layer" }] : [],
    ...(noShadow
      ? {}
      : {
          shadow: {
            dx: 0,
            dy: r3(CARD.shadow.dy * s.scale),
            blur: r3(CARD.shadow.blur * s.scale),
            color: CARD.shadow.color,
          },
          // a faded edge has no hairline: the line would show where the picture has gone
          ...(s.fade ? {} : { border: { width: CARD.edge.width, color: CARD.edge.color } }),
        }),
    ...(s.fade ? { fade: s.fade } : {}),
    ...(s.rotation ? { rotation: r3(s.rotation) } : {}),
    still: true,
  };
  ops.push(pic);
  return ops;
}
