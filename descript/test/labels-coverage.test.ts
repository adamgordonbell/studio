/**
 * labels-coverage.test.ts — the truncated-labeling guard.
 *
 * `tile.py`'s `_stitch(tiles, dur)` pads a labeling's tail out to the audio duration with
 * silence, so a well-formed file ALWAYS ends at the track length. That invariant is what
 * makes a short span diagnostic rather than ambiguous: it can only mean the file was built
 * from a truncated transcript or a partial decode, never "the recording ends quietly".
 *
 * The numbers here are ep123's: adam's labeling covered 1200.04s of an 8573.12s recording
 * and every consumer read the missing 86% as "no content" instead of "no data".
 */

import { describe, it, expect } from "vitest";
import { trackLabel } from "../lib/labels";
import { labelCoverage, type TileLabel } from "../lib/labels";
import { coverageSlack, isCoverageShort, COVERAGE_SLACK_S, COVERAGE_SLACK_FRAC } from "../lib/label-coverage";

/** A minimal labeling ending at `end` — only the last tile's end is read. */
const upTo = (end: number): TileLabel[] => [
  trackLabel({ kind: "word", w: "hi", start: 0, end: Math.min(0.5, end) }),
  trackLabel({ kind: "silence", w: "", start: Math.min(0.5, end), end }),
];

const EP123_COVERED = 1200.04;
const EP123_DURATION = 8573.12;

describe("labelCoverage", () => {
  it("flags ep123's truncated labeling", () => {
    const cov = labelCoverage(upTo(EP123_COVERED), EP123_DURATION);
    expect(cov).not.toBeNull();
    expect(cov!.short).toBe(true);
    expect(cov!.coveredTo).toBeCloseTo(EP123_COVERED, 5);
    expect(cov!.duration).toBeCloseTo(EP123_DURATION, 5);
  });

  it("renders hours in the message (a 2h+ episode is not '142:53')", () => {
    const cov = labelCoverage(upTo(EP123_COVERED), EP123_DURATION);
    expect(cov!.message).toBe("labels cover 0–20:00 of 2:22:53");
  });

  it("passes a full-coverage labeling", () => {
    expect(labelCoverage(upTo(EP123_DURATION), EP123_DURATION)!.short).toBe(false);
  });

  it("passes the sub-second mismatch between two encodes of the same asset", () => {
    // the tiler read a WAV a few frames shorter than the duration the doc records
    expect(labelCoverage(upTo(EP123_DURATION - 0.02), EP123_DURATION)!.short).toBe(false);
  });

  it("passes the healthy trailing shortfall that false-fired the client's first threshold", () => {
    // the FST source lane measures against a comp-derived srcExtent, where a good labeling
    // sits ~1.4s short; that observation is why the floor is 15s and not 1s.
    expect(labelCoverage(upTo(EP123_DURATION - 1.4), EP123_DURATION)!.short).toBe(false);
  });

  it("does not trip on a track that ends in a long silence", () => {
    // the whole point of the _stitch invariant: trailing silence is TILED, so it still
    // reaches `duration` and reads as full coverage — no false positive here.
    const trailing: TileLabel[] = [
      trackLabel({ kind: "word", w: "bye", start: 0, end: 10 }),
      trackLabel({ kind: "silence", w: "", start: 10, end: 600 }), // 9m50s of nothing, still covered
    ];
    expect(labelCoverage(trailing, 600)!.short).toBe(false);
  });

  describe("the slack boundary", () => {
    // slack = max(COVERAGE_SLACK_S, duration × COVERAGE_SLACK_FRAC)
    it("takes the absolute slack on a short track", () => {
      const duration = 300; // 300 × 0.01 = 3s, so the 15s floor governs
      expect(labelCoverage(upTo(duration - COVERAGE_SLACK_S + 0.1), duration)!.short).toBe(false);
      expect(labelCoverage(upTo(duration - COVERAGE_SLACK_S - 0.1), duration)!.short).toBe(true);
    });
    it("takes the proportional slack on a long one", () => {
      const slack = EP123_DURATION * COVERAGE_SLACK_FRAC; // ~85.7s, above the 15s floor
      expect(slack).toBeGreaterThan(COVERAGE_SLACK_S);
      expect(labelCoverage(upTo(EP123_DURATION - slack + 1), EP123_DURATION)!.short).toBe(false);
      expect(labelCoverage(upTo(EP123_DURATION - slack - 1), EP123_DURATION)!.short).toBe(true);
    });
  });

  // The client's source-lane warning and these server-side consumers must not drift apart
  // on what "truncated" means — that's why the threshold is one shared module, not two
  // hand-tuned copies. This pins them to the same answer.
  describe("agrees with the shared predicate the client uses", () => {
    it("labelCoverage().short === isCoverageShort() across the boundary", () => {
      for (const covered of [0, 1, EP123_DURATION - 200, EP123_DURATION - 86, EP123_DURATION - 85, EP123_DURATION]) {
        expect(labelCoverage(upTo(covered), EP123_DURATION)!.short).toBe(isCoverageShort(covered, EP123_DURATION));
      }
    });
    it("exposes the client's tuned numbers", () => {
      expect(COVERAGE_SLACK_S).toBe(15);
      expect(COVERAGE_SLACK_FRAC).toBe(0.01);
      expect(coverageSlack(300)).toBe(15); // floor governs
      expect(coverageSlack(EP123_DURATION)).toBeCloseTo(85.73, 2); // proportional governs
    });
    it("isCoverageShort is false on an unknown duration", () => {
      expect(isCoverageShort(100, undefined)).toBe(false);
      expect(isCoverageShort(100, 0)).toBe(false);
    });
  });

  describe("returns null rather than guessing", () => {
    it("with no labeling", () => {
      expect(labelCoverage(null, EP123_DURATION)).toBeNull();
      expect(labelCoverage([], EP123_DURATION)).toBeNull();
    });
    it("with no known duration — an unknown length must not read as a 100% shortfall", () => {
      expect(labelCoverage(upTo(100), undefined)).toBeNull();
      expect(labelCoverage(upTo(100), 0)).toBeNull();
      expect(labelCoverage(upTo(100), null)).toBeNull();
    });
  });
});
