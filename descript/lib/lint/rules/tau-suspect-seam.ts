/**
 * Rule: tau-suspect-seam (suspicion; needs per-track audio)
 *
 * The "no-breath join". Two consecutive same-source clips joined across removed
 * material where the SAME speaker is loud on BOTH sides — a phrase butting
 * straight into the next phrase with no breath between, the classic choppiness
 * signature. This is the COMPLEMENT of tau-cut-sound: that catches an edge
 * that lands on sound; this catches a join whose edges are clean but which removed
 * the breath. A label-driven build lands cuts on clean word boundaries, so the
 * residual problem shifts here — these are the seams an edge-level check
 * structurally cannot see.
 *
 * PER-TRACK BY DESIGN (the dedup). The old version measured "loud→loud" on the
 * COMBINED RMS, which is masked in overlaps: a clean turn (host ends, guest begins)
 * or the other speaker bleeding both read as a false loud→loud. ~1/3 of its hits
 * on a real episode were that masking. We now require a SINGLE speaker loud on both sides
 * of the join (measured on that track), which:
 *   - keeps the real same-speaker no-breath joins,
 *   - drops cross-talk masking AND natural speaker turns (different speaker each
 *     side = a turn, not a choppy butt),
 *   - barely overlaps tau-cut-sound (different defect), so the lint stays
 *     non-duplicated.
 * RMS BY DESIGN, like the other audible-cut lints — it audits the audio directly
 * and does NOT read the labeling file.
 *
 * Each issue notes whether a usable breath dip sits just past A's end (a snap
 * target that would soften the cut). A suspicion: a tight join is often a fine
 * hard edit — listen first; never auto-fix.
 */

import { seqSpan, type SeqSpan } from "../finding-span.js";
import { asComp, asSeq, plus, type RefT } from "../../clock-types.js";
import { atComp } from "../finding-time.js";
import { defineRule, type Issue } from "../types.js";
import type { Composition, Tau } from "../../types.js";
import type { MoveEdgeOffer } from "../../offer.js";
import { tauCompStarts } from "../../coordinate-clock.js";
import { isCutComp } from "../../cut-comp.js";
import { meanDb } from "../../energy-db.js";
import { NOTCH_EDGE_WIN, NOTCH_LOUD_DB, NOTCH_GAIN_DB, NOTCH_REACH, clearsNotch, type NotchParams } from "../../notch-gate.js";
import { citedRefs, type CitedRef } from "../../audio/cited-ref.js";
import type { TrackEnergy } from "../../audio/resolve-energy.js";

// Output cap, applied AFTER sorting largest-gap-first. It truncates SILENTLY (a capped list looks
// like one that never gets shorter, every fix promoting the next in), so it sits above any real
// episode: raised from 10 on 2026-07-31.
const TOP_N_PER_COMP = 500;
const MIN_GAP = 0.02; // s — at/below this the clips are contiguous/overlap (no removed material)
const MAX_GAP = 8;    // s — above this the removed span is a natural pause, not a choppy cut
// The loud-edge gate this lint detects is the one the build's cut-slide acts on —
// shared so the two can't drift (see lib/notch-gate.ts). This lint is not tunable;
// it reads the defaults directly. NOTCH_REACH here = "look this far past A's end".
const NOTCH: NotchParams = { loudDb: NOTCH_LOUD_DB, gainDb: NOTCH_GAIN_DB };

export type TauSuspectSeamPayload = {
  compName: string;
  compTime: number;
  speaker: string;
  gap: number;
  usableNotch: boolean;
  /** A usable breath sits just past the outgoing clip's end: moving that end out to it (a plain
   *  trim, `by` seconds more of the removed audio) puts the beat back. What /edit/trim takes. */
  moveEdge?: MoveEdgeOffer;
} & SeqSpan;

