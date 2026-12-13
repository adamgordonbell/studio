// What lies over the face, frame by frame: for the composition lint's face-covered rule (src/planner/lint.ts).
// Evaluates the frames a graphic is on screen (evaluate.ts, the same draw lists the native render draws), finds the
// face in each picture that shows a recording with face samples (mapped through that picture's crop and box, as
// type.ts blockFaces does), and pairs it with every graphic painted over that picture. A graphic painted under it
// (a shot under the host's PiP), one marked behind the person (masked type, a layer behind the matte), a cutaway
// over the face (an opaque picture or fill over most of the frame: a full chart, a title card's backdrop, a shot)
// and what is painted over it, a graphic itself that size, captions and marks' strokes are not paired.
import type { Composition } from "../types/composition";
import type { FaceBoundsSample } from "../types/timeline";
import { evaluateFrame, FPS, type EvalContext } from "./evaluate";
import { msToFrame } from "./frames";
import type { DrawOp, Op, Rect } from "./types";

/** One graphic over one face at one frame, frame px. */
export interface CoverSample {
  tMs: number;
  /** the graphic's entry in the composition */
  layer: string;
  entry: number;
  component: string;
  face: Rect;
  box: Rect;
}

/** Layers that are the frame's own pictures or not pictures at all: never a graphic over the face. */
const NOT_GRAPHICS = new Set([
  "video",
  "audio",
  "captions",
  "caption",
  "mask",
  "pip",
  "pip-region",
  "deck-over",
  "sfx",
]);

/** A graphic this much of the frame or more is a cutaway: the person is meant to be gone. */
const CUTAWAY_SHARE = 0.85;

/** A graphic fainter than this (fading in or out) is not counted. */
const MIN_OPACITY = 0.3;

const isPicture = (o: Op): o is DrawOp => o.kind === undefined || o.kind === "picture";

/** Where a graphic op is on the frame, unrotated; undefined for what is not a box (captions, marks' strokes). */
export function opBox(o: Op): Rect | undefined {
  if (o.kind === "caption" || o.kind === "stroke" || o.kind === "occluder") return undefined;
  if (o.kind === "text") {
    if (!o.xs.length) return undefined;
    // a run's glyphs: the cap height above the baseline, a little below it (stretched about the stretch's line),
    // and the last glyph's width
    const [k, sy] = o.stretch ?? [1, o.y];
    const top = sy + (o.y - 0.75 * o.size - sy) * k;
    const bottom = sy + (o.y + 0.2 * o.size - sy) * k;
    const x0 = Math.min(...o.xs);
    const x1 = Math.max(...o.xs) + 0.6 * o.size;
    return { x: x0, y: Math.min(top, bottom), w: x1 - x0, h: Math.abs(bottom - top) };
  }
  if (o.kind === undefined || o.kind === "picture" || o.kind === "fill") return o.dst;
  // a drawn shape (a chart's line or area): its points' bounds
  if ("points" in o && Array.isArray(o.points) && o.points.length >= 4) {
    const pts = (o.points as unknown[]).map(Number);
    const xs = pts.filter((_, i) => i % 2 === 0);
    const ys = pts.filter((_, i) => i % 2 === 1);
    const x0 = Math.min(...xs);
    const y0 = Math.min(...ys);
    return { x: x0, y: y0, w: Math.max(...xs) - x0, h: Math.max(...ys) - y0 };
  }
  return undefined;
}

/** An opaque picture or fill over most of the frame: whatever was under it, the face included, is gone. */
function hides(o: Op, W: number, H: number): boolean {
  if (o.kind !== undefined && o.kind !== "picture" && o.kind !== "fill") return false;
  if (o.opacity < 0.5 || (o.kind !== "fill" && o.alpha)) return false;
  return o.dst.w * o.dst.h >= CUTAWAY_SHARE * W * H;
}

function intersect(a: Rect, b: Rect): Rect | undefined {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  return x1 > x0 && y1 > y0 ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : undefined;
}

