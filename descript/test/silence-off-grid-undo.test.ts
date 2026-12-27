/**
 * silence-off-grid-undo.test.ts — track silences laid exactly where asked, off the 0.1 s grid,
 * and their undo.
 *
 * Silences used to grow outward to a 0.1 s grid point (the app's roll-up truncates each clip's
 * energy to whole tenths). They are now laid where asked, so the pieces a silence leaves have
 * arbitrary lengths. This checks, at random off-grid spans, with the batch builder
 * (redact-bleeds, and the runs `edit silence-fillers` saved while there was one) and the editor's one-clip redact:
 *   - the pieces of each split clip sum to the clip's duration (within 1e-9: float subtraction,
 *     never a lost or added sliver), and some of them are off the grid;
 *   - every kept word still plays the same audio at the same time (lib/fst/timing-check.ts);
 *   - the undo (command line `undoRows`, and the editor's row-at-a-time undo) gives every track
 *     clip back to the bit and the stored sequence text byte for byte, and the run's self-check
 *     says ok.
 *
 * The whole episode (the exact tier) takes one batch and one editor silence.
 */
import { describe, it, expect } from "vitest";
import { tick } from "./tick.js";
import { mulberry32 } from "./fst-commit-fuzz-util.js";
import { EPISODES } from "./ui-edit-slice.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import { buildFstEdits, buildTrackRedactBatchEdits } from "../lib/fst/edits.js";
import { manualEntriesForEdits } from "../lib/fst/record-edit.js";
import { runsToUndo } from "../lib/fst/runs.js";
import { undoRows } from "../lib/fst/undo-rows.js";
import { computeEditorRevert } from "../lib/fst/editor-revert.js";
import { stampRun, selfCheckRun } from "../lib/fst/run-check.js";
import { checkTiming, describeTiming } from "../lib/fst/timing-check.js";
import type { ActionEntry } from "../lib/fst/resolved.js";
import type { Edit } from "../lib/store/types.js";
import type { ResolvedProject } from "../lib/types.js";
import { trackById } from "../lib/id-types.js";

type Spec = Parameters<typeof buildTrackRedactBatchEdits>[1][number];

const clips = (p: ResolvedProject) =>
  p.tracks.map((t) => t.scene.timeline.superTau.taus.map((x) => [x.audioSegment?.mediaRefId, x.audioSegment?.offset, x.audioSegment?.duration, x.audioSegment?.gain, x.audioSegment?.speed, x.text?.string]));
const seqText = (p: ResolvedProject) => p.sequences[0].formattedWords.map((w) => w.formatted + w.trailing).join("");
const offGrid = (d: number) => Math.abs(d * 10 - Math.round(d * 10)) > 1e-6;

/** `n` spans at random places inside long audio clips, their ends at arbitrary times. */
function randomSpans(p: ResolvedProject, rnd: () => number, n: number): Spec[] {
  const out: Spec[] = [];
  for (let k = 0; k < n; k++) {
    const t = p.tracks[Math.floor(rnd() * p.tracks.length)];
    const audio = t.scene.timeline.superTau.taus.filter((x) => x.audioSegment?.mediaRefId && (x.audioSegment.duration ?? 0) > 2);
    if (!audio.length) continue;
    const clip = audio[Math.floor(rnd() * audio.length)];
    const a = clip.audioSegment!;
    const s0 = a.offset + 0.05 + rnd() * (a.duration - 1.2);
    const s1 = s0 + 0.05 + rnd() * 0.9;
    out.push({ track: trackById(t.mediaRef.id), s0, s1 } as Spec);
  }
  return out;
}

