/**
 * spread-revert.test.ts — the spread INVERSE round-trips.
 *
 * Spread a real overlap on the ep120 fixture, then revert it with the recorded
 * plan (computeSpreadRevertEdits) and assert the doc returns to its pre-spread
 * state: both scene lengths back, the sequence's cached duration back, every comp
 * clip's offset back, and deep validation clean. This is the base-case contract —
 * a spread applied and immediately reverted leaves no trace (modulo tau ids).
 */

import { describe, it, expect } from "vitest";
import { asSeq } from "../lib/clock-types";
import { readFileSync } from "fs";
import { join } from "path";
import JSZip from "jszip";
import { resolveProject } from "../lib/doc-helpers";
import { computeCreateCompositionEdits } from "../lib/create-composition-edits";
import { computeSpreadEdits, computeSpreadRevertEdits, findSpreadSpacers } from "../lib/spread-edits";
import { applyEdits } from "../lib/store/apply-edits";
import { validateDocumentDeep } from "../lib/transport/validate-project-lib";
import { trackMeta } from "../lib/audio/resolve-energy";
import { resolveAll } from "../lib/coordinate-clock";
import { computeRevert } from "../lib/fst/revert";
import type { ActionEntry } from "../lib/fst/resolved";
import type { AppliedLane } from "../lib/fst/action-log";
import type { ResolvedProject, Tau } from "../lib/types";

// Same label-isolation guard as spread-edits.test.ts: the ep120 fixture has no labelings
// and these tests exercise the formattedWords fallback, so point at a directory that
// doesn't exist rather than inheriting the developer's live `.labels/`.
const NO_LABELS = join(__dirname, "fixtures/120/no-labels");

const COMP_NAME = "test-spread-comp";

async function loadWithComposition(): Promise<ResolvedProject> {
  const buf = readFileSync(join(__dirname, "fixtures/120/120-sequence-small.debackup"));
  const zip = await JSZip.loadAsync(buf);
  const doc = JSON.parse(await zip.file("document.json")!.async("string"));
  const project = resolveProject(doc);
  const { edits } = computeCreateCompositionEdits(project, { compositionName: COMP_NAME });
  return applyEdits(project, edits);
}

function sceneLength(project: ResolvedProject, name: string): number {
  for (const [idx, t] of project.tracks.entries()) {
    const meta = trackMeta(project, t, idx);
    if (meta?.name !== name) continue;
    let end = 0;
    for (const slot of resolveAll(t.scene.timeline.superTau.taus)) {
      end =
        slot.kind === "audio"
          ? Math.max(end, slot.seg.outStart + (slot.seg.srcEnd - slot.seg.srcStart) / slot.seg.speed)
          : Math.max(end, slot.outEnd);
    }
    return end;
  }
  throw new Error(`no track ${name}`);
}

function findOverlaps(project: ResolvedProject): { overlaps: { s0: number; s1: number }[]; names: string[] } {
  const words = project.tracks.map((t, idx) => {
    const meta = trackMeta(project, t, idx)!;
    return { name: meta.name, words: meta.words };
  });
  const [a, b] = words;
  const overlaps: { s0: number; s1: number }[] = [];
  for (const wa of a.words) {
    for (const wb of b.words) {
      const lo = Math.max(wa.t, wb.t);
      const hi = Math.min(wa.e, wb.e);
      if (hi - lo > 0.2) overlaps.push({ s0: lo, s1: hi });
    }
  }
  overlaps.sort((x, y) => x.s0 - y.s0);
  return { overlaps, names: [a.name, b.name] };
}

function findOverlap(project: ResolvedProject): { s0: number; s1: number; names: string[] } {
  const { overlaps, names } = findOverlaps(project);
  if (overlaps.length === 0) throw new Error("no overlap in fixture");
  return { ...overlaps[0], names };
}

const compOffsets = (project: ResolvedProject): Map<string, number> => {
  const comp = project.compositions.find((c) => c.composition.name === COMP_NAME)!;
  return new Map(comp.taus.filter((t: Tau) => t.audioSegment?.mediaRefId).map((t: Tau) => [t.id, t.audioSegment!.offset]));
};

