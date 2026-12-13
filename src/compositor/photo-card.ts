// Photo cards (docs/photo-cards.md): a still photo cut into layers by its person matte, with big lines between
// them, and a camera move on the whole card. At a frame, the card is
//
//   the photo                          a picture op, the whole frame, the camera's transform (less, with parallax)
//   the lines marked behind            text ops, the camera's transform
//   the person                         an occluder op: the photo again through its still matte (a PNG)
//   the other lines                    text ops
//
// all moved together by one camera: a push-in over the hold (zoom=a..b, drift=), an entrance and an exit (in=,
// out=: a fast zoom, a whip, a focus pull or a cut). When the camera moves fast, the card is drawn at several
// instants across the shutter and averaged (each instant in an opacity layer of 1/(k+1) over the ones before), so
// a zoom smears radially and a whip along its path, as a camera's motion blur does; each instant is also blurred a
// little, by its share of the smear, so the copies join. Still frames draw the card once.
import { easeInCubic, easeOutCubic } from "./ease";
import { layoutCard, type CardCoverage, type CardLayout } from "./photo-card-layout";
import type { PlacedLine, ShapedLine } from "./type-layout";
import type { DrawOp, Effect, OccluderOp, Op, OpLayer, Rect, Sources, TextOp } from "./types";
import type { LayerEntry } from "../types/composition";

export type CardMove = "zoom" | "whip" | "focus" | "cut";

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
  /** how much less the photo moves than the person and the lines (0: one plane) */
  parallax?: number;
  /** the camera's drift over the card, of W and H */
  drift?: [number, number];
  /** the zoom's centre, 0..1 of the frame (default: the face) */
  zoomOrigin?: [number, number];
  color?: string;
  shadow?: string;
  stroke?: string;
  nudge?: ([number, number] | undefined)[];
  durationMs?: number;
  /** compile (src/photo-cards.ts): the still's matte and boxes, and its coverage over card space */
  matte?: StillMatteRef;
  grid?: { w: number; h: number; cell: number; px: string };
  /** before the draw list (./type-shape.ts): each line, shaped by the renderer */
  shaped?: ShapedLine[];
}

export interface StillMatteRef {
  /** the matte PNG (public path) and its size, the image's */
  src: string;
  size: [number, number];
  person: [number, number, number, number] | null;
  faces: [number, number, number, number][];
}

/** The type: a heavy geometric sans, all capitals, white with a soft shadow. */
export const CARD_FONT = { file: "Montserrat-Black.ttf", trackingEm: -0.01, wordSpaceEm: 0.22 };
export const CARD_COLOR = "#FFFFFF";
const SHADOW = { sigmaEm: 0.06, dyEm: 0.03, color: "rgba(0,0,0,0.45)" };
const STROKE_EM = 0.035;

/**
 * The motion. DOAC's cards come in over 6 frames at 24 fps (0.25 s) and leave over 4 (0.17 s), smeared heavily;
 * between, the card pushes in about 1.0 → 1.3 over 2 s. A little longer here, so the move reads at 30 fps.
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
  /** the default push over the card */
  zoom: [1, 1.12] as [number, number],
  /** the shutter, of a frame (270°: a heavy smear, as the references), the instants per px of smear, and their most */
  shutter: 0.75,
  pxPerSample: 7,
  maxSamples: 12,
  /** a smear under this many px is no blur */
  minSmear: 2,
};

const r2 = (n: number) => Math.round(n * 100) / 100;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const clamp01 = (v: number) => clamp(v, 0, 1);

