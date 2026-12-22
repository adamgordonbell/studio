import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { ARMED_MS, twoPress } from "../lib/fst/two-press.js";

describe("twoPress", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("the second press of the same thing does it; one of another thing arms that instead", () => {
    const fire = vi.fn(), drawn = vi.fn(), p = twoPress(drawn);
    p.press("a", fire);
    expect([p.isArmed("a"), fire.mock.calls.length]).toEqual([true, 0]);
    p.press("b", fire);
    expect([p.isArmed("a"), p.isArmed("b"), fire.mock.calls.length]).toEqual([false, true, 0]);
    p.press("b", fire);
    expect([p.isArmed("b"), fire.mock.calls.length, drawn.mock.calls.length]).toEqual([false, 1, 3]);
  });

  it("waiting disarms it and draws; so does an offer that changed underneath", () => {
    const fire = vi.fn(), drawn = vi.fn(), p = twoPress(drawn);
    p.press("a:3", fire);
    vi.advanceTimersByTime(ARMED_MS);
    expect([p.isArmed("a:3"), drawn.mock.calls.length]).toEqual([false, 2]);
    p.press("a:3", fire);
    p.keep("a:3");
    expect(p.isArmed("a:3")).toBe(true);
    p.keep("a:2");
    expect(p.isArmed("a:3")).toBe(false);
    vi.advanceTimersByTime(ARMED_MS);
    expect([fire.mock.calls.length, drawn.mock.calls.length], "a disarmed press leaves no timer behind").toEqual([0, 3]);
  });
});
