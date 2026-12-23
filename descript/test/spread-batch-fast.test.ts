/**
 * spread-batch-fast.test.ts — two regressions from ep122's tight-seam batch (2026-12-04),
 * on the ep120 fixture (two real 5-minute tracks).
 *
 *  1. The batch loop applies only the track inserts per row and runs the whole-project work
 *     (comp renumbering, sequence length, transcript rebuild) once at the end. It must land
 *     on the same document as the per-row path.
 *  2. A spacer inserted within a frame of a clip edge keeps the whole clip — it used to drop
 *     the short piece, shortening one track against the other.
 */

import { describe, it, expect } from "vitest";
import { join } from "path";
import { applySpreadRows, type CrosstalkRow } from "../lib/spread-crosstalk-edits";
import { buildTrackInsertSilenceEdit, MIN_TRIM_DUR } from "../lib/fst/edits";
import { trackMeta } from "../lib/audio/resolve-energy";
import type { ResolvedProject } from "../lib/types";
import { asSeq } from "../lib/clock-types";
import { trackById } from "../lib/id-types";
import { backupWithComp } from "./fixture-docs";

const NO_LABELS = join(__dirname, "fixtures/120/no-labels");

async function load(): Promise<ResolvedProject> {
  return backupWithComp("120/120-sequence-small.debackup", "batch-fast-comp");
}

/** Genuine overlaps between the two tracks, at least 20 s apart. */
function overlapRows(project: ResolvedProject, max: number): CrosstalkRow[] {
  const [a, b] = project.tracks.map((t, idx) => trackMeta(project, t, idx)!);
  const rows: CrosstalkRow[] = [];
  let j = 0;
  for (const wa of a.words) {
    while (j < b.words.length && b.words[j].e <= wa.t) j++;
    for (let k = j; k < b.words.length && b.words[k].t < wa.e; k++) {
      const lo = Math.max(wa.t, b.words[k].t);
      const hi = Math.min(wa.e, b.words[k].e);
      if (hi - lo > 0.2 && (!rows.length || lo - rows[rows.length - 1].s1 > 20)) {
        rows.push({ s0: asSeq(lo), s1: asSeq(hi), text: wa.w, offers: [{ first: a.name, second: b.name, d: 0 }, { first: b.name, second: a.name, d: 0 }] } as CrosstalkRow);
      }
    }
    if (rows.length >= max) break;
  }
  return rows;
}

describe("spread batch: whole-project work once at the end", () => {
  it("lands on the same document as a batch for each row", async () => {
    const project = await load();
    const opts = { labelsDir: NO_LABELS };
    const rows = () => overlapRows(project, 4);
    const fast = applySpreadRows(project, rows(), opts);
    expect(fast.applied.length).toBeGreaterThanOrEqual(2); // a batch, not a single spread
    // latest first, as the batch takes them: each spread saved and rebuilt before the next
    const slow = rows().reverse().reduce((p, r) => applySpreadRows(p, [r], opts).project, project);
    expect(JSON.stringify(slow.doc) === JSON.stringify(fast.project.doc)).toBe(true);
  });
});

describe("insert-silence near a clip edge", () => {
  it("keeps the whole clip when the split would leave less than a frame", async () => {
    const project = await load();
    const track = project.tracks[0];
    const taus = track.scene.timeline.superTau.taus;
    // the first audio clip and where it starts on the sequence clock
    let pos = 0;
    let tau = taus[0];
    for (const t of taus) {
      tau = t;
      if (t.audioSegment?.mediaRefId) break;
      pos += (t.audioSegment?.duration ?? 0) / (t.audioSegment?.speed || 1);
    }
    const a = tau.audioSegment!;
    const rendered = a.duration / (a.speed || 1);
    const audioIn = (atSeq: number) => {
      const edit = buildTrackInsertSilenceEdit(project, { track: trackById(track.mediaRef.id), atSeq: asSeq(atSeq), duration: 0.2 });
      if (edit.type !== "replaceTau") throw new Error("expected replaceTau");
      return {
        audio: edit.newTaus.filter((t) => t.mediaRefId).reduce((s, t) => s + (t.duration ?? 0), 0),
        silence: edit.newTaus.filter((t) => !t.mediaRefId).reduce((s, t) => s + (t.duration ?? 0), 0),
        pieces: edit.newTaus.length,
      };
    };
    for (const atSeq of [pos + MIN_TRIM_DUR / 4, pos + rendered - MIN_TRIM_DUR / 4]) {
      const r = audioIn(atSeq);
      expect(r.audio).toBeCloseTo(a.duration, 9); // nothing dropped
      expect(r.silence).toBeCloseTo(0.2, 9);
      expect(r.pieces).toBe(2); // spacer at the clip edge, one whole clip
    }
    const mid = audioIn(pos + rendered / 2);
    expect(mid.audio).toBeCloseTo(a.duration, 9);
    expect(mid.pieces).toBe(3);
  });
});
