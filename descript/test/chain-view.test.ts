/** chain-view.test.ts — the chain page's view and colour arithmetic (client/chain/view.ts). */
import { describe, it, expect } from "vitest";
import { clampView, paletteLut, scaleAmp, viewToShow, zoomView } from "../client/chain/view.js";

describe("the stretch on screen", () => {
  it("stays inside the recording and never closes to nothing", () => {
    expect(clampView(-5, 5, 100)).toEqual([0, 10]);
    expect(clampView(95, 105, 100)).toEqual([90, 100]);
    expect(clampView(10, 10.1, 100)).toEqual([10, 10.4]);
    expect(clampView(0, 500, 100)).toEqual([0, 100]);
  });
  it("zooms about the playhead, or the near end when it is off screen", () => {
    expect(zoomView([10, 20], 0.5, 12)).toEqual([11, 16]);
    expect(zoomView([10, 20], 0.5, 99)).toEqual([15, 20]);
  });
  it("moves only when the playhead would leave, and slides with it when followed", () => {
    expect(viewToShow([0, 10], 5, false)).toBeNull();
    expect(viewToShow([0, 10], 9.8, false)).toEqual([expect.closeTo(3.8), expect.closeTo(13.8)]);
    expect(viewToShow([10, 20], 9, false)).toEqual([5, 15]);
    expect(viewToShow([0, 10], 5, true)).toEqual([1.5, 11.5]);
    expect(viewToShow([1.5, 11.5], 5, true)).toBeNull();
    expect(viewToShow([0, 10], 1, true), "nothing before the start").toBeNull();
  });
});

it("scaleAmp: as it is, or on a dB scale with a floor and the sign kept", () => {
  expect(scaleAmp(-0.5, "peak")).toBe(-0.5);
  expect([scaleAmp(1, "db"), scaleAmp(-1, "db"), scaleAmp(0, "db"), scaleAmp(1e-4, "db")]).toEqual([1, -1, 0, 0]);
  expect(scaleAmp(10 ** (-36 / 20), "db")).toBeCloseTo(0.5);
});
it("paletteLut: black below one point, white above the other, the stops between", () => {
  const lut = paletteLut([[0, 0, 0], [100, 0, 0], [200, 200, 200]], 50, 150);
  const at = (v: number) => [...lut.slice(v * 3, v * 3 + 3)];
  expect([at(0), at(50), at(100), at(150), at(255)]).toEqual([[0, 0, 0], [0, 0, 0], [100, 0, 0], [200, 200, 200], [200, 200, 200]]);
});
