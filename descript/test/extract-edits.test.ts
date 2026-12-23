import { asRef } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import { makeTau } from "../lib/doc-helpers.js";
import { extractKeepsFromComposition } from "../lib/extract-edits.js";
import { spacerSpec } from "../lib/spacer.js";
import type { ResolvedComposition, Tau } from "../lib/types.js";

const clip = (offset: number, duration: number, more: Partial<Tau> = {}): Tau => ({ ...makeTau({ text: "words ", mediaRefId: "rec", offset: asRef(offset), duration }), ...more });
const spacer = (duration: number): Tau => ({ ...makeTau({ text: " ", duration }), audioSegment: spacerSpec(duration) }) as Tau;
const keeps = (...taus: Tau[]) => extractKeepsFromComposition({ taus } as unknown as ResolvedComposition).map((k) => [k.sourceStartMs, k.sourceEndMs]);

describe("extractKeepsFromComposition", () => {
  it("lists the clips in composition order, contiguous ones as one", () => {
    expect(keeps(clip(20, 2), clip(22, 1), clip(5, 1))).toEqual([[20000, 23000], [5000, 6000]]);
  });

  it("skips a clip that is ignored, and one that is script text only", () => {
    expect(keeps(clip(20, 2), clip(30, 2, { isBlocked: true }), clip(40, 2, { isScriptClip: true }))).toEqual([[20000, 22000]]);
  });

  it("skips a spacer: it plays nothing, and its 0 is not a place in the recording", () => {
    expect(keeps(clip(20, 2), spacer(1.5), clip(30, 2))).toEqual([[20000, 22000], [30000, 32000]]);
  });

  it("keeps a muted clip: its picture still plays", () => {
    const muted = clip(30, 2);
    muted.audioSegment!.gain = 0;
    expect(keeps(clip(20, 2), muted)).toEqual([[20000, 22000], [30000, 32000]]);
  });
});
