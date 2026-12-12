// The full-frame camera's numbers at a time: the scale on the video layer and the point it scales about. Lifted out
// of src/renderer/components/ContinuousVideo.tsx (computeStyles), which states them as CSS; the draw-list evaluator
// turns them into a rect.

import type { CameraDirective, FaceBounds, ZoomSegment } from "../types/timeline";
import { faceObjectPosition } from "../renderer/face-frame";
import { regionShownAt, type RegionKey } from "../regions/regions";
import { scaleAt, seamPunchAt } from "../zoom";

export interface FullFrameCamera {
  /** the script's zoom (breathing, pushes, jumps) × the camera directive's zoom × the seam punch */
  scale: number;
  /** transform-origin, percent of the frame */
  originX: number;
  originY: number;
  /** object-position for a recording wider than the frame (coverFrac): the part shown is the part around the
   *  face. Undefined: the picture's middle. */
  objectPosition?: string;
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
  const scale = !yields && zoomSegments && zoomSegments.length > 0 ? scaleAt(timeMs, zoomSegments) : 1;
  const cameraZoom = camera?.zoom ?? 1;
  const originStr = camera?.origin ?? "center 40%";
  const parts = originStr.replace(/%/g, "").split(/\s+/);
  const originX = parts[0] === "center" ? 50 : parseFloat(parts[0]);
  const originY = parts.length > 1 ? (parts[1] === "center" ? 50 : parseFloat(parts[1])) : 40;
  const coverFrac = props.coverFrac as number | undefined;
  return {
    scale: scale * cameraZoom * seamPunchAt(timeMs, props.seamsMs as number[] | undefined, seamPunch),
    originX,
    originY,
    ...(coverFrac ? { objectPosition: faceObjectPosition(props.faceBounds as FaceBounds | undefined, coverFrac) } : {}),
  };
}