/** The part of the image the card shows at rest (image px): the frame's aspect, covering it, around the person. */
export function coverCrop(
  iw: number,
  ih: number,
  W: number,
  H: number,
  m?: Pick<StillMatteRef, "person" | "faces">,
): Rect {
  const k = Math.max(W / iw, H / ih);
  const cw = W / k;
  const ch = H / k;
  const face = m?.faces.length ? [...m.faces].sort((a, b) => b[2] * b[3] - a[2] * a[3])[0] : undefined;
  const p = m?.person ?? undefined;
  const cx = face ? face[0] + face[2] / 2 : p ? p[0] + p[2] / 2 : iw / 2;
  // the face a little above the middle; without one, the person's top part
  const fy = face ? face[1] + face[3] / 2 : p ? p[1] + 0.3 * p[3] : ih / 2;
  return {
    x: clamp(cx - cw / 2, 0, iw - cw),
    y: clamp(fy - 0.4 * ch, 0, ih - ch),
    w: cw,
    h: ch,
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

/** The camera at one instant: card space → frame, p' = o + (p − o)·s + d (the photo's own s and d with parallax). */
export interface Camera {
  o: [number, number];
  s: number;
  d: [number, number];
  sBg: number;
  dBg: [number, number];
  /** defocus, a Gaussian sigma in frame px */
  sigma: number;
  opacity: number;
}

/** The zoom's centre in card space: origin=, else the face, else the person's top part, else the middle. */
export function cardOrigin(p: PhotoCardProps, crop: Rect, W: number, H: number): [number, number] {
  if (p.zoomOrigin) return [p.zoomOrigin[0] * W, p.zoomOrigin[1] * H];
  const m = p.matte;
  const face = m?.faces.length ? [...m.faces].sort((a, b) => b[2] * b[3] - a[2] * a[3])[0] : undefined;
  if (face) {
    const f = toCard(face, crop, W);
    return [clamp(f.x + f.w / 2, 0.1 * W, 0.9 * W), clamp(f.y + f.h / 2, 0.1 * H, 0.9 * H)];
  }
  if (m?.person) {
    const b = toCard(m.person, crop, W);
    return [clamp(b.x + b.w / 2, 0.1 * W, 0.9 * W), clamp(b.y + 0.3 * b.h, 0.1 * H, 0.9 * H)];
  }
  return [W / 2, H / 2];
}

/** The camera at `t` s into a card `dur` s long. */
export function cameraAt(p: PhotoCardProps, t: number, dur: number, o: [number, number], W: number, H: number): Camera {
  const [z0, z1] = p.push ?? MOVE.zoom;
  const u = dur > 0 ? clamp01(t / dur) : 0;
  const hold = z0 + (z1 - z0) * u;
  const par = clamp(p.parallax ?? 0, 0, 0.9);
  // the drift, kept to what leaves the frame covered at the hold's scale (and the photo's, with parallax)
  const keep = (d: number, s: number, at: number, size: number) => clamp(d, -(size - at) * (s - 1), at * (s - 1));
  const sBgHold = 1 + (hold - 1) * (1 - par);
  let dx = keep((p.drift?.[0] ?? 0) * u * W, Math.min(hold, sBgHold) || 1, o[0], W);
  let dy = keep((p.drift?.[1] ?? 0) * u * H, Math.min(hold, sBgHold) || 1, o[1], H);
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
        wy += MOVE.whipIn * H * e;
        break;
      case "focus":
        sigma = Math.max(sigma, MOVE.focusSigma * H * e);
        fx *= 1 + (MOVE.focusFrom - 1) * e;
        opacity *= clamp01(t / (2 * MOVE.fadeIn));
        break;
      case "cut":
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
        wx -= MOVE.whipOut * W * e;
        break;
      case "focus":
        sigma = Math.max(sigma, MOVE.focusSigma * H * e);
        opacity *= clamp01((dur - t) / (2 * MOVE.fadeOut));
        break;
      case "cut":
        break;
    }
  }
  const s = hold * fx;
  const sBg = 1 + (s - 1) * (1 - par);
  const dBg: [number, number] = [dx * (1 - par) + wx, dy * (1 - par) + wy];
  dx += wx;
  dy += wy;
  return { o, s, d: [dx, dy], sBg, dBg, sigma, opacity };
}

