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
import { readFileSync } from "fs";
import { join } from "path";
import JSZip from "jszip";
import { resolveProject } from "../lib/doc-helpers";
import { buildFstEdits } from "../lib/fst/edits";
import { applyEdits } from "../lib/store/apply-edits";
import { validateDocumentDeep } from "../lib/transport/validate-project-lib";
import type { ResolvedProject } from "../lib/types";

async function load(): Promise<ResolvedProject> {
  const zip = await JSZip.loadAsync(readFileSync(join(__dirname, "fixtures/120/120-full.debackup")));
  return resolveProject(JSON.parse(await zip.file("document.json")!.async("string")));
}
const drift = (p: ResolvedProject): string[] => {
  const r = validateDocumentDeep(p.doc) as unknown as { errors?: string[] } | string[];
  return (Array.isArray(r) ? r : r.errors ?? []).filter((e) => /drift/.test(e));
};
const words = (p: ResolvedProject) => p.sequences.map((s) => (s.alignment ?? []).length);

describe("track silence → restore", () => {
  it("leaves no text/alignment drift and the combined word count where it started", async () => {
    let p = await load();
    const track = p.tracks[0];
    const ref = track.mediaRef.id;
    // a span inside the first long audio clip, in sequence time
    let pos = 0, s0 = -1;
    for (const t of track.scene.timeline.superTau.taus) {
      const a = t.audioSegment; const d = (a?.duration ?? 0) / (a?.speed || 1);
      if (a?.mediaRefId && d > 300) { s0 = pos + 200.3; break; }
      pos += d;
    }
    expect(s0, "fixture needs a long clip on track 0").toBeGreaterThan(0);
    const s1 = s0 + 1.8;
    const before = words(p);
    expect(drift(p)).toEqual([]);

    p = applyEdits(p, buildFstEdits(p, { op: "redact", trackMediaRefId: ref, s0: asSeq(s0), s1: asSeq(s1), seqCoord: true }));
    p = applyEdits(p, buildFstEdits(p, { op: "restore", trackMediaRefId: ref, s0: asSeq(s0), s1: asSeq(s1) }));

    expect(drift(p)).toEqual([]);
    expect(words(p)).toEqual(before);
  });
});
