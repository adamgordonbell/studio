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
 * bug in this area. The caller does the lift (lib/label-lift.ts) and passes the
 * result, so this module never has to know which clock it is looking at.
 */

import type { Tau } from "../types.js";
import { renderedDuration } from "../coordinate-clock.js";
import { plus, type RefT, recordedLen } from "../clock-types.js";
import type { LabelsByRef } from "../label-lift.js";
import { isSilence } from "../tiling.js";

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

/** Is all of [s0, s1] silence, where a clip citing `ref` plays? A stretch the labels do not reach, or
 *  sound no label speaks for, is not evidence of silence: no. */
export const silentOn = (labels: LabelsByRef, ref: string, s0: RefT, s1: RefT): boolean => (ref in labels ? labels[ref].every(s0, s1, isSilence) : false);

const EPS = 1e-6; // s — the trim's own tolerance (edits.ts)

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
  tiles: LabelsByRef,
): AbsorbOffer | null {
  const idx = taus.findIndex((t) => t.id === sliverTauId);
  if (idx < 0) return null;
  const sliver = asClip(taus[idx]);
  if (!sliver) return null;

  // Gate 1 — the sliver itself must be silence, on its own track. If it is not, its audio
  // is doing something, and swapping it for a neighbour's tone is an edit, not a no-op.
  if (!silentOn(tiles, sliver.mediaRefId, sliver.offset, plus(sliver.offset, sliver.duration))) return null;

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

  const prev = neighbour(-1), next = neighbour(1);
  // Gate 2 — the span a clip would grow into must itself be silence, on ITS track, and none that the clip
  // past the sliver plays: an edge is not trimmed over another clip (edits.ts).
  const mayGrow = (clip: Clip, s0: RefT, s1: RefT, far: Clip | null): boolean =>
    silentOn(tiles, clip.mediaRefId, s0, s1) && !(far?.mediaRefId === clip.mediaRefId && far.offset < s1 - EPS && far.offset + far.duration > s0 + EPS);
  // Prefer growing the previous clip forward (see above).
  if (prev) {
    const from = plus(prev.offset, prev.duration);
    const to = plus(from, recordedLen(gainS, prev.speed)); // source length needed for gainS of comp time
    if (mayGrow(prev, from, to, next)) return { tauId: prev.id, edge: "end", toSrcTime: to, side: "prev", gainS };
  }
  if (next) {
    const from = next.offset;
    const to = plus(from, -recordedLen(gainS, next.speed));
    if (to >= 0 && mayGrow(next, to, from, prev)) return { tauId: next.id, edge: "start", toSrcTime: to, side: "next", gainS };
  }
  return null;
}