const mapX = (c: Camera, x: number, bg = false) => c.o[0] + (x - c.o[0]) * (bg ? c.sBg : c.s) + (bg ? c.dBg : c.d)[0];
const mapY = (c: Camera, y: number, bg = false) => c.o[1] + (y - c.o[1]) * (bg ? c.sBg : c.s) + (bg ? c.dBg : c.d)[1];
const mapRect = (c: Camera, r: Rect, bg = false): Rect => {
  const x = mapX(c, r.x, bg);
  const y = mapY(c, r.y, bg);
  return { x, y, w: mapX(c, r.x + r.w, bg) - x, h: mapY(c, r.y + r.h, bg) - y };
};

/** How far the card's corners and centre move between two instants, px (the larger of the two planes). */
function travel(a: Camera, b: Camera, W: number, H: number): number {
  let most = 0;
  for (const [x, y] of [
    [0, 0],
    [W, 0],
    [0, H],
    [W, H],
    [W / 2, H / 2],
  ])
    for (const bg of [false, true])
      most = Math.max(most, Math.hypot(mapX(a, x, bg) - mapX(b, x, bg), mapY(a, y, bg) - mapY(b, y, bg)));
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
}
const laid = new WeakMap<LayerEntry, Laid>();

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
  const crop = coverCrop(info.width, info.height, W, H, p.matte);
  const origin = cardOrigin(p, crop, W, H);
  const dur = (entry.endMs - entry.startMs) / 1000;
  // what the camera shows all through the hold (the entrance and exit are too quick to read the lines in)
  const view = (t: number): Rect => {
    const cam = cameraAt({ ...p, in: "cut", out: "cut" }, t, dur, origin, W, H);
    const x0 = (0 - cam.d[0] - cam.o[0]) / cam.s + cam.o[0];
    const y0 = (0 - cam.d[1] - cam.o[1]) / cam.s + cam.o[1];
    return { x: x0, y: y0, w: W / cam.s, h: H / cam.s };
  };
  const a = view(MOVE.inS);
  const b = view(Math.max(MOVE.inS, dur - MOVE.outS));
  const vx0 = Math.max(a.x, b.x, 0);
  const vy0 = Math.max(a.y, b.y, 0);
  const visible = {
    x: vx0,
    y: vy0,
    w: Math.min(a.x + a.w, b.x + b.w, W) - vx0,
    h: Math.min(a.y + a.h, b.y + b.h, H) - vy0,
  };
  const g = p.grid;
  const cov: CardCoverage | undefined = g
    ? { w: g.w, h: g.h, cell: g.cell, px: new Uint8Array(Buffer.from(g.px, "base64")) }
    : undefined;
  const m = p.matte;
  const face = m?.faces.length ? [...m.faces].sort((x, y) => y[2] * y[3] - x[2] * x[3])[0] : undefined;
  const behind = p.lines.map((_, i) => !!cov && p.backLines.includes(i));
  const layout = layoutCard(p.shaped, behind, cov, {
    W,
    H,
    visible,
    face: face && toCard(face, crop, W),
    person: m?.person ? toCard(m.person, crop, W) : undefined,
    nudge: p.nudge,
  });
  const out = { crop, origin, layout };
  laid.set(entry, out);
  if (process.env.STUDIO_TYPE_DEBUG)
    console.error(
      `photo-card ${(entry.startMs / 1000).toFixed(2)}s: cap ${layout.capH.toFixed(0)}${layout.fallback ? " (fallback)" : ""}` +
        layout.report
          .map(
            (r) =>
              `\n  ${r.text}: ${r.behind ? "behind" : "front"} ${Math.round(r.hidden * 100)}% letters ${r.letters.join(" ") || "none"}`,
          )
          .join(""),
    );
  return out;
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
  const cam = (at: number) => cameraAt(p, at, dur, L.origin, W, H);
  const now = cam(t);
  if (now.opacity <= 0) return [];

  // the shutter: the card at N instants across it when it moves far enough for a smear
  const half = (MOVE.shutter / c.fps) * 0.5;
  const smear = p.blur === false ? 0 : travel(cam(t - half), cam(t + half), W, H);
  const n = smear < MOVE.minSmear ? 1 : clamp(Math.ceil(smear / MOVE.pxPerSample) + 1, 2, MOVE.maxSamples);
  const instants = n === 1 ? [t] : Array.from({ length: n }, (_, k) => t - half + (2 * half * k) / (n - 1));
  // each instant blurred by its share of the smear (a box of that width: sigma = w / √12), so the copies join
  const share = n > 1 ? smear / (n - 1) / Math.sqrt(12) : 0;
  const outer: OpLayer[] =
    now.opacity < 1 ? [{ id: `card-${where.layer}-${where.entry}`, opacity: r3(now.opacity) }] : [];
  const ops: Op[] = [];
  instants.forEach((at, k) => {
    const cm = cam(at);
    const layers: OpLayer[] = [
      ...outer,
      ...(n > 1 ? [{ id: `card-${where.layer}-${where.entry}-s${k}`, opacity: r3(1 / (k + 1)) }] : []),
    ];
    ops.push(...instantOps(cm, Math.hypot(share, cm.sigma), layers));
  });
  return ops;

  function instantOps(cm: Camera, sigma: number, layers: OpLayer[]): Op[] {
    const frame: Rect = { x: 0, y: 0, w: W, h: H };
    const blur: Effect[] = sigma > 0.3 ? [{ type: "blur", sigmaX: r2(sigma), sigmaY: r2(sigma), stage: "layer" }] : [];
    const picture = (dst: Rect): DrawOp => ({
      z: where.z,
      layer: where.layer,
      component: "photo-card",
      entry: where.entry,
      src: p.src,
      srcTimeMs: 0,
      srcFrame: 0,
      alpha: !!info.alpha,
      crop: round(L!.crop),
      dst: round(dst),
      cornerRadius: { rx: 0, ry: 0 },
      opacity: 1,
      effects: blur,
      still: true,
      ...(layers.length ? { layers } : {}),
    });
    const bg = picture(mapRect(cm, frame, true));
    const text = (line: PlacedLine, i: number): TextOp => {
      const s = p.shaped![i];
      const size = line.size * cm.s;
      const inked = s.glyphs.map((g, k) => (g.ink ? k : -1)).filter((k) => k >= 0);
      return {
        kind: "text",
        ...where,
        component: "photo-card",
        font: CARD_FONT.file,
        size: r2(size),
        color: p.color ?? CARD_COLOR,
        ...(p.stroke ? { stroke: { color: p.stroke, width: r2(STROKE_EM * size) } } : {}),
        ...(p.shadow !== "off"
          ? {
              shadow: {
                color: p.shadow ?? SHADOW.color,
                sigma: r2(SHADOW.sigmaEm * size),
                dy: r2(SHADOW.dyEm * size),
              },
            }
          : {}),
        glyphs: inked.map((k) => s.glyphs[k].id),
        xs: inked.map((k) => r2(mapX(cm, line.xs[k]))),
        y: r2(mapY(cm, line.baseline)),
        opacity: 1,
        ...(sigma > 0.3 ? { blur: [r2(sigma), r2(sigma)] as [number, number] } : {}),
        ...(layers.length ? { layers } : {}),
      };
    };
    const lines = L!.layout.lines.map((line, i) => ({ line, op: text(line, i) }));
    const back = lines.filter((l) => l.line.behind).map((l) => l.op);
    const front = lines.filter((l) => !l.line.behind).map((l) => l.op);
    const m = p.matte;
    // the person over the lines behind (or over the photo, when it moves apart from them)
    const person: OccluderOp[] = [];
    if (m && (back.length || (p.parallax ?? 0) > 0)) {
      const { kind: _k, ...pic } = picture(mapRect(cm, frame));
      const kx = m.size[0] / info.width;
      const ky = m.size[1] / info.height;
      const cr = L!.crop;
      person.push({
        ...pic,
        kind: "occluder",
        matte: {
          name: "person",
          src: m.src,
          srcTimeMs: 0,
          crop: round({ x: cr.x * kx, y: cr.y * ky, w: cr.w * kx, h: cr.h * ky }),
          still: true,
        },
      });
    }
    return [bg, ...back, ...person, ...front];
  }
}

const round = (r: Rect): Rect => ({ x: r3(r.x), y: r3(r.y), w: r3(r.w), h: r3(r.h) });