export const tauSuspectSeamRule = defineRule({
  name: "tau-suspect-seam",
  description:
    "No-breath join: two same-source clips joined across removed speech with the SAME speaker loud on both sides (potential choppiness). The complement of tau-cut-sound (clean edges, missing breath). Per-track. Listen first; never auto-fix.",
  class: "suspicion",
  docReads: "per-composition", // each composition on its own (lint/reuse.ts)

  needs: ["tracks", "project", "clocks"],
  check({ doc, tracks, project, clocks }) {
    const issues: Issue<"tau-suspect-seam">[] = [];
    const comps: Composition[] = doc.compositions ?? [];

    // Comp clip offsets are SEQUENCE times; RMS lives on each track's raw source clock. What a
    // clip cites says which tracks can be the kept speaker at its join and maps every read.
    const cited = citedRefs(project, clocks, "tau-suspect-seam");
    /** Mean dB on `tr` over the clip-time window [t0,t1], CLAMPED to the played portion: a
     *  window straddling a scene boundary must not read the raw (possibly loud) audio of a
     *  span the scene silences (the redact-gap edge-sample leak tau-crosstalk hit).
     *  Silence when the scene plays nothing at the window centre. */
    const dbAt = (tr: TrackEnergy, t0: number, t1: number, ref: CitedRef): number => {
      const w = ref.windowOn(tr.name)(asSeq(t0), asSeq(t1));
      if (w == null) return -81; // scene silence — the RMS floor, not -Infinity (keeps dB display finite)
      return meanDb(tr, w.s0, w.s1);
    };

    /** Does any of these tracks have a word in [t0,t1]? An edge move that would play one is
     *  not a breath being put back: it is removed speech coming back (observed: the "breath"
     *  0.28 s past a cut was the far side of the "um" the cut took out). */
    const speechIn = (trs: TrackEnergy[], t0: number, t1: number, ref: CitedRef): boolean =>
      trs.some((tr) => {
        const w = ref.windowOn(tr.name)(asSeq(t0), asSeq(t1));
        return w != null && tr.words.some((x) => x.t < w.s1 - 0.01 && x.e > w.s0 + 0.01);
      });

    for (const comp of comps) {
      const taus: Tau[] = comp.timeline?.superTau?.taus ?? [];
      if (!isCutComp(taus)) continue;
      const compName = comp.name ?? "?";
      const starts = tauCompStarts(taus);

      type Found = { compTime: number; speaker: string; gap: number; aEndDb: number; bStartDb: number; usable: boolean; db: number; off: number; srcStart: RefT; srcEnd: RefT; aId: string; bId: string; preUsable: boolean; preOff: number; postClean: boolean };
      const found: Found[] = [];

      for (let i = 0; i < taus.length - 1; i++) {
        const a = taus[i].audioSegment;
        const b = taus[i + 1].audioSegment;
        if (!a?.mediaRefId || a.offset == null || a.duration == null) continue;
        if (!b?.mediaRefId || b.offset == null) continue;
        if (a.mediaRefId !== b.mediaRefId) continue; // join must be within one source
        const ref = cited(a.mediaRefId);
        const clipTracks = tracks.filter((tr) => ref.mayRead(tr.name));

        const aEnd = plus(a.offset, a.duration);
        const gap = b.offset - aEnd;
        if (gap <= MIN_GAP || gap > MAX_GAP) continue; // contiguous/overlap, or a natural pause

        // The kept speaker at this join = the track loudest on BOTH sides (max of
        // the per-track min-of-the-two-sides). A different speaker each side, or
        // only the other track loud, fails this — that's a turn or masking, not a
        // same-speaker choppy butt.
        let kept: TrackEnergy | null = null;
        let keptBoth = -Infinity, keptAEnd = -Infinity, keptBStart = -Infinity;
        for (const tr of clipTracks) {
          const ae = dbAt(tr, aEnd - NOTCH_EDGE_WIN, aEnd, ref);
          const bs = dbAt(tr, b.offset, b.offset + NOTCH_EDGE_WIN, ref);
          const both = Math.min(ae, bs);
          if (both > keptBoth) { keptBoth = both; kept = tr; keptAEnd = ae; keptBStart = bs; }
        }
        if (!kept || keptBoth <= NOTCH.loudDb) continue; // no single speaker loud both sides → not a no-breath join

        // Deepest dip on the kept track within [aEnd, min(aEnd+W, b.offset)] — a
        // breath a snap could land on to restore the missing beat.
        // NB: the dip search walks REMOVED material past A's end — that span was
        // cut from the comp but still exists in the sequence, so the sequence
        // clock covers it and the same mapping applies.
        let dipDb = Infinity, dipOff = 0;
        const hi = Math.min(aEnd + NOTCH_REACH, b.offset);
        for (let t: number = aEnd; t <= hi; t += 0.01) {
          const d = dbAt(kept, t - 0.005, t + 0.005, ref);
          if (d < dipDb) { dipDb = d; dipOff = t - aEnd; }
        }
        const usable = clearsNotch(keptAEnd, dipDb, NOTCH);
        // The same search on the other side: a breath just BEFORE B's start, in the removed
        // material, that B's start could move back to. Only an offer (the message and
        // `usableNotch` stay about A's side); used when A's side has none.
        let preDb = Infinity, preOff = 0;
        const lo = Math.max(b.offset - NOTCH_REACH, aEnd);
        for (let t: number = b.offset; t >= lo; t -= 0.01) {
          const d = dbAt(kept, t - 0.005, t + 0.005, ref);
          if (d < preDb) { preDb = d; preOff = b.offset - t; }
        }
        const preUsable = clearsNotch(keptBStart, preDb, NOTCH);
        // an edge may move only through audio with no words in it
        const postClean = usable && !speechIn(clipTracks, aEnd, aEnd + dipOff, ref);
        const preClean = preUsable && !speechIn(clipTracks, b.offset - preOff, b.offset, ref);

        found.push({
          compTime: starts[i + 1],
          speaker: kept.name,
          gap,
          aEndDb: keptAEnd,
          bStartDb: keptBStart,
          usable,
          db: dipDb,
          off: dipOff,
          srcStart: aEnd,
          srcEnd: b.offset,
          aId: taus[i].id,
          bId: taus[i + 1].id,
          preUsable: preClean,
          postClean,
          preOff,
        });
      }

      // Largest removed gap first; cap per comp.
      for (const f of found.sort((a, b) => b.gap - a.gap).slice(0, TOP_N_PER_COMP)) {
        const notchStr = f.usable
          ? `breath dip ${f.db.toFixed(0)}dB @+${f.off.toFixed(2)}s reachable`
          : `no usable breath dip (best ${f.db.toFixed(0)}dB)`;
        issues.push({
          rule: "tau-suspect-seam",
          severity: "warn",
          at: atComp(asComp(f.compTime)),
          message: `no-breath seam on ${f.speaker} — ${f.gap.toFixed(2)}s removed, ${f.aEndDb.toFixed(0)}dB→${f.bStartDb.toFixed(0)}dB, ${notchStr}`,
          location: `composition "${compName}"`,
          fixable: false, // suspicion — editorial; never auto-fix
          data: {
            compName,
            compTime: f.compTime,
            speaker: f.speaker,
            gap: f.gap,
            usableNotch: f.usable,
            // only when the breath is far enough out to be a move at all, and short of the next clip
            ...(f.postClean && f.off >= 0.03 && f.off < f.gap - 0.02
              ? { moveEdge: { tauId: f.aId, edge: "end" as const, toSrcTime: plus(f.srcStart, f.off), by: f.off, why: `out to the breath ${f.off.toFixed(2)} s past the cut` } }
              : f.preUsable && f.preOff >= 0.03 && f.preOff < f.gap - 0.02
                ? { moveEdge: { tauId: f.bId, edge: "start" as const, toSrcTime: plus(f.srcEnd, -f.preOff), by: f.preOff, why: `back to the breath ${f.preOff.toFixed(2)} s before the cut` } }
                : {}),
            // The removed span (sequence clock) — the join's stable identity for
            // FST ignores; comp times shift with every upstream edit, these don't.
            ...seqSpan(asSeq(f.srcStart), asSeq(f.srcEnd)), // the seam's two clip edges, on the clips' ref clock
          },
        });
      }
    }
    return issues;
  },
});
