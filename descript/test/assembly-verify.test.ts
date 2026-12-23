import type { RefT } from "../lib/clock-types.js";
import { describe, it, expect } from "vitest";
import {
  verifyAssembly,
  intentKey,
  type AssemblyDeviation,
  type AssemblyIntent,
} from "../lib/build/assembly-verify.js";
import { asAudioTime } from "../lib/types.js";
import type { AlignmentWord } from "../lib/types.js";

const w = (word: string, start: number, dur = 0.3): AlignmentWord<RefT> => ({
  word,
  startTime: asAudioTime(start),
  endTime: asAudioTime(start + dur),
});

/** Intent over `words`, with `intended` marking which of them the spans asked for. */
function intent(words: AlignmentWord<RefT>[], intended: AlignmentWord<RefT>[]): AssemblyIntent {
  return {
    words: new Map(words.map((x) => [intentKey(x), x])),
    intended: new Set(intended.map(intentKey)),
  };
}

describe("verifyAssembly", () => {
  const REF = "ref1";
  // Source: "one two three seam four five" — seam at 2.0 is NOT intended.
  const words = [w("one", 0), w("two", 0.5), w("three", 1.0), w("seam", 2.0), w("four", 3.0), w("five", 3.5)];
  const intended = [words[0], words[1], words[2], words[4], words[5]];

  it("all intended play, no deviations → clean", () => {
    // Two taus that skip the seam word entirely.
    const s = verifyAssembly(
      [
        { mediaRefId: REF, t0: 0, t1: 1.5 },
        { mediaRefId: REF, t0: 2.9, t1: 4.0 },
      ],
      new Map([[REF, intent(words, intended)]]),
      [],
    );
    expect(s.intendedPlayed).toBe(5);
    expect(s.intendedTotal).toBe(5);
    expect(s.findings).toEqual([]);
  });

  it("word inside a recorded bridge → intentional bridge", () => {
    const devs: AssemblyDeviation[] = [{ mediaRefId: REF, t0: 1.5, t1: 2.9, kind: "bridge" }];
    const s = verifyAssembly(
      [{ mediaRefId: REF, t0: 0, t1: 4.0 }], // merged tau plays the seam
      new Map([[REF, intent(words, intended)]]),
      devs,
    );
    expect(s.bridgeWords).toBe(1);
    expect(s.echoWords).toBe(0);
    expect(s.findings).toHaveLength(1);
    expect(s.findings[0]).toMatchObject({ word: "seam", kind: "extra", cause: "bridge", intentional: true });
  });

  it("word inside a trail-carry → edge-echo defect", () => {
    const devs: AssemblyDeviation[] = [{ mediaRefId: REF, t0: 1.5, t1: 2.5, kind: "trail-carry" }];
    const s = verifyAssembly(
      [
        { mediaRefId: REF, t0: 0, t1: 2.5 }, // carry rode past the seam word onset
        { mediaRefId: REF, t0: 2.9, t1: 4.0 },
      ],
      new Map([[REF, intent(words, intended)]]),
      devs,
    );
    expect(s.echoWords).toBe(1);
    expect(s.findings[0]).toMatchObject({ word: "seam", cause: "edge-echo", via: "trail-carry", intentional: false });
  });

  it("word inside a refine-loud-cuts region → intentional re-add, not a defect", () => {
    const devs: AssemblyDeviation[] = [{ mediaRefId: REF, t0: 1.5, t1: 2.5, kind: "refine-loud-cuts", side: "end" }];
    const s = verifyAssembly(
      [
        { mediaRefId: REF, t0: 0, t1: 2.5 }, // slide rode past the seam word to a breath
        { mediaRefId: REF, t0: 2.9, t1: 4.0 },
      ],
      new Map([[REF, intent(words, intended)]]),
      devs,
    );
    expect(s.refineWords).toBe(1);
    expect(s.echoWords).toBe(0);
    expect(s.unattributedWords).toBe(0);
    expect(s.findings[0]).toMatchObject({
      word: "seam",
      kind: "extra",
      cause: "refine-loud-cuts",
      via: "refine-loud-cuts",
      refineSide: "end",
      intentional: true,
    });
  });

  it("intended word cut off by a recorded end-trim → edge-trim loss", () => {
    const devs: AssemblyDeviation[] = [{ mediaRefId: REF, t0: 0.9, t1: 1.4, kind: "end-trim" }];
    const s = verifyAssembly(
      [
        { mediaRefId: REF, t0: 0, t1: 0.9 }, // "three" (1.0) no longer plays
        { mediaRefId: REF, t0: 2.9, t1: 4.0 },
      ],
      new Map([[REF, intent(words, intended)]]),
      devs,
    );
    expect(s.trimmedWords).toBe(1);
    expect(s.findings[0]).toMatchObject({ word: "three", kind: "loss", cause: "edge-trim", intentional: false });
  });

  it("deviation with no recorded pass → unattributed", () => {
    const s = verifyAssembly(
      [{ mediaRefId: REF, t0: 0, t1: 4.0 }], // seam plays but nothing recorded
      new Map([[REF, intent(words, intended)]]),
      [],
    );
    expect(s.unattributedWords).toBe(1);
    expect(s.findings[0]).toMatchObject({ word: "seam", kind: "extra", cause: "unattributed" });
  });

  it("fillers are ignored even when they deviate", () => {
    const um = w("um", 2.0);
    const all = [words[0], um, words[4]];
    const s = verifyAssembly(
      [{ mediaRefId: REF, t0: 0, t1: 4.0 }],
      new Map([[REF, intent(all, [words[0], words[4]])]]),
      [],
    );
    expect(s.findings).toEqual([]);
  });
});
