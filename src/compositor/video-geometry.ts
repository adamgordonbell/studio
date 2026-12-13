// The full-frame camera's numbers at a time: the scale on the video layer and the point it scales about. Lifted out
// of src/renderer/components/ContinuousVideo.tsx (computeStyles), which states them as CSS; the draw-list evaluator
// turns them into a rect.

import type { CameraDirective, DepthMove, FaceBounds, ZoomSegment } from "../types/timeline";
import { faceObjectPosition } from "../renderer/face-frame";
import { regionShownAt, type RegionKey } from "../regions/regions";
import { seamPunchAt, zoomPartsAt } from "../zoom";

export interface FullFrameCamera {
  /** the script's zoom (breathing, pushes, jumps) × the camera directive's zoom × the seam punch */
  scale: number;
  /** transform-origin, percent of the frame */
  originX: number;
  originY: number;
  /** object-position for a recording wider than the frame (coverFrac): the part shown is the part around the
   *  face. Undefined: the picture's middle. */
  objectPosition?: string;
  /** the slow zoom with depth (docs/parallax.md): the person is drawn at `scale`, the room at `depth.bgScale` */
  depth?: CameraDepth;
}

/** The two planes of a move with depth at one instant. */
export interface CameraDepth {
  /** the room's scale: the slow zoom's part reduced by the parallax, the rest (punch-ins, zoom=, seam) as the person's */
  bgScale: number;
  /** how far each plane has drifted, fractions of the frame's width and height */
  personShift: [number, number];
  bgShift: [number, number];
  /** the near layer's scale and drift (a mic arm in front of the person): as far past the person's as the room's
   *  falls short of it, so `parallax=0.3` moves it 1.3× the person (docs/parallax.md § Near) */
  nearScale: number;
  nearShift: [number, number];
  /** the room's blur now, sigma in px of a 1080-tall frame (0 = sharp) */
  blur: number;
  /** `free=on`: the person's drift is not held back to cover the frame (the matte bounds them) */
  free?: true;
  /** motion blur per plane this frame, [x, y] sigmas in px of a 1080-tall frame (`mblur=`) */
  mblur?: { person: [number, number]; room: [number, number]; near: [number, number] };
}

/** A full-frame video segment's camera at composition time `timeMs`. */
export function fullFrameCamera(
  props: Record<string, unknown>,
  timeMs: number,
  seamPunch: number | undefined,
): FullFrameCamera {
  const zoomSegments = props.zoomSegments as ZoomSegment[] | undefined;
  const camera = props.camera as CameraDirective | undefined;
  // a slide with the camera in its region leaves the zoom to the camera while the region is on screen
  const yields = regionShownAt(props.pipRegionKeys as RegionKey[] | undefined, timeMs);
  const zoom = !yields && zoomSegments && zoomSegments.length > 0 ? zoomPartsAt(timeMs, zoomSegments) : undefined;
  const scale = zoom ? zoom.breath * zoom.jump : 1;
  const cameraZoom = camera?.zoom ?? 1;
  const coverFrac = props.coverFrac as number | undefined;
  const rest = cameraZoom * seamPunchAt(timeMs, props.seamsMs as number[] | undefined, seamPunch);
  const faceBounds = props.faceBounds as FaceBounds | undefined;
  // a named move's framing comes with its zoom segment: it holds past its own camera window (docs/parallax.md § Exits)
  const origin = zoom?.origin ?? (zoom?.aim ? undefined : camera?.origin);
  const aim = zoom?.aim;
  let [originX, originY] = parseOriginPct(origin ?? "center 40%");
  if (aim && faceBounds && !coverFrac) {
    if (!origin) [originX, originY] = eyes(faceBounds);
    originY = headroom(originY, faceBounds, scale * rest);
  }
  let depth = zoom?.depth ? cameraDepth(zoom.breath, zoom.depth, zoom.jump * rest) : undefined;
  if (depth && zoom?.depth?.move.mblur && zoomSegments) {
    const prev = zoomPartsAt(timeMs - FRAME_MS, zoomSegments);
    const before = prev.depth ? cameraDepth(prev.breath, prev.depth, prev.jump * rest) : undefined;
    if (before) depth = { ...depth, mblur: motionBlur(zoom.depth.move.mblur, zoom, prev, depth, before, rest) };
  }
  return {
    ...(depth ? { depth } : {}),
    scale: scale * rest,
    originX,
    originY,
    ...(coverFrac ? { objectPosition: faceObjectPosition(faceBounds, coverFrac) } : {}),
  };
}

