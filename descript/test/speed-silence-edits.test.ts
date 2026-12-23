import { asRef } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import { speedEditsToStoreEdits } from "../lib/audio/speed-silence-edits.js";
import type { SpeedEdit } from "../lib/audio/speed-silence.js";
import type { Tau } from "../lib/types.js";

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

describe("speedEditsToStoreEdits", () => {
  const taus: Tau[] = [
    makeTau("tau-0", "ref-a", 0, 10),
    makeTau("tau-1", "ref-a", 10, 8, { gain: 0.7 }),
    makeTau("tau-2", "ref-b", 0, 6),
  ];

  it("converts a speed edit with mixed segments", () => {
    const edits: SpeedEdit[] = [
      {
        tauIndex: 0,
        segments: [
          { offset: asRef(0), duration: 3, speed: 1 },
          { offset: asRef(3), duration: 4, speed: 2 },
          { offset: asRef(7), duration: 3, speed: 1 },
        ],
      },
    ];
    const result = speedEditsToStoreEdits(edits, taus);

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      type: "replaceTau",
      tauId: "tau-0",
      newTaus: [
        { mediaRefId: "ref-a", offset: 0, duration: 3, speed: 1, gain: 1, suppressAutoMerge: true, effects: undefined },
        { mediaRefId: "ref-a", offset: 3, duration: 4, speed: 2, gain: 1, suppressAutoMerge: true, effects: undefined },
        { mediaRefId: "ref-a", offset: 7, duration: 3, speed: 1, gain: 1, suppressAutoMerge: true, effects: undefined },
      ],
    });
  });

  it("preserves gain from original tau", () => {
    const edits: SpeedEdit[] = [
      {
        tauIndex: 1,
        segments: [
          { offset: asRef(10), duration: 5, speed: 1 },
          { offset: asRef(15), duration: 3, speed: 3 },
        ],
      },
    ];
    const result = speedEditsToStoreEdits(edits, taus);

    const newTaus = (result[0] as { type: "replaceTau"; newTaus: { gain?: number }[] }).newTaus;
    for (const spec of newTaus) {
      expect(spec.gain).toBe(0.7);
    }
  });

  it("omits text on all specs", () => {
    const edits: SpeedEdit[] = [
      {
        tauIndex: 0,
        segments: [{ offset: asRef(0), duration: 10, speed: 2 }],
      },
    ];
    const result = speedEditsToStoreEdits(edits, taus);

    const spec = (result[0] as { type: "replaceTau"; newTaus: { text?: string }[] }).newTaus[0];
    expect(spec.text).toBeUndefined();
  });

  it("each segment carries its own speed value", () => {
    const edits: SpeedEdit[] = [
      {
        tauIndex: 2,
        segments: [
          { offset: asRef(0), duration: 2, speed: 1 },
          { offset: asRef(2), duration: 2, speed: 4 },
          { offset: asRef(4), duration: 2, speed: 1 },
        ],
      },
    ];
    const result = speedEditsToStoreEdits(edits, taus);

    const newTaus = (result[0] as { type: "replaceTau"; newTaus: { speed?: number }[] }).newTaus;
    expect(newTaus[0].speed).toBe(1);
    expect(newTaus[1].speed).toBe(4);
    expect(newTaus[2].speed).toBe(1);
  });

  it("handles multiple edits", () => {
    const edits: SpeedEdit[] = [
      {
        tauIndex: 2,
        segments: [
          { offset: asRef(0), duration: 3, speed: 1 },
          { offset: asRef(3), duration: 3, speed: 2 },
        ],
      },
      {
        tauIndex: 0,
        segments: [
          { offset: asRef(0), duration: 5, speed: 1 },
          { offset: asRef(5), duration: 5, speed: 2 },
        ],
      },
    ];
    const result = speedEditsToStoreEdits(edits, taus);

    expect(result).toHaveLength(2);
    expect((result[0] as { tauId: string }).tauId).toBe("tau-2");
    expect((result[1] as { tauId: string }).tauId).toBe("tau-0");
  });
});
