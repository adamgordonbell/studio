/**
 * Motion blur for the moving transitions (src/renderer/motion-blur.tsx): the blur amount follows how
 * far an element moves during the frame, and a still element gets no filter at all.
 */
import { describe, it, expect } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { blurSigma, velocityAt, useMotionBlur, SHUTTER_ANGLE, STILL } from "../src/renderer/motion-blur";

describe("blurSigma", () => {
  it("is zero at rest and for a movement too small to see", () => {
    expect(blurSigma(0)).toBe(0);
    expect(blurSigma(1)).toBe(0);
    expect(blurSigma(-1)).toBe(0);
  });

  it("scales with the distance moved, over the shutter's share of the frame, as a box blur's σ", () => {
    const smear = 400 * (SHUTTER_ANGLE / 360);
    expect(blurSigma(400)).toBeCloseTo(smear / Math.sqrt(12), 6);
    expect(blurSigma(-400)).toBe(blurSigma(400));
    expect(blurSigma(800)).toBeCloseTo(2 * blurSigma(400), 6);
  });

  it("a wider shutter blurs more; a closed one not at all", () => {
    expect(blurSigma(400, 360)).toBeGreaterThan(blurSigma(400, 180));
    expect(blurSigma(400, 0)).toBe(0);
  });
});

describe("velocityAt", () => {
  const eased = (f: number): number => Math.min(1, Math.max(0, f / 10)) * 1920;

  it("is the movement across the frame, centred on it", () => {
    expect(velocityAt((f) => 3 * f, 7)).toBeCloseTo(3, 9);
    expect(velocityAt(eased, 5)).toBeCloseTo(192, 9);
  });

  it("is zero before the move starts and after it ends, so those frames stay sharp", () => {
    expect(velocityAt(eased, -1)).toBe(0);
    expect(velocityAt(eased, 11)).toBe(0);
    expect(velocityAt(eased, 100)).toBe(0);
  });

  it("is halved on the first and last moving frames, which only move for half the frame", () => {
    expect(velocityAt(eased, 0)).toBeCloseTo(96, 9);
    expect(velocityAt(eased, 10)).toBeCloseTo(96, 9);
  });
});

describe("useMotionBlur", () => {
  const Probe: React.FC<{ dx: number; dy: number; enabled?: boolean }> = ({ dx, dy, enabled }) => {
    const blur = useMotionBlur({ dx, dy }, enabled);
    return React.createElement("div", { style: blur.style }, blur.defs);
  };
  const render = (props: { dx: number; dy: number; enabled?: boolean }): string =>
    renderToStaticMarkup(React.createElement(Probe, props));

  it("renders nothing extra for a still element: no filter, no svg", () => {
    const html = render(STILL);
    expect(html).toBe("<div></div>");
  });

  it("blurs along the axis of motion only", () => {
    const html = render({ dx: 400, dy: 0 });
    const sigma = blurSigma(400).toFixed(2);
    expect(html).toMatch(/style="filter:url\(#mb[A-Za-z0-9]+\)"/);
    expect(html).toContain(`<feGaussianBlur stdDeviation="${sigma} 0.00">`);
    expect(render({ dx: 0, dy: 400 })).toContain(`<feGaussianBlur stdDeviation="0.00 ${sigma}">`);
  });

  it("the style references the filter it renders", () => {
    const html = render({ dx: 400, dy: 0 });
    const ref = /filter:url\(#(mb[A-Za-z0-9]+)\)/.exec(html)![1];
    expect(html).toContain(`<filter id="${ref}"`);
  });

  it("is off when disabled, however fast the element moves", () => {
    expect(render({ dx: 400, dy: 400, enabled: false })).toBe("<div></div>");
  });
});