/** `center 40%`, `55% 30%` → percent of the frame [x, y]; a value that is not one falls back to the default. */
function parseOriginPct(origin: string): [number, number] {
  const parts = origin.replace(/%/g, "").split(/[\s,]+/);
  const at = (p: string | undefined, d: number) => (p === undefined ? d : p === "center" ? 50 : parseFloat(p));
  const x = at(parts[0], 50);
  const y = at(parts[1], 40);
  return [Number.isFinite(x) ? x : 50, Number.isFinite(y) ? y : 40];
}

/** Where a Vision face box has the eyes, as fractions of its height from the top. */
const EYES_IN_FACE = 0.3;
/** How far the hair rises above the face box, as a fraction of its height; and the gap kept above it. */
const HAIR_ABOVE_FACE = 0.25;
const HEADROOM = 0.02;

/** A move's default origin (percent): the eyes, from the face bounds. */
function eyes(f: FaceBounds): [number, number] {
  return [(f.x + f.width / 2) * 100, (f.y + f.height * EYES_IN_FACE) * 100];
}

/** The origin (percent) moved up as far as it must so that at `scale` the top of the head stays in the frame. Scaling
 *  about y = o takes the head's top t to o − (o − t)·s; that stays ≥ the headroom while o ≤ (t·s − m)/(s − 1). */
export function headroom(originY: number, f: FaceBounds, scale: number): number {
  if (scale <= 1.001) return originY;
  const top = f.y - f.height * HAIR_ABOVE_FACE;
  const most = ((top * scale - HEADROOM) / (scale - 1)) * 100;
  return Math.max(0, Math.min(originY, most));
}

/** One frame at 30 fps: motion blur is how far each plane travels in it. */
const FRAME_MS = 1000 / 30;

/** Per plane, a blur as long as half its travel in one frame (`mblur=1` ≈ a 180° shutter), [x, y] px of a 1080-tall
 *  frame. A scale change moves the frame's edges by half the change × the frame; a drift by the drift. Directional
 *  only: a zoom's blur is radial, and this reads as a little defocus in the middle, which at 8 frames is not seen. */
function motionBlur(
  k: number,
  now: { breath: number; jump: number },
  prev: { breath: number; jump: number },
  d: CameraDepth,
  p: CameraDepth,
  rest: number,
): NonNullable<CameraDepth["mblur"]> {
  const W = 1920;
  const H = 1080;
  const plane = (s1: number, s0: number, d1: [number, number], d0: [number, number]): [number, number] => {
    const z = Math.abs(s1 - s0) * 0.5;
    const cap = (n: number) => Math.round(Math.min(14, (k / 8) * n) * 100) / 100;
    return [cap(z * W + Math.abs(d1[0] - d0[0]) * W), cap(z * H + Math.abs(d1[1] - d0[1]) * H)];
  };
  return {
    person: plane(now.breath * now.jump * rest, prev.breath * prev.jump * rest, d.personShift, p.personShift),
    room: plane(d.bgScale, p.bgScale, d.bgShift, p.bgShift),
    near: plane(d.nearScale, p.nearScale, d.nearShift, p.nearShift),
  };
}

/** The room's plane for a slow zoom at `breath` (the person's), `rest` the zoom both planes share. */
export function cameraDepth(
  breath: number,
  d: { move: DepthMove; progress: number; sinceMs: number },
  rest: number,
): CameraDepth {
  const m = d.move;
  const k = 1 - m.parallax;
  const kn = 1 + m.parallax;
  const t = d.progress;
  const lerp = (a: number, b: number) => a + (b - a) * t;
  const drift = m.drift ?? [0, 0];
  const from = m.from ?? { drift: [0, 0], roomDrift: [0, 0] };
  const person: [number, number] = [lerp(from.drift[0], drift[0]), lerp(from.drift[1], drift[1])];
  const roomTo = m.roomDrift ?? [drift[0] * k, drift[1] * k];
  const dof = m.dof ?? 0;
  const rack = m.rackS ? smooth(Math.min(1, Math.max(0, d.sinceMs / (m.rackS * 1000)))) : 1;
  return {
    // the room by hand (`room=a,b`: a dolly zoom, a pre-zoomed arc), else the parallax's share of the push
    bgScale: (m.room ? lerp(m.room[0], m.room[1]) : 1 + (breath - 1) * k) * rest,
    personShift: person,
    bgShift: [lerp(from.roomDrift[0], roomTo[0]), lerp(from.roomDrift[1], roomTo[1])],
    nearScale: (1 + (breath - 1) * kn) * rest,
    nearShift: [person[0] * kn, person[1] * kn],
    blur: dof * rack,
    ...(m.free ? { free: true as const } : {}),
  };
}

const smooth = (t: number): number => t * t * (3 - 2 * t);
