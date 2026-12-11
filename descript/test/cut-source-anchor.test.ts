/**
 * cut-source-anchor.test.ts — a comp CUT stays revertible after a length-changing edit
 * lands BEFORE it, because it's anchored to immutable track-source time (AppliedLane.src),
 * not to the drifting sequence clock.
 *
 * The scenario the sequence-coordinate locator can't handle: record a comp cut, then spread
 * an earlier overlap (which inserts sequence time before the cut, shifting its coordinates).
 * With the source anchor, revert re-projects the cut onto the CURRENT sequence and lands it;
 * strip the anchor and the same revert strands on stale coordinates. The control asserts the
 * anchor is what's doing the work.
 */

import { describe, it, expect } from "vitest";
import { asSeq, asRef } from "../lib/clock-types";
import { readFileSync } from "fs";
import { join } from "path";
import JSZip from "jszip";
import { resolveProject } from "../lib/doc-helpers";
import { computeCreateCompositionEdits } from "../lib/create-composition-edits";
import { computeSpreadEdits } from "../lib/spread-edits";
import { buildFillerCutEdit } from "../lib/fst/edits";
import { applyEdits } from "../lib/store/apply-edits";
import { computeAppliedLanes, attachSourceAnchors } from "../lib/fst/action-log";
import { computeRevert } from "../lib/fst/revert";
import { trackMeta } from "../lib/audio/resolve-energy";
import { newActionId } from "../lib/fst/resolved";
import type { ManualEntry } from "../lib/fst/resolved";
import type { ResolvedProject, Tau } from "../lib/types";

// Same label-isolation guard as spread-edits.test.ts: the ep120 fixture has no labelings
// and these tests exercise the formattedWords fallback, so point at a directory that
// doesn't exist rather than inheriting the developer's live `.labels/`.
const NO_LABELS = join(__dirname, "fixtures/120/no-labels");

const COMP = "test-cut-anchor";

async function loadWithComposition(): Promise<ResolvedProject> {
  const buf = readFileSync(join(__dirname, "fixtures/120/120-sequence-small.debackup"));
  const zip = await JSZip.loadAsync(buf);
  const doc = JSON.parse(await zip.file("document.json")!.async("string"));
  const project = resolveProject(doc);
  const { edits } = computeCreateCompositionEdits(project, { compositionName: COMP });
  return applyEdits(project, edits);
}

const compTaus = (p: ResolvedProject): Tau[] => p.compositions.find((c) => c.composition.name === COMP)!.composition.timeline.superTau.taus;
const compLen = (p: ResolvedProject): number =>
  compTaus(p).reduce((s, t) => s + (t.audioSegment?.duration ?? 0) / (t.audioSegment?.speed || 1), 0);

function firstOverlap(project: ResolvedProject): { s0: number; s1: number; names: string[] } {
  const w = project.tracks.map((t, i) => ({ name: trackMeta(project, t, i)!.name, words: trackMeta(project, t, i)!.words }));
  const [a, b] = w;
  const found: { s0: number; s1: number }[] = [];
  for (const wa of a.words) for (const wb of b.words) {
    const lo = Math.max(wa.t, wb.t), hi = Math.min(wa.e, wb.e);
    if (hi - lo > 0.2) found.push({ s0: lo, s1: hi });
  }
  found.sort((x, y) => x.s0 - y.s0);
  return { ...found[0], names: [a.name, b.name] };
}

describe("comp cut anchored to track-source time", () => {
  it("stays revertible after a spread shifts the sequence before it", async () => {
    const base = await loadWithComposition();

    // A cut well AFTER the first overlap (so the later spread lands before it). The comp is
    // one full-sequence clip, so target a sequence time past the overlap and cut inside it.
    const ov = firstOverlap(base);
    const T = ov.s1 + 30;
    const clip = compTaus(base).find((t) => {
      const a = t.audioSegment;
      return a?.mediaRefId && a.offset != null && a.duration != null && a.offset <= T && a.offset + a.duration >= T + 1;
    });
    expect(clip, "fixture must have a full-sequence comp clip covering the cut point").toBeTruthy();
    const cut: [number, number] = [T, T + 0.6];

    // 1. Record the cut WITH a source anchor (as the recorders do).
    const editsCut = buildFillerCutEdit(base, { op: "cut", comp: COMP, s0: asRef(cut[0]), s1: asRef(cut[1]) });
    const afterCut = applyEdits(base, editsCut);
    const lanes = computeAppliedLanes(base, editsCut);
    attachSourceAnchors(base, lanes);
    expect(lanes.length).toBe(1);
    expect(lanes[0].kind).toBe("cut");
    expect(lanes[0].src, "cut got a track-source anchor").toBeTruthy();
    const entry: ManualEntry = { manual: true, id: newActionId(), op: "silence", at: "t", applied: lanes };

    // 2. A spread of the EARLIER overlap lands on top — inserts sequence time before the cut.
    const rS = computeSpreadEdits(afterCut, { first: ov.names[0], second: ov.names[1], s0: asSeq(ov.s0), s1: asSeq(ov.s1), labelsDir: NO_LABELS });
    expect(rS.stats.plan.d).toBeGreaterThan(0);
    const afterSpread = applyEdits(afterCut, rS.edits);
    const lenSpread = compLen(afterSpread);

    // 3. Revert the cut. The source anchor re-projects it onto the shifted sequence.
    const plan = computeRevert(afterSpread, entry);
    expect(plan.ok, plan.ok ? "" : plan.reason).toBe(true);
    if (!plan.ok) throw new Error(plan.reason);
    const back = applyEdits(afterSpread, plan.edits);
    // The cut span comes back: comp grows by ~|cut| (spread's d is unaffected).
    expect(compLen(back) - lenSpread).toBeCloseTo(cut[1] - cut[0], 1);

    // 4. Control: strip the anchor → the SAME revert strands on stale sequence coords.
    const stripped: ManualEntry = { ...entry, applied: [{ ...lanes[0], src: undefined }] };
    const planNoSrc = computeRevert(afterSpread, stripped);
    if (planNoSrc.ok) {
      // If it didn't grey, it must at least have restored a DIFFERENT amount (mis-located) —
      // i.e. the anchor changed the outcome. A clean match here would mean no drift to prove.
      const backNo = applyEdits(afterSpread, planNoSrc.edits);
      expect(Math.abs(compLen(backNo) - lenSpread - (cut[1] - cut[0]))).toBeGreaterThan(0.05);
    } else {
      expect(planNoSrc.reason).toBeTruthy();
    }
  }, 120_000);
});
