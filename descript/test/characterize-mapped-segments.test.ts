/**
 * Characterization tests for toMappedSegments (exported from script-convert.ts).
 *
 * Captures current behavior on real ep120 data.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import JSZip from "jszip";
import { resolveProject } from "../lib/doc-helpers";
import { toMappedSegments } from "../lib/script-convert";
import type { ResolvedProject, ResolvedComposition } from "../lib/types";

// ─── Helpers ────────────────────────────────────────────────────────────────

async function loadDoc() {
  const buf = readFileSync(join(__dirname, "fixtures/120/120-sequence.debackup"));
  const zip = await JSZip.loadAsync(buf);
  return JSON.parse(await zip.file("document.json")!.async("string"));
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe("toMappedSegments: ep120", () => {
  let project: ResolvedProject;
  let comp: ResolvedComposition;

  it("loads fixture and finds a composition", async () => {
    const doc = await loadDoc();
    project = resolveProject(doc);
    expect(project.compositions.length).toBeGreaterThan(0);
    comp = project.compositions[0];
    expect(comp.taus.length).toBeGreaterThan(0);
  });

  it("produces segments from composition taus", () => {
    const segments = toMappedSegments(comp, project.sequences, project.voiceMap);
    expect(segments.length).toBeGreaterThan(0);
  });

  it("every audio tau produces at least one segment", () => {
    const segments = toMappedSegments(comp, project.sequences, project.voiceMap);

    // Collect tau IDs from segments (some taus may be split into multiple segments)
    const segmentTauIds = new Set(
      segments.filter((s) => s.tau !== null).map((s) => s.tau!.id),
    );

    // Every non-empty, non-blocked audio tau should appear
    for (const tau of comp.taus) {
      const text = (tau.text?.string ?? "").trim();
      if (!text) continue; // empty taus produce no segment
      if (tau.isBlocked) continue; // blocked taus may be skipped
      expect(segmentTauIds.has(tau.id)).toBe(true);
    }
  });

  it("segments are in timeline order with chronological: true", () => {
    const segments = toMappedSegments(comp, project.sequences, project.voiceMap, { chronological: true });
    const speechSegments = segments.filter(
      (s) => s.tau?.audioSegment?.offset !== undefined,
    );

    // Each segment's tau offset should be >= previous (after sorting by toMappedSegments)
    for (let i = 1; i < speechSegments.length; i++) {
      const prevOffset = speechSegments[i - 1].tau!.audioSegment!.offset;
      const currOffset = speechSegments[i].tau!.audioSegment!.offset;
      // Allow equal offsets (split taus share the same parent tau offset)
      expect(currOffset).toBeGreaterThanOrEqual(prevOffset);
    }
  });

  it("default (composition order) preserves tau-array order", () => {
    const segments = toMappedSegments(comp, project.sequences, project.voiceMap);
    const speechSegments = segments.filter((s) => s.tau !== null);

    // Output tau order should match comp.taus order. Build an index of where
    // each tau ID first appears in comp.taus, then check segment taus follow
    // that ordering monotonically.
    const tauIndex = new Map<string, number>();
    comp.taus.forEach((t, i) => tauIndex.set(t.id, i));

    let prev = -1;
    for (const seg of speechSegments) {
      const idx = tauIndex.get(seg.tau!.id)!;
      expect(idx).toBeGreaterThanOrEqual(prev);
      prev = idx;
    }
  });

  it("segment text is non-empty for speech segments with taus", () => {
    const segments = toMappedSegments(comp, project.sequences, project.voiceMap);

    for (const seg of segments) {
      if (seg.segment.type === "speech" && seg.tau) {
        expect(seg.segment.text.trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("heading segments have null tau", () => {
    const segments = toMappedSegments(comp, project.sequences, project.voiceMap);
    const headings = segments.filter((s) => s.segment.type === "heading");

    for (const h of headings) {
      expect(h.tau).toBeNull();
      expect(h.segment.level).toBeGreaterThanOrEqual(1);
      expect(h.segment.text.length).toBeGreaterThan(0);
    }
  });

  it("a tau only repeats across consecutive speaker turns (combined multi-voice split)", () => {
    const segments = toMappedSegments(comp, project.sequences, project.voiceMap);

    // A combined multi-voice tau is split into one segment per same-speaker run
    // (toMappedSegments per-speaker split), so a tau id can repeat — but ONLY at
    // speaker changes. Two consecutive segments sharing a tau id must differ in
    // speaker; same-speaker repeats would mean spurious over-splitting.
    for (let i = 1; i < segments.length; i++) {
      const prev = segments[i - 1];
      const cur = segments[i];
      if (prev.tau && cur.tau && prev.tau.id === cur.tau.id) {
        expect(cur.segment.speaker).not.toBe(prev.segment.speaker);
      }
    }
  });

  it("skipBlocked omits blocked taus", () => {
    const allSegments = toMappedSegments(comp, project.sequences, project.voiceMap);
    const filteredSegments = toMappedSegments(comp, project.sequences, project.voiceMap, {
      skipBlocked: true,
    });

    const blockedTaus = comp.taus.filter((t) => t.isBlocked);
    if (blockedTaus.length > 0) {
      // Filtered should have fewer or equal segments
      expect(filteredSegments.length).toBeLessThanOrEqual(allSegments.length);

      // Blocked tau IDs should not appear in filtered output
      const blockedIds = new Set(blockedTaus.map((t) => t.id));
      for (const seg of filteredSegments) {
        if (seg.tau) {
          expect(blockedIds.has(seg.tau.id)).toBe(false);
        }
      }
    } else {
      // No blocked taus — both outputs should be identical
      expect(filteredSegments.length).toBe(allSegments.length);
    }
  });
});
