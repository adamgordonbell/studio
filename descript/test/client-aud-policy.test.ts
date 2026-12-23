/**
 * client-aud-policy.test.ts — the pure audition transport policy (client/aud-policy.ts).
 *
 * The decisions widgets/transport.ts actuates against media.audio — and the contract Part
 * 2's preview player must satisfy against its own engine (same band bounds, same loop).
 * The model: the armed band IS the whole play region; rolls exist only to widen point-ish
 * arms into a band. Small on purpose: each rule as one assert.
 */
import { asComp } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { AUD_ROLL, POINT_EPS, widenPoint, widenSpan, atBound, playFrom, findingListen } from "../client/aud-policy.js";

describe("aud-policy", () => {
  it("widenPoint: a real span arms exactly — even a short filler", () => {
    expect(widenPoint(10, 10.2, 100)).toEqual([10, 10.2]);
    expect(widenPoint(5, 40, 100)).toEqual([5, 40]);
  });

  it("widenPoint: a point-ish span becomes ±AUD_ROLL around its midpoint, clamped", () => {
    expect(widenPoint(20, 20, 100)).toEqual([20 - AUD_ROLL, 20 + AUD_ROLL]);
    expect(widenPoint(20, 20 + POINT_EPS / 2, 100)[1] - widenPoint(20, 20, 100)[0]).toBeCloseTo(2 * AUD_ROLL, 1);
    expect(widenPoint(0.5, 0.5, 100)).toEqual([0, 2]);            // left clamp
    expect(widenPoint(99.5, 99.5, 100)).toEqual([98, 100]);       // right clamp
  });

  it("widenSpan: unconditional — span edges ± AUD_ROLL, clamped (the post-Silence listen)", () => {
    expect(widenSpan(10, 10.3, 100)).toEqual([10 - AUD_ROLL, 10.3 + AUD_ROLL]);
    expect(widenSpan(0.5, 1, 100)).toEqual([0, 1 + AUD_ROLL]);     // left clamp
    expect(widenSpan(98, 99.5, 100)).toEqual([98 - AUD_ROLL, 100]); // right clamp
  });

  it("atBound: loop only with a band armed, else park at the band end", () => {
    expect(atBound(true, true)).toBe("loop");
    expect(atBound(false, true)).toBe("stop");
    expect(atBound(true, false)).toBe("stop");  // loop flag without a band = plain stop
  });

  it("playFrom: resume mid-band; replay from the start at the end (or a stray head)", () => {
    expect(playFrom([asComp(10), asComp(20)], asComp(14), false)).toBe(14);   // paused mid-band → resume
    expect(playFrom([asComp(10), asComp(20)], asComp(20), false)).toBe(10);   // at the end → replay
    expect(playFrom([asComp(10), asComp(20)], asComp(14), true)).toBe(10);    // stoppedAtEnd → replay
    expect(playFrom([asComp(10), asComp(20)], asComp(3), false)).toBe(10);    // stray head outside → band start
  });
});

describe("findingListen", () => {
  it("a real stretch is its own band, once", () => {
    expect(findingListen(10, 12)).toEqual({ end: 12, widen: false, loop: false });
  });
  it("a point, a short finding and a silence get context and loop", () => {
    expect(findingListen(10, undefined)).toEqual({ end: null, widen: true, loop: true });
    expect(findingListen(10, 10.01)).toEqual({ end: null, widen: true, loop: true });
    expect(findingListen(10, 10.5)).toEqual({ end: 10.5, widen: true, loop: true });
    expect(findingListen(10, 14, "tau-silence")).toEqual({ end: 14, widen: true, loop: true });
  });
});
