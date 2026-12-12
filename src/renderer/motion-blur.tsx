import React, { useId } from "react";

/**
 * Motion blur for the moving transitions (camera-switch push/slide, the PiP's entrance and exit, a
 * panel's slide-in). At 30 fps a 300 ms push crosses the frame in ten steps of up to a third of its
 * width, which the eye reads as stepping. A camera would smear each step over its exposure; this
 * stands in for that with a Gaussian along the axis of motion, sized from how far the element moves
 * during the frame. A still element gets no filter at all, so frames outside a transition cost nothing.
 */

// The sizing is pure and lives in src/compositor/blur.ts (shared with the draw-list evaluator).
import { blurSigma, type Velocity } from "../compositor/blur";
export { SHUTTER_ANGLE, STILL, blurSigma, velocityAt, type Velocity } from "../compositor/blur";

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
