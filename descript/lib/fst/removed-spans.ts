/**
 * fst/removed-spans.ts — the REVERSE of the track-redact builder.
 *
 * `buildTrackRedactEdit` (edits.ts) turns a RedactSpec into a gain:0 SPACER tau flanked by
 * remnant audio taus (length-preserving). This module reads that state back out: given a
 * track's tau timeline it returns one `RemovedSpan` per spacer — the silenced output span
 * AND the underlying raw-file span the silence hides (what `/peaks?raw=1` reads). It is the
 * single place the UI's "there is a redact here" inference lives; every consumer (the mask
 * painter, the reveal, the ✕-delete, the edge geometry) can derive from these instead of
 * each re-walking the taus.
 *
 * The raw span comes straight from the flanking audio taus' `offset`/`duration` (source
 * clock) — no scene mapping needed. The builder's construction guarantees the invariant
 * `spacer.duration === fR − fL` (the source length hidden), so the BASE CASES round-trip:
 *   - redact to the very END drops the right remnant → single left neighbour → fR = fL + dur
 *   - redact from the very START drops the left remnant → single right neighbour → fL = fR − dur
 * Both reconstitute the exact silenced source span from the one neighbour that survives.
 *
 * Pure + dependency-free (Tau[] in, plain objects out) so it round-trips against
 * `applyFstEdit` in a unit test — see test/fst-removed-spans.test.ts.
 */

import type { Tau } from "../types.js";
import type { TrackRefId } from "../id-types.js";

export interface RemovedSpan {
  /** Index of the gain:0 spacer tau in the timeline. */
  tauIndex: number;
  /** The track this span belongs to (echoed from the caller for convenience). */
  trackMediaRefId: TrackRefId | null;
  /** Output/sequence span the spacer occupies (seconds, this track's seq clock). */
  seq: [number, number];
  /** Underlying RAW-file span the silence hides — the coordinate `/peaks?raw=1` reads.
   *  Reconstituted from the one surviving neighbour + spacer length for the start/end
   *  base cases. `null` only for a lone spacer (a whole clip silenced — no source
   *  anchor survives on either side). */
  raw: [number, number] | null;
  /** No audio neighbour before / after the spacer — the redact-from-start / redact-to-end
   *  base cases (also true at the timeline extremities). */
  openStart: boolean;
  openEnd: boolean;
  /** Both neighbours exist but are source-DISCONTIGUOUS (the spacer sits between two
   *  different clips, e.g. a tail-redact of clip A immediately followed by clip B). `raw`
   *  is LEFT-anchored by convention and may name the wrong clip's audio — geometry alone
   *  can't disambiguate which side the redact came from. False for every clean case. */
  ambiguous: boolean;
}

const seg = (t: Tau) => t.audioSegment;
const isSpacer = (t: Tau): boolean => { const a = seg(t); return !!a && !a.mediaRefId && (a.gain ?? 1) === 0; };
const isAudio = (t: Tau): boolean => { const a = seg(t); return !!a && !!a.mediaRefId; };
/** output/sequence duration of a tau (source duration ÷ speed). */
const outDur = (t: Tau): number => { const a = seg(t); return (a?.duration ?? 0) / (a?.speed || 1); };

/**
 * Extract every removed (silenced) span from a track's tau timeline — the mirror of
 * `buildTrackRedactEdit`. `trackMediaRefId` is echoed onto each result for the caller.
 */
export function extractRemovedSpans(taus: Tau[], trackMediaRefId: TrackRefId | null = null): RemovedSpan[] {
  const out: RemovedSpan[] = [];
  const EPS = 1e-4;
  let pos = 0; // running seq position
  for (let k = 0; k < taus.length; k++) {
    const t = taus[k];
    const od = outDur(t);
    if (isSpacer(t)) {
      const dur = seg(t)!.duration ?? 0; // the silenced SOURCE length (builder sets duration = s1−s0)
      // nearest AUDIO tau on each side (skip any intervening spacers)
      let L: Tau | null = null, R: Tau | null = null;
      for (let i = k - 1; i >= 0; i--) if (isAudio(taus[i])) { L = taus[i]; break; }
      for (let i = k + 1; i < taus.length; i++) if (isAudio(taus[i])) { R = taus[i]; break; }
      const fLleft = L ? (seg(L)!.offset ?? 0) + (seg(L)!.duration ?? 0) : null; // left neighbour's source END
      const fRright = R ? seg(R)!.offset ?? 0 : null;                           // right neighbour's source START
      let raw: [number, number] | null = null;
      let ambiguous = false;
      const contiguous =
        fLleft != null && fRright != null &&
        Math.abs(fLleft + dur - fRright) <= EPS &&
        seg(L!)!.mediaRefId === seg(R!)!.mediaRefId;
      if (contiguous) {
        raw = [fLleft, fRright];                 // mid-clip redact: both neighbours agree
      } else if (fLleft != null) {
        raw = [fLleft, fLleft + dur];              // left-anchored (redact-to-end, or default)
        ambiguous = fRright != null;               // both present but discontiguous → wrong-clip risk
      } else if (fRright != null) {
        raw = [fRright - dur, fRright];            // right-anchored (redact-from-start)
      }
      out.push({
        tauIndex: k,
        trackMediaRefId,
        seq: [pos, pos + od],
        raw,
        openStart: L == null,
        openEnd: R == null,
        ambiguous,
      });
    }
    pos += od;
  }
  return out;
}

/** The removed span whose seq range contains `t` (or best-overlaps [t,tEnd]); null if none.
 *  Convenience for the source-lane reveal / ✕ lookups. */
export function removedSpanAt(spans: RemovedSpan[], t: number, tEnd: number = t): RemovedSpan | null {
  const E = 1e-4;
  for (const s of spans) if (t >= s.seq[0] - E && tEnd <= s.seq[1] + E) return s;
  return null;
}
