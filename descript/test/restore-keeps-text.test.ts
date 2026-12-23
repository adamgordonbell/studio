/**
 * restore-keeps-text.test.ts — silencing a track span and bringing it back leaves the track's
 * text matching its alignment.
 *
 * The restore grows a neighbour over the silenced span. Its text was carved from the track's
 * formatted words, which only cover the ACTIVE (unsilenced) ranges, so the grown clip came out
 * short of the words under it — drift that Descript refuses and that blocks every CLI edit
 * and backup (124b, 2026-10-29). The carve now takes its word list from the raw alignment.
 */

import { asSeq } from "../lib/clock-types";
import { describe, it, expect } from "vitest";
import { FIXTURES, SEQ } from "./edit-table-fixtures.js";
import { resolveProject } from "../lib/resolve-project";
import { playedWordsInSeqTime } from "../lib/store/partial-rebuild";
import { buildFstEdits } from "../lib/fst/edits";
import { applyEdits } from "../lib/store/apply-edits";
import { validateDocumentDeep } from "../lib/transport/validate-project-lib";
import type { ResolvedProject } from "../lib/types";
import { trackById } from "../lib/id-types";

const drift = (p: ResolvedProject): string[] => {
  const r = validateDocumentDeep(p.doc) as unknown as { errors?: string[] } | string[];
  return (Array.isArray(r) ? r : r.errors ?? []).filter((e) => /drift/.test(e));
};
const words = (p: ResolvedProject) => p.sequences.map((s) => (s.alignment ?? []).length);

describe.each(Object.keys(FIXTURES) as (keyof typeof FIXTURES)[])("track silence → restore: %s", (name) => {
  it("leaves no text/alignment drift and the combined word count where it started", () => {
    // within one sequence, as the editor works on twins
    const start = resolveProject(FIXTURES[name](), { scope: { sequenceRefIds: [SEQ] } });
    const before = words(start);
    expect(drift(start)).toEqual([]);
    for (const [i, track] of start.sequences[0].tracks.entries()) {
      const [first, last] = playedWordsInSeqTime(start.sequences[0])[i].slice(2, 4); // two words, silenced and brought back
      const span = { track: trackById(track.mediaRef.id), s0: asSeq(first.startTime - 0.05), s1: asSeq(last.endTime + 0.05) };
      const silenced = applyEdits(start, buildFstEdits(start, { op: "redact", clock: "seq", ...span }));
      expect(words(silenced)).not.toEqual(before);
      const restored = applyEdits(silenced, buildFstEdits(silenced, { op: "restore", ...span }));
      expect(drift(restored)).toEqual([]);
      expect(words(restored)).toEqual(before);
    }
  });
});
