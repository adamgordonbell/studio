/**
 * fix-run-helpers.ts — track silences on the fixture project as fix runs, for the fix-run,
 * undo-by-type and self-check tests.
 */
import { expect } from "vitest";
import { freshProject } from "./fst-commit-fuzz-util.js";
import { fullRebuild } from "./stored-breaks-fixture.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildTrackRedactBatchEdits } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import type { ActionEntry } from "../lib/fst/resolved.js";
import type { Edit } from "../lib/store/types.js";
import type { ResolvedProject } from "../lib/types.js";

export const clips = (p: ResolvedProject, ids = true) =>
  p.tracks.map((t) => t.scene.timeline.superTau.taus.map((x) => [...(ids ? [x.id] : []), x.audioSegment?.offset, x.audioSegment?.duration, x.audioSegment?.gain, x.text?.string]));
export const seqText = (p: ResolvedProject) => p.sequences[0].formattedWords.map((w) => w.formatted + w.trailing).join("");

/** The roll-up's own reading of the fixture, so the claims are about the fixes and undos. */
export const start = (): ResolvedProject => fullRebuild(freshProject());

export type Spec = Parameters<typeof buildTrackRedactBatchEdits>[1][number];
/** Track silences on track `ti`: every `every`-th word from word `from`. */
export function specs(p: ResolvedProject, ti: number, from: number, every: number): Spec[] {
  const t = p.tracks[ti];
  return t.formattedWords.filter((_, i) => i >= from && (i - from) % every === 0).map((w) => ({ trackMediaRefId: t.mediaRef.id, s0: w.startTime, s1: w.endTime }) as Spec);
}

/** Apply track silences as op `op`: the project after, and its rows (not yet stamped). */
export function silence(p: ResolvedProject, op: string, s: Spec[]): { project: ResolvedProject; rows: ActionEntry[]; edits: Edit[] } {
  const { edits } = buildTrackRedactBatchEdits(p, s);
  expect(edits.length).toBeGreaterThan(0);
  return { project: applyEdits(p, edits, { share: true }), rows: manualEntriesForEdits(p, edits, { op }), edits };
}

/** Let the test worker's heartbeat through between long synchronous steps (vitest's RPC
 *  times out on a worker that blocks for long; see fst-commit-equivalence.test.ts). */
export const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
