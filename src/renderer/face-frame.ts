import type { FaceBounds } from "../types/timeline";

/**
 * Compute `object-position` CSS to center a face in a cropped container.
 *
 * With `object-fit: cover` in a tall narrow container, the video overflows
 * horizontally. `object-position: X%` controls the horizontal crop point.
 *
 * targetX is where in the container the face goes (0.5 = its middle).
 *
 * Math:
 *   faceCX = bounds.x + bounds.width / 2
 *   opx = (faceCX - targetX * containerWidthFrac) / (1 - containerWidthFrac)
 *   clamped to [0, 1]
 */
export function faceObjectPosition(
  faceBounds: FaceBounds | undefined,
  containerWidthFrac: number,
  targetX = 0.5,
): string {
  if (!faceBounds) return "50% 50%";

  const faceCX = faceBounds.x + faceBounds.width / 2;
  const raw = (faceCX - targetX * containerWidthFrac) / (1 - containerWidthFrac);
  const clamped = Math.max(0, Math.min(1, raw));
  return `${(clamped * 100).toFixed(1)}% 50%`;
}

/**
 * Where to put the face across a side-split video: the middle of the part not covered at its inner
 * edge. side is the video's side of the frame; covered and width are fractions of the frame.
 */
export function faceTargetX(side: "left" | "right", widthFrac: number, coveredFrac = 0): number {
  const covered = Math.max(0, Math.min(coveredFrac, widthFrac * 0.9));
  const clearMid = covered + (widthFrac - covered) / 2; // from the inner edge
  return side === "right" ? clearMid / widthFrac : 1 - clearMid / widthFrac;
}

/**
 * Compute `object-position` CSS to center a face in a vertically cropped container.
 *
 * With `object-fit: cover` in a short wide container, the video overflows
 * vertically. `object-position: 50% Y%` controls the vertical crop point.
 */
export function faceObjectPositionStack(faceBounds: FaceBounds | undefined, containerHeightFrac: number): string {
  if (!faceBounds) return "50% 40%";

  const faceCY = faceBounds.y + faceBounds.height / 2;
  const raw = (faceCY - containerHeightFrac / 2) / (1 - containerHeightFrac);
  const clamped = Math.max(0, Math.min(1, raw));
  return `50% ${(clamped * 100).toFixed(1)}%`;
}
