import React, { useId } from "react";

/**
 * Motion blur for the moving transitions (camera-switch push/slide, the PiP's entrance and exit, a
 * panel's slide-in). At 30 fps a 300 ms push crosses the frame in ten steps of up to a third of its
 * width, which the eye reads as stepping. A camera would smear each step over its exposure; this
 * stands in for that with a Gaussian along the axis of motion, sized from how far the element moves
 * during the frame. A still element gets no filter at all, so frames outside a transition cost nothing.
 */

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
 * The blur for an element moving `v` px this frame: a style to spread on the element and the SVG
 * filter it references, to render anywhere in the same tree. Both are empty when the element is
 * still or blur is off, so a still frame is rendered exactly as before.
 */
export function useMotionBlur(v: Velocity, enabled = true): { style: React.CSSProperties; defs: React.ReactNode } {
  const id = useId();
  const sx = enabled ? blurSigma(v.dx) : 0;
  const sy = enabled ? blurSigma(v.dy) : 0;
  if (sx === 0 && sy === 0) return { style: {}, defs: null };
  const filterId = `mb${id.replace(/[^a-zA-Z0-9]/g, "")}`;
  return {
    style: { filter: `url(#${filterId})` },
    defs: (
      <svg width={0} height={0} style={{ position: "absolute" }} aria-hidden>
        {/* The region reaches past the element so content moving in from outside it is sampled, not clipped */}
        <filter id={filterId} x="-30%" y="-30%" width="160%" height="160%" colorInterpolationFilters="sRGB">
          <feGaussianBlur stdDeviation={`${sx.toFixed(2)} ${sy.toFixed(2)}`} />
        </filter>
      </svg>
    ),
  };
}
