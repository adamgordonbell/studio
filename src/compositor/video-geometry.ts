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
  const originStr = camera?.origin ?? "center 40%";
  const parts = originStr.replace(/%/g, "").split(/\s+/);
  const originX = parts[0] === "center" ? 50 : parseFloat(parts[0]);
  const originY = parts.length > 1 ? (parts[1] === "center" ? 50 : parseFloat(parts[1])) : 40;
  const coverFrac = props.coverFrac as number | undefined;
  const rest = cameraZoom * seamPunchAt(timeMs, props.seamsMs as number[] | undefined, seamPunch);
  const depth = zoom?.depth ? cameraDepth(zoom.breath, zoom.depth, zoom.jump * rest) : undefined;
  return {
    ...(depth ? { depth } : {}),
    scale: scale * rest,
    originX,
    originY,
    ...(coverFrac ? { objectPosition: faceObjectPosition(props.faceBounds as FaceBounds | undefined, coverFrac) } : {}),
  };
}

/** The room's plane for a slow zoom at `breath` (the person's), `rest` the zoom both planes share. */
export function cameraDepth(
  breath: number,
  d: { move: DepthMove; progress: number; sinceMs: number },
  rest: number,
): CameraDepth {
  const k = 1 - d.move.parallax;
  const kn = 1 + d.move.parallax;
  const drift = d.move.drift ?? [0, 0];
  const person: [number, number] = [drift[0] * d.progress, drift[1] * d.progress];
  const dof = d.move.dof ?? 0;
  const rack = d.move.rackS ? smooth(Math.min(1, Math.max(0, d.sinceMs / (d.move.rackS * 1000)))) : 1;
  return {
    bgScale: (1 + (breath - 1) * k) * rest,
    personShift: person,
    bgShift: [person[0] * k, person[1] * k],
    nearScale: (1 + (breath - 1) * kn) * rest,
    nearShift: [person[0] * kn, person[1] * kn],
    blur: dof * rack,
  };
}

const smooth = (t: number): number => t * t * (3 - 2 * t);
