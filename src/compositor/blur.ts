// Motion blur sizing, shared by the Remotion renderer (src/renderer/motion-blur.tsx turns it into an SVG filter)
// and the draw-list evaluator (which hands the sigmas to the backend).

/** Shutter angle: the part of a frame interval the smear covers (180° is a film camera's half-frame). */
export const SHUTTER_ANGLE = 90;
/** A smear shorter than this (px over the exposure) is treated as still: no filter. */
const MIN_SMEAR_PX = 2;

/** Gaussian σ standing in for a box smear of `pxPerFrame × shutter` px (a box of width w has σ = w/√12). */
export function blurSigma(pxPerFrame: number, shutterAngle: number = SHUTTER_ANGLE): number {
  const smear = Math.abs(pxPerFrame) * (shutterAngle / 360);
  return smear < MIN_SMEAR_PX ? 0 : smear / Math.sqrt(12);
}

/** How far a position (px) moves during this frame: the central difference pos(f + ½) − pos(f − ½). */
export function velocityAt(pos: (frame: number) => number, frame: number): number {
  return pos(frame + 0.5) - pos(frame - 0.5);
}

export interface Velocity {
  /** px per frame along x */
  dx: number;
  /** px per frame along y */
  dy: number;
}

export const STILL: Velocity = { dx: 0, dy: 0 };

/**
 * The blur for an element moving `v` px this frame, as the renderer's filter states it: the sigmas rounded to two
 * decimals (the SVG filter's stdDeviation is written with toFixed(2)). Null when still or off.
 */
export function motionBlurSigmas(v: Velocity, enabled = true): { sigmaX: number; sigmaY: number } | null {
  const sx = enabled ? blurSigma(v.dx) : 0;
  const sy = enabled ? blurSigma(v.dy) : 0;
  if (sx === 0 && sy === 0) return null;
  return { sigmaX: Number(sx.toFixed(2)), sigmaY: Number(sy.toFixed(2)) };
}
