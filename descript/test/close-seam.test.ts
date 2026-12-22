/** Which seam can be closed (lib/close-seam.ts): the neighbour, and the limit. */
import { describe, expect, it } from "vitest";
import { isClosable, seamBeside, seamToClose } from "../lib/close-seam.js";
import { CLOSE_SEAM_MAX_S } from "../lib/offer.js";

type Taus = Parameters<typeof seamBeside>[0];
const clip = (mediaRefId: string, offset: number, duration: number) => ({ audioSegment: { mediaRefId, offset, duration } });
const taus = (...t: unknown[]) => t as Taus;
const silence = { audioSegment: null };

describe("the seam at a clip's edge", () => {
  it("is where the clip beside it begins or stops playing the same recording", () => {
    const two = taus(clip("r", 10, 2), clip("r", 12.25, 3));
    expect(seamBeside(two, 0, "end")).toEqual({ to: 12.25, gap: 0.25 });
    expect(seamBeside(two, 1, "start")).toEqual({ to: 12, gap: 0.25 });
  });

  it("is none at the ends, across another recording, or across a silence", () => {
    const a = clip("r", 10, 2), b = clip("r", 12.25, 3);
    expect(seamBeside(taus(a, b), 0, "start")).toBeNull();
    expect(seamBeside(taus(a, b), 1, "end")).toBeNull();
    for (const between of [clip("music", 0, 1), silence]) {
      expect(seamBeside(taus(a, between, b), 0, "end")).toBeNull();
      expect(seamBeside(taus(a, between, b), 2, "start")).toBeNull();
      expect(() => seamToClose(taus(a, between, b), 0, "end")).toThrow(/not the same recording/);
    }
  });

  it.each([
    ["contiguous", 12, true],
    ["just inside the limit", 12.499, true],
    ["at the limit", 12 + CLOSE_SEAM_MAX_S, true],
    ["just past it", 12.501, false],
    ["0.8 s, which the command line used to close", 12.8, false],
    ["a reorder", 11, false],
  ])("%s: closable or not", (_, next, ok) => {
    const two = taus(clip("r", 10, 2), clip("r", next, 3));
    expect(isClosable(seamBeside(two, 0, "end")!)).toBe(ok);
    if (ok) expect(seamToClose(two, 0, "end").to).toBe(next);
    else expect(() => seamToClose(two, 0, "end")).toThrow(/wider than a close|later material/);
  });
});
