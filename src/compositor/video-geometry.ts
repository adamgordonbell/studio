// The full-frame camera's numbers at a time: the scale on the video layer and the point it scales about. Lifted out
// of src/renderer/components/ContinuousVideo.tsx (computeStyles), which states them as CSS; the draw-list evaluator
// turns them into a rect.

import type { CameraDirective, DepthMove, FaceBounds, ZoomSegment } from "../types/timeline";
import { faceObjectPosition } from "../renderer/face-frame";
import { regionShownAt, type RegionKey } from "../regions/regions";
import { seamPunchAt, zoomPartsAt } from "../zoom";
import { FPS } from "./frames";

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
  /** motion blur per plane this frame (`mblur=`) */
  mblur?: { person: PlaneBlur; room: PlaneBlur; near: PlaneBlur };
}

/** One plane's motion blur over a frame: `zoom`, how much its scale grows across the shutter (a zoom blur about
 *  the camera's origin, renderer/src/zoomblur.rs); `drift`, [x, y] sigmas in px of a 1080-tall frame for how far
 *  it drifts (a directional blur). */
export interface PlaneBlur {
  zoom: number;
  drift: [number, number];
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
  if (aim && faceBounds) {
    if (!origin) [originX, originY] = eyes(faceBounds, coverFrac);
    originY = headroom(originY, faceBounds, scale * rest);
  }
  let depth = zoom?.depth ? cameraDepth(zoom.breath, zoom.depth, zoom.jump * rest) : undefined;
  if (depth && zoom?.depth?.move.mblur && zoomSegments) {
    const prev = zoomPartsAt(timeMs - FRAME_MS, zoomSegments);
    // a frame before the move had no depth: every plane was the flat camera's (its first frame moves the most)
    const flat = prev.breath * prev.jump * rest;
    const before: CameraDepth = prev.depth
      ? cameraDepth(prev.breath, prev.depth, prev.jump * rest)
      : { ...depth, bgScale: flat, nearScale: flat, personShift: [0, 0], bgShift: [0, 0], nearShift: [0, 0] };
    depth = { ...depth, mblur: motionBlur(zoom.depth.move.mblur, zoom, prev, depth, before, rest) };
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
/** How far the hair rises above the face box, as a fraction of its height; and the gap kept above it. Measured
 *  against the person matte's top on two desk takes: 0.53–0.64 (the box's top is mid-forehead). */
const HAIR_ABOVE_FACE = 0.65;
const HEADROOM = 0.02;

/** A move's default origin (percent of the frame): the eyes, from the face bounds. A recording wider than the frame
 *  (`coverFrac`, a 16:9 camera in a 9:16 frame) shows only the part around the face (faceObjectPosition), so the
 *  eyes' x is mapped into that part; its height is the frame's, so y is the recording's. */
function eyes(f: FaceBounds, coverFrac?: number): [number, number] {
  let x = f.x + f.width / 2;
  if (coverFrac && coverFrac < 1) {
    const shift = parseFloat(faceObjectPosition(f, coverFrac)) / 100;
    x = (x - shift * (1 - coverFrac)) / coverFrac;
  }
  return [x * 100, (f.y + f.height * EYES_IN_FACE) * 100];
}

/** The origin (percent) moved up as far as it must so that at `scale` the top of the head stays in the frame. Scaling
 *  about y = o takes the head's top t to o − (o − t)·s; that stays ≥ the headroom m while o ≤ (t·s − m)/(s − 1). A head
 *  already nearer the top than the headroom keeps its place (m = t). */
export function headroom(originY: number, f: FaceBounds, scale: number): number {
  if (scale <= 1.001) return originY;
  const top = f.y - f.height * HAIR_ABOVE_FACE;
  // a head closer to the top than the headroom (or past it) is kept where it is
  const m = Math.min(HEADROOM, Math.max(0, top));
  const most = ((top * scale - m) / (scale - 1)) * 100;
  return Math.max(0, Math.min(originY, most));
}

/** One frame: motion blur is how far each plane travels in it. */
const FRAME_MS = 1000 / FPS;

/** The longest zoom blur a frame gets: a scale growth of 15% across the shutter (on a 1080p frame, a streak of
 *  about 190 px in the corner furthest from the eyes). */
const MAX_ZOOM_BLUR = 0.15;

/** Per plane, the blur of its travel over one frame's shutter (`mblur=1` ≈ a 180° shutter, half the frame). A scale
 *  change is a zoom blur: the scale's growth across the shutter, k/2 × |ln(s1/s0)|, so a plane shrinking (the room
 *  of a punch, parallax 1.5) streaks as one growing does. A drift is a directional blur as long as half its travel.
 *  At rest both are 0; on a punch (ease out) the zoom is strongest on its first frame and fades as it settles. */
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
  const plane = (s1: number, s0: number, d1: [number, number], d0: [number, number]): PlaneBlur => {
    const zoom = s0 > 0 && s1 > 0 ? Math.min(MAX_ZOOM_BLUR, (k / 2) * Math.abs(Math.log(s1 / s0))) : 0;
    const cap = (n: number) => Math.round(Math.min(14, (k / 8) * n) * 100) / 100;
    return {
      zoom: Math.round(zoom * 1e5) / 1e5,
      drift: [cap(Math.abs(d1[0] - d0[0]) * W), cap(Math.abs(d1[1] - d0[1]) * H)],
    };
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
