/**
 * fst/absorb.ts — resolving a sliver into a neighbour instead of deleting it.
 *
 * A tau-suspect-sliver is trim residue: a sub-0.5s wordless clip the fold's TRIM_MIN left
 * behind when a drag went all the way across. The existing resolve deletes it, and the
 * composition shortens by its length. That is right when the residue is unwanted, and wrong
 * when the pause it occupies is wanted — which happens, because micro-editing leaves these
 * inside beats the editor placed on purpose. Deleting then closes a gap nobody asked to close.
 *
 * ABSORB is the length-preserving resolve: drop the sliver AND grow a neighbouring clip's
 * edge by exactly the sliver's rendered duration, into that neighbour's own adjacent source.
 * Same comp length, ONE seam where there were two, and the pause becomes the neighbour's
 * continuous room tone rather than a spliced-in fragment. Strictly fewer discontinuities
 * than either deleting or leaving it.
 *
 * WHY IT IS SOUND ONLY UNDER TWO SILENCE GATES. The audio does change: the sliver's samples
 * are replaced by the neighbour's trailing (or leading) samples. That substitution is
 * inaudible exactly when both spans are silence — room tone for room tone. So this offers
 * itself only when the labeling says BOTH:
 *   - the sliver's own span is silence, and
 *   - the span the neighbour would grow into is silence.
 * Either gate failing means the swap would be audible — a breath traded for a plosive tail,
 * a held beat traded for the top of a word — and no offer is made. `silence` here is the
 * labeler's own classification (kind === "silence"), not an energy threshold invented here,
 * so the gate agrees with what the fold draws and what the filler pools already trust.
 *
 * PURE, and given labels already lifted to SEQUENCE time: composition taus carry
 * sequence-timeline offsets, not raw source time, and mixing the two clocks is the standing
 * bug in this area. The caller does the lift (fst-serve's labelsToSequence) and passes the
 * result, so this module never has to know which clock it is looking at.
 */

import type { Tau } from "../types.js";
import { renderedDuration } from "../coordinate-clock.js";
import { plus, type RefT, recordedLen } from "../clock-types.js";

/** The labeler's tiles, already lifted to the clock the comp taus use. */
export interface SilenceTile {
  kind: string;
  start: number;
  end: number;
}

/** A ready-made absorb, in the same shape tau-cut-sound's "close seam" offer uses: name
 *  the clip and the edge, and give the source time to drag that edge to. */
export interface AbsorbOffer {
  /** the neighbour that grows (NOT the sliver) */
  tauId: string;
  /** which of the neighbour's edges moves */
  edge: "start" | "end";
  /** where that edge lands, in the neighbour's own ref clock */
  toSrcTime: RefT;
  /** which side of the sliver the neighbour sits on — for the button's wording */
  side: "prev" | "next";
  /** how much the neighbour grows (= the sliver's rendered duration) */
  gainS: number;
}

/** Tolerance for "this span is inside that tile". Label edges and tau offsets are floats
 *  from different producers, so an exact containment test fails on the last bit. 1ms is
 *  well under anything audible and well over the drift. */
const EPS = 1e-3;

/** Is [s0,s1) entirely covered by tiles the labeler called silence?
 *
 *  Coverage must be CONTIGUOUS, not merely "no non-silence tile overlaps": an unlabelled
 *  hole is not evidence of silence, it is absence of evidence, and treating it as silence
 *  is how a label gap becomes an audible edit. Returns false when the labeling does not
 *  reach this span at all — the same refusal `spread` makes on a label hole. */
export function isSilentSpan(tiles: readonly SilenceTile[], s0: number, s1: number): boolean {
  if (!(s1 > s0)) return false;
  let at = s0;
  for (const t of tiles) {
    if (t.end <= at + EPS) continue; // entirely before the point we still need covered
    if (t.start > at + EPS) return false; // gap in the labeling — refuse
    if (t.kind !== "silence") return false;
    at = t.end;
    if (at >= s1 - EPS) return true;
  }
  return false;
}

/** A composition tau reduced to what this decision needs. */
interface Clip {
  id: string;
  mediaRefId: string;
  offset: RefT;
  duration: number;
  speed: number;
}

function asClip(tau: Tau): Clip | null {
  const a = tau.audioSegment;
  if (!a?.mediaRefId || a.offset == null || a.duration == null) return null;
  return { id: tau.id, mediaRefId: a.mediaRefId, offset: a.offset, duration: a.duration, speed: a.speed || 1 };
}

/**
 * Can this sliver be absorbed, and by which neighbour?
 *
 * `tiles` is keyed by mediaRefId — each clip's silence is judged on its OWN track, because
 * the two speakers' tracks are silent at different times and a comp interleaves them.
 *
 * Preference is the PREVIOUS clip's end edge over the next clip's start edge. Both are
 * equivalent in length and seam count, but growing forwards keeps the neighbour's own
 * decay running into the pause, which is what the ear expects after a phrase; growing the
 * next clip backwards prepends its room tone ahead of its attack, which is more likely to
 * expose a difference in floor between the two takes.
 *
 * Returns null when neither side qualifies — the caller then offers only Remove, which is
 * the honest outcome: nothing here is safe to do silently.
 */
export function absorbOfferFor(
  taus: readonly Tau[],
  sliverTauId: string,
  tiles: Readonly<Record<string, readonly SilenceTile[]>>,
): AbsorbOffer | null {
  const idx = taus.findIndex((t) => t.id === sliverTauId);
  if (idx < 0) return null;
  const sliver = asClip(taus[idx]);
  if (!sliver) return null;

  // Gate 1 — the sliver itself must be silence, on its own track. If it is not, its audio
  // is doing something, and swapping it for a neighbour's tone is an edit, not a no-op.
  const own = tiles[sliver.mediaRefId] ?? [];
  if (!isSilentSpan(own, sliver.offset, sliver.offset + sliver.duration)) return null;

  // The comp shortens by the sliver's RENDERED length, so that is what the neighbour must
  // give back. Source length and rendered length differ under speed≠1.
  const gainS = renderedDuration(sliver);
  if (!(gainS > 0)) return null;

  /** The nearest audio clip on `side`, skipping text-only taus. */
  const neighbour = (dir: -1 | 1): Clip | null => {
    for (let j = idx + dir; j >= 0 && j < taus.length; j += dir) {
      const c = asClip(taus[j]);
      if (c && taus[j].isBlocked) return null; // growing a struck clip gives back no time, and none may grow over one
      if (c) return c;
    }
    return null;
  };

  // Prefer growing the previous clip forward (see above).
  const prev = neighbour(-1);
  if (prev) {
    const from = plus(prev.offset, prev.duration);
    const to = plus(from, recordedLen(gainS, prev.speed)); // source length needed for gainS of comp time
    // Gate 2 — the span it would grow into must itself be silence, on ITS track.
    if (isSilentSpan(tiles[prev.mediaRefId] ?? [], from, to)) {
      return { tauId: prev.id, edge: "end", toSrcTime: to, side: "prev", gainS };
    }
  }
  const next = neighbour(1);
  if (next) {
    const from = next.offset;
    const to = plus(from, -recordedLen(gainS, next.speed));
    if (to >= 0 && isSilentSpan(tiles[next.mediaRefId] ?? [], to, from)) {
      return { tauId: next.id, edge: "start", toSrcTime: to, side: "next", gainS };
    }
  }
  return null;
}
