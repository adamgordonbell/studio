/**
 * The kinds of view segment (lib/fst/types.ts) as the compiler holds them: only a stretch of a
 * recording has a source span, and only what plays has a composition span. Each
 * `@ts-expect-error` is the assertion.
 */
import { asComp, asRef } from "../lib/clock-types.js";
import { describe, expect, it } from "vitest";
import { isSourced, keptAt, segRef, type ViewSegment } from "../lib/fst/types.js";
import { keptSeg, removedSeg } from "./view-segments.js";

const jump: ViewSegment = { type: "jump", sourceId: "seq", fromSourceTime: asRef(9), toSourceTime: asRef(3), playable: false };
const silence: ViewSegment = { type: "silence", tauId: "gap", outStart: asComp(0), outEnd: asComp(1), dur: 1, playable: true };
const change: ViewSegment = { type: "source-change", fromSourceId: "seq", toSourceId: "b", playable: false };
const segs = [keptSeg(1, 2, 0), removedSeg(2, 3), removedSeg(3, 90, "collapsed-skip"), silence, jump, change, undefined];

describe("segment kinds", () => {
  it("say what each has", () => {
    expect(segs.map((s) => !!s && isSourced(s))).toEqual([true, true, true, false, false, false, false]);
    expect(segs.map(segRef)).toEqual(["seq", "seq", "seq", null, "seq", null, null]);
  });

  it("a gesture's clip is a clip, or an error that says which segment is not", () => {
    expect(keptAt([silence, keptSeg(1, 2, 1)], 1).tauId).toBe("t1");
    expect(() => keptAt([silence], 0)).toThrow("segment #0 of 1 is not a clip");
    expect(() => keptAt([], 4)).toThrow("segment #4 of 0");
  });

  it("does not compile where the kind is not known", () => {
    const uses = (s: ViewSegment) => {
      // @ts-expect-error a silence has no source span
      const a = s.sourceStart;
      // @ts-expect-error removed material has no composition span
      const b = s.outStart;
      return [a, b, s.playable && s.outStart, isSourced(s) && s.sourceStart, s.type === "kept" && s.tauId];
    };
    expect(uses).toBeTypeOf("function");
  });
});
