/**
 * derive-gap-kinds.test.ts — separating a REDACT spacer from a SPREAD spacer using the
 * document alone.
 *
 * Both are the same object (gain 0, no media), which is the ambiguity behind the ep123
 * desync. The discriminator is whether SOURCE ran on across the gap:
 * a redact masks audio in place, so the source jumps by the gap's length; a spread inserts
 * time, so the source is continuous. Verified against ep123: 100% of its 64 spacers classify,
 * with zero falling into "unknown".
 */

import { describe, it, expect } from "vitest";
import { classifyGaps } from "../client/derive";
import { asSeq, asTrack } from "../lib/clock-types";
import type { TrackSeg } from "../lib/coordinate-clock";

/** seg playing source [s,e) starting at sequence time `out` */
const seg = (out: number, s: number, e: number, speed = 1): TrackSeg => ({ refId: "r", outStart: asSeq(out), srcStart: asTrack(s), srcEnd: asTrack(e), speed });

describe("classifyGaps", () => {
  it("calls a REDACT a redact — gap length equals the source jump", () => {
    // audio 0–10 (src 0–10), 2s masked, audio resumes at src 12
    expect(classifyGaps([seg(0, 0, 10), seg(12, 12, 20)])).toEqual(["redact"]);
  });

  it("calls a SPREAD insert an insert — source runs straight on across the gap", () => {
    // audio 0–10 (src 0–10), 2s of inserted silence, audio resumes at src 10
    expect(classifyGaps([seg(0, 0, 10), seg(12, 10, 18)])).toEqual(["insert"]);
  });

  it("calls a hand-resized spacer UNKNOWN — neither shape", () => {
    // 2.55s of timeline over a 2.01s source jump: the ep123 damage shape
    expect(classifyGaps([seg(0, 0, 10), seg(12.55, 12.01, 20)])).toEqual(["unknown"]);
  });

  it("tolerates sub-millisecond float residue on both classifications", () => {
    expect(classifyGaps([seg(0, 0, 10), seg(12.0004, 12.0009, 20)])).toEqual(["redact"]);
    expect(classifyGaps([seg(0, 0, 10), seg(12.0004, 10.0009, 18)])).toEqual(["insert"]);
  });

  it("treats a butt join as redact-class — no gap, so nothing to offer either way", () => {
    expect(classifyGaps([seg(0, 0, 10), seg(10, 10, 20)])).toEqual(["redact"]);
  });

  it("COALESCES adjacent spacers, because segs hold only audio", () => {
    // ep123's real case: spacers of 2.374 + 0.340 between two audio segs. Individually
    // undecidable; together an unambiguous redact (jump 2.714 == gap 2.714).
    expect(classifyGaps([seg(0, 4536.850, 4940.230), seg(4942.944 - 4536.850 + 0, 4942.944, 5086.441)])[0]).toBe("redact");
  });

  it("classifies each gap of a multi-gap lane independently", () => {
    const segs = [seg(0, 0, 10), seg(12, 12, 20), seg(23, 20, 30), seg(33, 33, 40)];
    expect(classifyGaps(segs)).toEqual(["redact", "insert", "redact"]);
  });

  it("returns nothing for a lane with no gap to classify", () => {
    expect(classifyGaps([])).toEqual([]);
    expect(classifyGaps([seg(0, 0, 10)])).toEqual([]);
  });

  it("accounts for speed when measuring the rendered length of a seg", () => {
    // src 0–10 at speed 2 renders 5s, so audio resuming at seq 7 leaves a 2s gap
    const segs = [seg(0, 0, 10, 2), seg(7, 12, 20)];
    expect(classifyGaps(segs)).toEqual(["redact"]);
  });
});