/** Each replaceTau's pieces against the clip they replace: the sum, and how many are off the grid. */
function pieces(p: ResolvedProject, edits: Edit[]) {
  const taus = new Map(p.tracks.flatMap((t) => t.scene.timeline.superTau.taus).map((t) => [t.id, t]));
  let off = 0, worst = 0;
  for (const e of edits) {
    if (e.type !== "replaceTau") continue;
    const host = taus.get(e.tauId)!.audioSegment!;
    const sum = e.newTaus.reduce((s, n) => s + (n.duration ?? 0) / (n.speed || 1), 0);
    worst = Math.max(worst, Math.abs(sum - host.duration / (host.speed || 1)));
    off += e.newTaus.filter((n) => offGrid(n.duration ?? 0)).length;
  }
  return { off, worst };
}

async function editorUndo(p1: ResolvedProject, rows: ActionEntry[]): Promise<ResolvedProject> {
  let p = p1;
  for (const row of [...rows].reverse()) {
    await tick();
    const plan = computeEditorRevert(p, row, rows);
    if (!plan.ok) throw new Error(plan.reason);
    p = applyEdits(p, plan.edits, { share: true });
  }
  return p;
}

/** Silence, check, undo both ways, check. */
async function roundTrip(p0: ResolvedProject, edits: Edit[], op: string) {
  await tick();
  const p1 = applyEdits(p0, edits, { share: true });
  const rows = stampRun(manualEntriesForEdits(p0, edits, { op }), p0);
  const timing = checkTiming(p0, p1, { rows });
  expect(timing.ok, describeTiming(timing)).toBe(true);
  expect(timing.checked).toBeGreaterThan(0);

  await tick();
  expect(runsToUndo(rows, new Set(rows.map((r) => r.id)), op), "found by its name").toHaveLength(1);
  const u = undoRows(p1, rows, { live: new Set(rows.map((r) => r.id)), log: rows });
  expect(u.refused.map((r) => r.why)).toEqual([]);
  expect(clips(u.project)).toStrictEqual(clips(p0));
  expect(seqText(u.project)).toBe(seqText(p0));
  expect(selfCheckRun(u.project, [...rows, ...u.done.map((d) => d.entry)], rows[0].runStamp!.id).status).toBe("ok");
  expect(clips(await editorUndo(p1, rows))).toStrictEqual(clips(p0));
}

describe.each(EPISODES)("track silences off the grid, on %s: laid where asked, undone exactly", (_, on) => {
  it("batch silences (redact-bleeds, a saved silence-fillers run) at random off-grid spans", async () => {
    const p0 = on.rolledUp();
    let batches = 0, off = 0;
    // no second batch, as redact-bleeds, on the whole episode: the slice has both ops
    for (let seed = 1; seed <= (on.whole ? 1 : 5); seed++) {
      const { edits } = buildTrackRedactBatchEdits(p0, randomSpans(p0, mulberry32(seed * 7919), 6));
      if (!edits.some((e) => e.type === "replaceTau")) continue;
      batches++;
      const pc = pieces(p0, edits);
      expect(pc.worst, "pieces sum to the clip they replace").toBeLessThan(1e-9);
      off += pc.off;
      await roundTrip(p0, edits, seed % 2 ? "silence-fillers" : "redact-bleeds");
    }
    expect(batches).toBeGreaterThanOrEqual(on.whole ? 1 : 4);
    expect(off, "pieces off the 0.1 s grid").toBeGreaterThan(batches);
  }, 240_000);

  it("the editor's one-clip redact at random off-grid spans", async () => {
    const p0 = on.rolledUp();
    let ran = 0;
    for (let seed = 101; seed <= (on.whole ? 101 : 104); seed++) {
      const [sp] = randomSpans(p0, mulberry32(seed), 1);
      if (!sp) continue;
      const edits = buildFstEdits(p0, { op: "redact", clock: "track", track: sp.track, s0: sp.s0, s1: sp.s1 } as Parameters<typeof buildFstEdits>[1]);
      const pc = pieces(p0, edits);
      expect(pc.worst, "pieces sum to the clip they replace").toBeLessThan(1e-9);
      expect(pc.off).toBeGreaterThan(0);
      await roundTrip(p0, edits, "redact");
      ran++;
    }
    expect(ran).toBeGreaterThanOrEqual(on.whole ? 1 : 3);
  }, 240_000);
});
