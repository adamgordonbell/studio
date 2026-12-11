import { describe, it, expect } from "vitest";
import { syncSpans, trackSyncRule } from "../lib/lint/rules/track-sync.js";
import { buildTrack } from "../scripts/track-sync-check.js";

/**
 * Fixtures come from the same builder as `scripts/track-sync-check.ts`, so anything
 * asserted here can be reproduced by hand in seconds:
 *
 *   npx tsx scripts/track-sync-check.ts --a 20:insert:2 --b 25:insert:2
 *
 * `insert` = spacer, source continuous across it (what a spread injects; offset drops
 * by its length). `redact` = spacer, source jumps by its length (silence in place;
 * offset unchanged). `cut` = hard cut, no timeline gap (offset += length). Both spacer
 * kinds are holes in the clock — only where the source resumes differs.
 */
const TOTAL = 600; // long enough that a real desync clears the 60s re-sync window
const track = (...events: string[]) =>
  buildTrack(
    events.map((e) => {
      const [at, kind, len] = e.split(":");
      return { at: Number(at), kind: kind as "insert" | "redact" | "cut", len: Number(len) };
    }),
    TOTAL,
  );

describe("syncSpans — a desync is an offset that fails to re-sync, whatever caused it", () => {
  it("untouched tracks are co-timed → nothing reported", () => {
    expect(syncSpans(track(), track())).toEqual([]);
  });

  it("PAIRED equal-length inserts (an FST spread) → nothing reported", () => {
    // The spread's two spacers land at different seq points, so between them one track
    // leads by the injected 2s — and then the second spacer closes it. 5s out of sync,
    // far inside the re-sync window. This is the false-positive case; it must stay silent.
    expect(syncSpans(track("20:insert:2"), track("25:insert:2"))).toEqual([]);
    // Same spacer at the same point on both tracks never even opens a gap.
    expect(syncSpans(track("30:insert:2"), track("30:insert:2"))).toEqual([]);
  });

  it("several paired spreads less than 60s apart → nothing reported", () => {
    // ep124 draft2 (2026-10-23): three spreads at 1295, 1341 and 1373 — each a ~1s blip,
    // 32–56s apart. The re-sync hysteresis chained them into one 78s span that was then
    // judged on its EXTENT and reported as a 0.84s desync. Time spent out of sync is ~3s.
    expect(
      syncSpans(track("100:insert:0.84", "146:insert:0.77", "178:insert:0.76"), track("101:insert:0.84", "145:insert:0.77", "177:insert:0.76")),
    ).toEqual([]);
  });

  it("a REDACT spacer is length-preserving → nothing reported", () => {
    // ep123 carries ~1.5s of these per track. The old gain-0 spacer accounting added
    // every one back, which is what invented the false 8:05–19:03 span.
    expect(syncSpans(track("20:redact:1.5"), track())).toEqual([]);
    expect(syncSpans(track("20:redact:0.75", "40:redact:3.3"), track("35:redact:0.5"))).toEqual([]);
  });

  it("an UNPAIRED insert → reported", () => {
    // Nothing closes it, so the tracks stay 2s apart for the rest of the timeline.
    const spans = syncSpans(track("20:insert:2"), track());
    expect(spans).toHaveLength(1);
    expect(spans[0].s0).toBeGreaterThanOrEqual(20);
    expect(Math.abs(spans[0].maxRel)).toBeCloseTo(2, 1);
  });

  it("a hard cut on one track → reported", () => {
    // The server-merge shape: one track's source jumps with no compensating gap.
    const spans = syncSpans(track("40:cut:10"), track());
    expect(spans).toHaveLength(1);
    expect(spans[0].s0).toBeGreaterThanOrEqual(40);
    expect(Math.abs(spans[0].maxRel)).toBeCloseTo(10, 1);
  });

  it("a paired spread does not blind the rule to a real cut elsewhere", () => {
    const spans = syncSpans(track("20:insert:2", "300:cut:10"), track("25:insert:2"));
    expect(spans).toHaveLength(1);
    expect(spans[0].s0).toBeGreaterThanOrEqual(300); // fires only at the unexplained cut
    expect(Math.abs(spans[0].maxRel)).toBeCloseTo(10, 1);
  });

  it("sub-tolerance drift (< 0.25s) is not a desync", () => {
    expect(syncSpans(track("40:cut:0.2"), track())).toEqual([]);
  });
});

describe("trackSyncRule", () => {
  it("is an ERROR-severity assertion that never auto-fixes", () => {
    expect(trackSyncRule.class).toBe("assertion");
    expect(trackSyncRule.autoFix).toBe(false);
    expect(trackSyncRule.needs).toEqual(["project", "clocks"]); // the document only: no audio
  });
});
