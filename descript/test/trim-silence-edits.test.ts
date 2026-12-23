import { asRef } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import { trimEditsToStoreEdits } from "../lib/audio/trim-silence-edits.js";
import type { Tau, TauEdit } from "../lib/types.js";

function makeTau(id: string, mediaRefId: string, offset: number, duration: number, extra?: { gain?: number; speed?: number }): Tau {
  return {
    id,
    text: { string: "hello\n", attributes: [] },
    audioSegment: {
      mediaRefId,
      offset: asRef(offset),
      duration,
      gain: extra?.gain ?? 1,
      speed: extra?.speed ?? 1,
    },
  };
}

describe("trimEditsToStoreEdits", () => {
  const taus: Tau[] = [
    makeTau("tau-0", "ref-a", 0, 5),
    makeTau("tau-1", "ref-a", 5, 10, { gain: 0.8, speed: 1.5 }),
    makeTau("tau-2", "ref-b", 0, 8),
  ];

  it("converts a remove edit to replaceTau with empty newTaus", () => {
    const edits: TauEdit[] = [{ type: "remove", tauIndex: 0 }];
    const result = trimEditsToStoreEdits(edits, taus);

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      type: "replaceTau",
      tauId: "tau-0",
      newTaus: [],
    });
  });

  it("converts a shrink edit to replaceTau with single newTau", () => {
    const edits: TauEdit[] = [
      { type: "shrink", tauIndex: 1, newOffset: asRef(6), newDuration: 8 },
    ];
    const result = trimEditsToStoreEdits(edits, taus);

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      type: "replaceTau",
      tauId: "tau-1",
      newTaus: [
        {
          mediaRefId: "ref-a",
          offset: 6,
          duration: 8,
          gain: 0.8,
          speed: 1.5,
          suppressAutoMerge: true,
          effects: undefined,
        },
      ],
    });
  });

  it("converts a split edit to replaceTau with multiple newTaus", () => {
    const edits: TauEdit[] = [
      {
        type: "split",
        tauIndex: 2,
        keeps: [
          { offset: asRef(0), duration: 3 },
          { offset: asRef(5), duration: 3 },
        ],
      },
    ];
    const result = trimEditsToStoreEdits(edits, taus);

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      type: "replaceTau",
      tauId: "tau-2",
      newTaus: [
        { mediaRefId: "ref-b", offset: 0, duration: 3, gain: 1, speed: 1, suppressAutoMerge: true, effects: undefined },
        { mediaRefId: "ref-b", offset: 5, duration: 3, gain: 1, speed: 1, suppressAutoMerge: true, effects: undefined },
      ],
    });
  });

  it("omits text on all specs", () => {
    const edits: TauEdit[] = [
      { type: "shrink", tauIndex: 0, newOffset: asRef(1), newDuration: 3 },
    ];
    const result = trimEditsToStoreEdits(edits, taus);

    const spec = (result[0] as { type: "replaceTau"; newTaus: { text?: string }[] }).newTaus[0];
    expect(spec.text).toBeUndefined();
  });

  it("preserves gain and speed from original tau", () => {
    const edits: TauEdit[] = [
      {
        type: "split",
        tauIndex: 1,
        keeps: [
          { offset: asRef(5), duration: 4 },
          { offset: asRef(11), duration: 4 },
        ],
      },
    ];
    const result = trimEditsToStoreEdits(edits, taus);

    const newTaus = (result[0] as { type: "replaceTau"; newTaus: { gain?: number; speed?: number }[] }).newTaus;
    for (const spec of newTaus) {
      expect(spec.gain).toBe(0.8);
      expect(spec.speed).toBe(1.5);
    }
  });

  it("handles multiple edits in one call", () => {
    const edits: TauEdit[] = [
      { type: "remove", tauIndex: 2 },
      { type: "shrink", tauIndex: 1, newOffset: asRef(6), newDuration: 7 },
      { type: "remove", tauIndex: 0 },
    ];
    const result = trimEditsToStoreEdits(edits, taus);

    expect(result).toHaveLength(3);
    expect(result[0].type).toBe("replaceTau");
    expect(result[1].type).toBe("replaceTau");
    expect(result[2].type).toBe("replaceTau");
    expect((result[0] as { tauId: string }).tauId).toBe("tau-2");
    expect((result[1] as { tauId: string }).tauId).toBe("tau-1");
    expect((result[2] as { tauId: string }).tauId).toBe("tau-0");
  });
});
