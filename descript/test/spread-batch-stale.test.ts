/**
 * spread-batch-stale.test.ts — the batch spread loop must not re-plan a row on a span
 * an earlier spread in the same batch already re-timed.
 *
 * Bug (ep122 "122 final", 2026-12-03): 24 of 51 skipped rows were `apply-failed: no
 * word anchor ... 1655.05–1654.93s` (END < START). The lint emits one row per comp that
 * plays a span, so duplicates arrived in pairs; and a spread's lowest insert (pSecond, the
 * START of the moved phrase) sits below its own s0, so latest-first by s0 does not keep the
 * next row's span valid. The stale span's start lands in the new spacer → seqToTrack null →
 * planWith mixes the sequence value with a raw value → reversed span → no word anchor.
 */

import { describe, it, expect } from "vitest";
import { asSeq } from "../lib/clock-types";
import { readFileSync } from "fs";
import { join } from "path";
import JSZip from "jszip";
import { resolveProject } from "../lib/doc-helpers";
import { computeCreateCompositionEdits } from "../lib/create-composition-edits";
import { applyEdits } from "../lib/store/apply-edits";
import { computeSpreadEdits } from "../lib/spread-edits";
import { trackMeta } from "../lib/audio/resolve-energy";
import { applySpreadRows, dedupeSequenceRows, type CrosstalkRow } from "../lib/spread-crosstalk-edits";
import type { ResolvedProject } from "../lib/types";

const NO_LABELS = join(__dirname, "fixtures/120/no-labels");

async function load(): Promise<ResolvedProject> {
  const buf = readFileSync(join(__dirname, "fixtures/120/120-sequence-small.debackup"));
  const zip = await JSZip.loadAsync(buf);
  const doc = JSON.parse(await zip.file("document.json")!.async("string"));
  const project = resolveProject(doc);
  return applyEdits(project, computeCreateCompositionEdits(project, { compositionName: "batch-stale" }).edits);
}

function findOverlap(project: ResolvedProject): { s0: number; s1: number; names: string[] } {
  const [a, b] = project.tracks.map((t, idx) => trackMeta(project, t, idx)!);
  for (const wa of a.words)
    for (const wb of b.words) {
      const lo = Math.max(wa.t, wb.t);
      const hi = Math.min(wa.e, wb.e);
      if (hi - lo > 0.2) return { s0: lo, s1: hi, names: [a.name, b.name] };
    }
  throw new Error("no overlap in fixture");
}

const row = (s0: number, s1: number, offers: CrosstalkRow["offers"], text = "x"): CrosstalkRow => ({ s0: asSeq(s0), s1: asSeq(s1), text, offers });

describe("dedupeSequenceRows — one row per sequence span", () => {
  it("collapses the per-composition copies of a span, keeping an actionable one", () => {
    const o = [{ first: "a", second: "b", d: 1 }];
    const rows = [row(1601.05, 1601.33, o), row(1601.04, 1601.32, o), row(1700, 1701, o), { ...row(1700.01, 1701.01, []), skip: "no-words" }];
    const out = dedupeSequenceRows(rows);
    expect(out.map((r) => r.s0)).toEqual([1601.04, 1700]);
    expect(out.every((r) => !r.skip)).toBe(true);
  });
  it("keeps adjacent but distinct spans", () => {
    const o = [{ first: "a", second: "b", d: 1 }];
    expect(dedupeSequenceRows([row(10, 11, o), row(10.9, 12, o)])).toHaveLength(2);
  });
});

describe("applySpreadRows — stale spans after an earlier spread", () => {
  it("re-planning a duplicate span on the spread project fails (the bug's mechanism)", async () => {
    const project = await load();
    const { s0, s1, names } = findOverlap(project);
    const spec = { first: names[0], second: names[1], s0: asSeq(s0), s1: asSeq(s1), labelsDir: NO_LABELS };
    const { edits, stats } = computeSpreadEdits(project, spec);
    expect(stats.plan.pSecond).toBeLessThan(s0); // the insert lands BELOW the row's own span
    const cur = applyEdits(project, edits);
    expect(() => computeSpreadEdits(cur, spec)).toThrow(/no word anchor|nothing to spread|not in the sequence/);
  });

  it("marks a duplicate / in-window row covered instead of failing or double-spreading", async () => {
    const project = await load();
    const { s0, s1, names } = findOverlap(project);
    const offers = [{ first: names[0], second: names[1], d: 0.5 }];
    const { stats } = computeSpreadEdits(project, { first: names[0], second: names[1], s0: asSeq(s0), s1: asSeq(s1), labelsDir: NO_LABELS });
    const inWindow = (stats.plan.pSecond + s0) / 2; // between the moved phrase's start and the row
    const rows = [row(s0, s1, offers, "A"), row(s0 - 0.01, s1 - 0.01, offers, "A-copy"), row(inWindow, Math.min(s0, inWindow + 0.1), offers, "neighbour")];
    const res = applySpreadRows(project, rows, { labelsDir: NO_LABELS });
    expect(res.applied.map((r) => r.text)).toEqual(["A"]);
    expect(rows.filter((r) => r.skip)).toEqual([]);
    expect(rows.filter((r) => r.covered).map((r) => r.text).sort()).toEqual(["A-copy", "neighbour"]);
    expect(res.captured).toHaveLength(1); // the span is spread once, not twice
  });
});
