import { describe, expect, it } from "vitest";
import { snapToSeams } from "../src/compiler/seam-snap";
import type { Phrase } from "../src/types/timeline";

const phrase = (actions: unknown[]): Phrase =>
  ({ startMs: 0, anchors: [{ index: 1, startMs: 8500 }], actions }) as unknown as Phrase;

describe("snapToSeams", () => {
  it("pulls a shot that starts just after a seam back onto it", () => {
    const p = phrase([{ verb: "shot", anchor: 1 }]);
    expect(snapToSeams([p], [7820])).toEqual([{ verb: "shot", fromMs: 8500, toMs: 7820 }]);
    expect((p.actions[0] as { padStart?: number }).padStart).toBe(-680);
  });
  it("leaves changes far from any seam, and non-picture verbs, alone", () => {
    const p = phrase([
      { verb: "shot", anchor: 1 },
      { verb: "beat", anchor: 1 },
    ]);
    expect(snapToSeams([p], [5000, 9500])).toEqual([]);
    expect(snapToSeams([phrase([{ verb: "beat", anchor: 1 }])], [8400])).toEqual([]);
  });
  it("pushes a change slightly later onto a seam just after it", () => {
    const p = phrase([{ verb: "active", anchor: 1, padStart: 0 }]);
    snapToSeams([p], [8700]);
    expect((p.actions[0] as { padStart?: number }).padStart).toBe(200);
  });
  it("moves a slide cue with the picture change on its anchor, and leaves a lone slide cue on its word", () => {
    const p = phrase([
      { verb: "slide", anchor: 1, padStart: 0 },
      { verb: "camera", anchor: 1 },
    ]);
    snapToSeams([p], [8200]);
    expect((p.actions[0] as { padStart?: number }).padStart).toBe(-300);
    const lone = phrase([{ verb: "slide", anchor: 1, padStart: 0 }]);
    expect(snapToSeams([lone], [8200])).toEqual([]);
  });
});
