import { describe, it, expect } from "vitest";
import { syncedSourceMs } from "../src/renderer/shot-time";
import { foldShotSyncs } from "../src/compiler/shot-sync";
import type { Phrase } from "../src/types/timeline";

describe("syncedSourceMs: a clip's clock pinned to words", () => {
  const pts = [
    { atMs: 2760, srcMs: 1330 }, // pointer on dev, on "dev"
    { atMs: 3520, srcMs: 3510 }, // staging comes 0.76 s later, the clip needs 2.18 s
  ];
  it("holds the first frame, then plays into the first point at 1x", () => {
    expect(syncedSourceMs(pts, 0)).toBe(0);
    expect(syncedSourceMs(pts, 1000)).toBe(0);
    expect(syncedSourceMs(pts, 2760 - 330)).toBeCloseTo(1000);
    expect(syncedSourceMs(pts, 2760)).toBeCloseTo(1330);
  });
  it("starts the clip late rather than fast-forwarding when the first point comes sooner than the clip can play to it", () => {
    // a seam snap moved the shot 0.95 s earlier than its word; the word wants the clip at 2.0 s
    const snapped = [{ atMs: 950, srcMs: 2000 }];
    expect(syncedSourceMs(snapped, 0)).toBeCloseTo(1050);
    expect(syncedSourceMs(snapped, 500)).toBeCloseTo(1550);
    expect(syncedSourceMs(snapped, 950)).toBeCloseTo(2000);
    expect(syncedSourceMs(snapped, 1950)).toBeCloseTo(3000);
  });
  it("with a point on the shot's first frame, starts there", () => {
    expect(syncedSourceMs([{ atMs: 0, srcMs: 1000 }], 0)).toBe(1000);
    expect(syncedSourceMs([{ atMs: 0, srcMs: 1000 }], 400)).toBeCloseTo(1400);
  });
  it("speeds up a stretch the words leave too little room for, landing exactly on the point", () => {
    expect(syncedSourceMs(pts, 3140)).toBeCloseTo(1330 + 2180 / 2);
    expect(syncedSourceMs(pts, 3520)).toBeCloseTo(3510);
  });
  it("plays on at 1x after the last point", () => {
    expect(syncedSourceMs(pts, 4520)).toBeCloseTo(4510);
  });
});

describe("foldShotSyncs", () => {
  it("folds sync cues into the shot above, relative to its start, and drops them", () => {
    const phrase = {
      startMs: 10000,
      anchors: [
        { index: 1, startMs: 10000 },
        { index: 2, startMs: 12500 },
      ],
      actions: [
        { anchor: 1, verb: "shot", src: "a.mp4" },
        { anchor: 2, verb: "sync", srcMs: 1330 },
      ],
    } as unknown as Phrase;
    foldShotSyncs([phrase]);
    expect(phrase.actions).toEqual([{ anchor: 1, verb: "shot", src: "a.mp4", sync: [{ atMs: 2500, srcMs: 1330 }] }]);
  });
  it("refuses a sync with no shot above it", () => {
    const phrase = {
      startMs: 0,
      anchors: [{ index: 1, startMs: 0 }],
      actions: [{ anchor: 1, verb: "sync", srcMs: 5 }],
    } as unknown as Phrase;
    expect(() => {
      foldShotSyncs([phrase]);
    }).toThrow(/no shot above/);
  });
  it("folds focus cues into the shot above as keys in the shot's own time", () => {
    const phrase = {
      startMs: 10000,
      anchors: [
        { index: 1, startMs: 10000 },
        { index: 2, startMs: 13000 },
      ],
      actions: [
        { anchor: 1, verb: "shot", src: "a.mp4", focus: "4% 50%" },
        { anchor: 2, verb: "focus", focus: "80% 50%" },
      ],
    } as unknown as Phrase;
    foldShotSyncs([phrase]);
    expect(phrase.actions).toEqual([
      { anchor: 1, verb: "shot", src: "a.mp4", focus: "4% 50%", focusKeys: [{ atMs: 3000, focus: "80% 50%" }] },
    ]);
  });
});