describe("spread revert: round-trip", () => {
  it("spread then revert restores scene lengths, sequence duration, and comp offsets", async () => {
    const project = await loadWithComposition();
    const { s0, s1, names } = findOverlap(project);
    const [first, second] = names;

    const lenBefore = names.map((n) => sceneLength(project, n));
    const seqDurBefore = project.sequences[0].mediaRef.audio!.duration;
    const offsetsBefore = compOffsets(project);
    const alignBefore = project.sequences[0].mediaRef.voiceover!.metadata!.alignment!.length;

    // Forward.
    const { edits, stats } = computeSpreadEdits(project, { first, second, s0: asSeq(s0), s1: asSeq(s1), labelsDir: NO_LABELS });
    const d = stats.plan.d;
    const spread = applyEdits(project, edits);
    expect(sceneLength(spread, names[0])).toBeCloseTo(lenBefore[0] + d, 2);

    // Revert with the recorded plan — via the drift-proof spacer-id locator.
    const spacerIds = findSpreadSpacers(spread, stats.plan);
    expect(spacerIds, "should capture both injected spacers").not.toBeNull();
    const rev = computeSpreadRevertEdits(spread, {
      first,
      second,
      pFirst: stats.plan.pFirst,
      pSecond: stats.plan.pSecond,
      d,
      spacerIds: spacerIds!,
    });
    expect("edits" in rev, "reason" in rev ? (rev as { reason: string }).reason : "").toBe(true);
    if (!("edits" in rev)) throw new Error("expected revertible");
    const back = applyEdits(spread, rev.edits);

    // 1. both scenes back to their pre-spread lengths
    expect(sceneLength(back, names[0])).toBeCloseTo(lenBefore[0], 2);
    expect(sceneLength(back, names[1])).toBeCloseTo(lenBefore[1], 2);

    // 2. sequence cached duration back
    expect(back.sequences[0].mediaRef.audio!.duration).toBeCloseTo(seqDurBefore, 2);

    // 3. every comp clip offset back to its pre-spread value
    const offsetsAfter = compOffsets(back);
    for (const [id, before] of offsetsBefore) {
      const after = offsetsAfter.get(id);
      expect(after, `clip ${id} missing after revert`).not.toBeUndefined();
      expect(after!).toBeCloseTo(before, 2);
    }

    // 4. alignment word count back (the resurfaced crosstalk words re-merge away)
    expect(back.sequences[0].mediaRef.voiceover!.metadata!.alignment!.length).toBe(alignBefore);

    // 5. no drift — the cascade rolled the shrink all the way up
    const { errors } = validateDocumentDeep(back.doc);
    const drift = errors.filter((e: string) => e.includes("text/alignment drift"));
    expect(drift, `drift:\n${drift.join("\n")}`).toEqual([]);
  }, 120_000);

  it("out-of-order: revert a spread after a LATER-in-history spread shifted its clock", async () => {
    const project = await loadWithComposition();
    const { overlaps, names } = findOverlaps(project);
    const [first, second] = names;
    // Two well-separated overlaps. A is LATER in the timeline (the revert target); B
    // is EARLIER, applied AFTER A — so B's inserted silence shifts A's sequence
    // position. The position locator (recorded pFirst) would then miss; the spacer-id
    // locator reads A's CURRENT position and lands it. This is the drift case.
    const earlier = overlaps[0];
    const later = overlaps.find((o) => o.s0 > earlier.s1 + 3);
    if (!later) return; // fixture lacks a second separated overlap — skip silently
    const A = later;
    const B = earlier;
    const seqDur0 = project.sequences[0].mediaRef.audio!.duration;

    // Apply A (later), then B (earlier — inserts BEFORE A, shifting it).
    const rA = computeSpreadEdits(project, { first, second, s0: asSeq(A.s0), s1: asSeq(A.s1), labelsDir: NO_LABELS });
    const afterA = applyEdits(project, rA.edits);
    const recA = { first, second, pFirst: rA.stats.plan.pFirst, pSecond: rA.stats.plan.pSecond, d: rA.stats.plan.d, spacerIds: findSpreadSpacers(afterA, rA.stats.plan)! };

    const rB = computeSpreadEdits(afterA, { first, second, s0: asSeq(B.s0), s1: asSeq(B.s1), labelsDir: NO_LABELS });
    const afterB = applyEdits(afterA, rB.edits);
    const spacerB = findSpreadSpacers(afterB, rB.stats.plan)!;

    // The position-only fallback (no spacerIds) MISSES now — A's recorded pFirst no
    // longer points at its spacer (B shifted it). This is exactly what the id path fixes.
    const posOnly = computeSpreadRevertEdits(afterB, { first, second, pFirst: recA.pFirst, pSecond: recA.pSecond, d: recA.d });
    expect("reason" in posOnly, "position locator should miss after the clock shifted").toBe(true);

    // Revert A while B is still applied. The spacer-id locator finds A's spacer and
    // derives its current position — composition/clock drift from B is absorbed.
    const rev = computeSpreadRevertEdits(afterB, recA);
    expect("edits" in rev, "reason" in rev ? (rev as { reason: string }).reason : "").toBe(true);
    if (!("edits" in rev)) throw new Error("expected revertible");
    const back = applyEdits(afterB, rev.edits);

    // A undone, B intact: sequence duration = original + B's d only.
    expect(back.sequences[0].mediaRef.audio!.duration).toBeCloseTo(seqDur0 + rB.stats.plan.d, 2);
    // B's spacer taus survive the revert of A (located by id, wherever they now sit).
    const spacerTauIds = new Set(back.tracks.flatMap((t) => t.scene.timeline.superTau.taus.filter((x) => !x.audioSegment?.mediaRefId && (x.audioSegment?.gain ?? 1) === 0).map((x) => x.id)));
    expect(spacerTauIds.has(spacerB.first), "B's first spacer survives").toBe(true);
    expect(spacerTauIds.has(spacerB.second), "B's second spacer survives").toBe(true);
    // A's spacers are gone.
    expect(spacerTauIds.has(recA.spacerIds.first), "A's first spacer removed").toBe(false);
    expect(spacerTauIds.has(recA.spacerIds.second), "A's second spacer removed").toBe(false);
    // No drift after the whole dance.
    const { errors } = validateDocumentDeep(back.doc);
    expect(errors.filter((e: string) => e.includes("text/alignment drift"))).toEqual([]);
  }, 120_000);

  it("greys the revert when the injected silence is gone", async () => {
    const project = await loadWithComposition();
    const { s0, s1, names } = findOverlap(project);
    const [first, second] = names;
    const { edits, stats } = computeSpreadEdits(project, { first, second, s0: asSeq(s0), s1: asSeq(s1), labelsDir: NO_LABELS });
    const spread = applyEdits(project, edits);

    // A plan whose insert points don't line up with any spacer (shifted far) must
    // grey, not mis-apply.
    const rev = computeSpreadRevertEdits(spread, {
      first,
      second,
      pFirst: asSeq(stats.plan.pFirst + 999),
      pSecond: asSeq(stats.plan.pSecond + 999),
      d: stats.plan.d,
    });
    expect("reason" in rev).toBe(true);
  }, 120_000);

  // Regression: a spread that RESOLVES a lint finding is written as a ResolvedEntry, not a
  // ManualEntry. The SpreadRecord used to be attached on the manual branch only, so ordinary
  // crosstalk triage produced finding rows with `spread: undefined`; computeRevert then fell
  // through to the lane path, met the comp-renumber cascade's restore/cut lanes, and bailed
  // "revert of restore (spread:a→b) not supported yet — use undo". On ep123 (2026-07-29) all
  // 22 spreads were unrevertible that way while the undo stack was empty. The routing here
  // was always right — computeRevert checks `entry.spread` FIRST — so this pins the contract
  // that a finding-shaped entry carrying the plan reverts exactly like a manual one.
  it("reverts a spread recorded as a finding-resolved entry, not just a manual one", async () => {
    const project = await loadWithComposition();
    const { s0, s1, names } = findOverlap(project);
    const [first, second] = names;
    const lenBefore = names.map((n) => sceneLength(project, n));

    const { edits, stats } = computeSpreadEdits(project, { first, second, s0: asSeq(s0), s1: asSeq(s1), labelsDir: NO_LABELS });
    const spread = applyEdits(project, edits);
    const spacerIds = findSpreadSpacers(spread, stats.plan);
    const record = {
      first,
      second,
      pFirst: stats.plan.pFirst,
      pSecond: stats.plan.pSecond,
      d: stats.plan.d,
      ...(spacerIds ? { spacerIds } : {}),
    };

    // A ResolvedEntry, with the lane shapes the renumber cascade actually produces — the
    // ones that made the lane path bail. `spread` must win over them.
    const resolvedEntry: ActionEntry = {
      id: "test-resolved-spread",
      op: `spread:${first}→${second}`,
      at: new Date().toISOString(),
      rule: "tau-crosstalk",
      s0,
      s1,
      message: "crosstalk — spread applied",
      applied: [{ kind: "restore", refId: "irrelevant", s0: 0, s1: 1 } as unknown as AppliedLane],
      spread: record,
    } as ActionEntry;

    const plan = computeRevert(spread, resolvedEntry);
    expect(plan.ok, plan.ok ? "" : plan.reason).toBe(true);
    if (!plan.ok) throw new Error(plan.reason);

    const back = applyEdits(spread, plan.edits);
    expect(sceneLength(back, names[0])).toBeCloseTo(lenBefore[0], 2);
    expect(sceneLength(back, names[1])).toBeCloseTo(lenBefore[1], 2);
  }, 120_000);
});
