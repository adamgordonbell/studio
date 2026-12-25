/** client-wheel-zoom.test.ts — how far one wheel event zooms a lane. */
import { expect, it } from "vitest";
import { zoomFactor } from "../client/wheel-zoom.js";

it("a pinch zooms faster per px than a scroll, and the same way", () => {
  const pinch = zoomFactor({ deltaY: -5, ctrlKey: true }), scroll = zoomFactor({ deltaY: -5, ctrlKey: false });
  expect(pinch).toBeGreaterThan(scroll);
  expect(scroll).toBeGreaterThan(1);
});
it("a real wheel with ctrl held keeps the scroll's rate", () => {
  expect(zoomFactor({ deltaY: -240, ctrlKey: true })).toBe(zoomFactor({ deltaY: -240, ctrlKey: false }));
});