/** The sample on screen at `tMs` (its take, within 400 ms), biggest face; undefined when none. */
function faceAt(samples: FaceBoundsSample[], tMs: number): FaceBoundsSample["faces"][number] | undefined {
  let best: FaceBoundsSample | undefined;
  for (const s of samples) {
    if (s.keepMs && (tMs < s.keepMs[0] || tMs >= s.keepMs[1])) continue;
    if (!best || Math.abs(s.timeMs - tMs) < Math.abs(best.timeMs - tMs)) best = s;
  }
  if (!best || Math.abs(best.timeMs - tMs) > 400 || !best.faces.length) return undefined;
  return [...best.faces].sort((a, b) => b.width * b.height - a.width * a.height)[0];
}

/** The frames some graphic entry is on, every `step` frames. */
function graphicFrames(composition: Composition, fps: number, step: number): number[] {
  const frames = new Set<number>();
  for (const layer of composition.layers) {
    if (NOT_GRAPHICS.has(layer.name) || layer.continuous) continue;
    for (const e of layer.entries) {
      if (NOT_GRAPHICS.has(e.component)) continue;
      const a = msToFrame(e.startMs, fps);
      const b = msToFrame(e.endMs, fps);
      for (let f = a; f < b; f += step) frames.add(f);
    }
  }
  return [...frames].sort((x, y) => x - y);
}

/**
 * Every graphic over a face, on the frames a graphic is on (every `step` frames). `faces`: face samples in
 * composition time, by the recording's path (the src its pictures play).
 */
export function faceCoverSamples(
  composition: Composition,
  ctx: EvalContext,
  faces: Record<string, FaceBoundsSample[]>,
  step = 3,
): CoverSample[] {
  const fps = ctx.fps ?? FPS;
  const W = composition.width;
  const H = composition.height;
  const frameRect: Rect = { x: 0, y: 0, w: W, h: H };
  const out: CoverSample[] = [];
  for (const n of graphicFrames(composition, fps, step)) {
    const { ops, tMs } = evaluateFrame(composition, n, ctx);
    ops.forEach((pic, i) => {
      if (!isPicture(pic) || pic.still || !faces[pic.src] || pic.opacity < 0.5) return;
      const info = ctx.sources[pic.src];
      const f = faceAt(faces[pic.src], tMs);
      if (!info || !f) return;
      const kx = pic.dst.w / pic.crop.w;
      const ky = pic.dst.h / pic.crop.h;
      const mapped: Rect = {
        x: pic.dst.x + (f.x * info.width - pic.crop.x) * kx,
        y: pic.dst.y + (f.y * info.height - pic.crop.y) * ky,
        w: f.width * info.width * kx,
        h: f.height * info.height * ky,
      };
      // the part of the face the picture shows on the frame; none when its centre is cropped away (a PiP)
      const cx = mapped.x + mapped.w / 2;
      const cy = mapped.y + mapped.h / 2;
      if (cx < pic.dst.x || cx > pic.dst.x + pic.dst.w || cy < pic.dst.y || cy > pic.dst.y + pic.dst.h) return;
      const face = intersect(intersect(mapped, pic.dst) ?? mapped, frameRect);
      if (!face) return;
      for (const o of ops.slice(i + 1)) {
        if (o.kind !== "occluder" && o.behind?.length) continue;
        // a cutaway (a full-frame chart, a title card's backdrop, a shot) hides the face: what is over it is not
        if (hides(o, W, H)) break;
        if (NOT_GRAPHICS.has(o.layer) || NOT_GRAPHICS.has(o.component)) continue;
        if (isPicture(o) && faces[o.src]) continue; // the recording again (a PiP of it): not a graphic
        if ("opacity" in o && o.opacity < MIN_OPACITY) continue;
        const box = opBox(o);
        if (!box || box.w * box.h >= CUTAWAY_SHARE * W * H) continue;
        if (!intersect(box, face)) continue;
        out.push({ tMs, layer: o.layer, entry: o.entry, component: o.component, face, box });
      }
    });
  }
  return out;
}
