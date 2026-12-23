/**
 * fst/sliver-plan.ts — what to do with one tau-suspect-sliver, decided from the labeling.
 *
 * The sliver rule's geometry (wordless, under 0.5s) cannot tell the kinds apart. On
 * one project (2026-10-30) the census of every comp came out as three populations plus a remainder,
 * and each has one right move:
 *
 *   absorb  — a build gap: silence with a neighbour whose own adjacent source is silence too.
 *             Length-preserving, inaudible (lib/fst/absorb.ts holds the two gates). ~100 per
 *             built comp, and the reason a batch exists at all.
 *   delete  — trim residue: under DELETE_MAX and ORPHANED, i.e. its source continues from
 *             neither neighbour. That is the fold's TRIM_MIN stub — the clip the user dragged
 *             a handle all the way across. It usually carries a chip of the cut word (a click
 *             in the edit), and the comp shortening by 30ms is below hearing. Every one
 *             resolved by hand on a real project went this way. A stub that CONTINUES a neighbour's
 *             audio is not residue — deleting it would take a bite out of running speech —
 *             so contiguity is the guard, not length alone.
 *   keep    — silence that cannot be absorbed (a neighbour would grow into words, or is struck). Silence
 *             joined to silence is inaudible, so it is harmless as it stands: dismissed, not
 *             removed, because removing it would only tighten the pause it sits in.
 *   listen  — anything else: voiced and long enough to be a breath or a word fragment. The
 *             only call that needs an ear.
 *
 * Tiles are the same silence map absorb uses (keyed by the mediaRefId comp taus cite, already
 * lifted to that clock). A span the labeling does not cover counts as NOT silent, so missing
 * labels push a sliver towards `listen`, never towards a silent dismissal.
 *
 * The rule's pause verdict (`pause`, lib/pause-piece.ts) narrows `keep`: silence the labels
 * show on the combined map is kept only when the clip is not known to fail the pause tests (a
 * clip out of source order, or with a cut word's start on one track, goes to `listen` with the
 * reason). A wordless clip of SLIVER_MAX or longer — reported only when it fails those tests —
 * is never absorbed or deleted here: always `listen`.
 */

import { SAME_EDGE_S } from "../close-seam.js";
import type { Tau } from "../types.js";
import { renderedDuration } from "../coordinate-clock.js";
import { plus } from "../clock-types.js";
import type { LabelsByRef } from "../label-lift.js";
import { absorbOfferFor, silentOn, type AbsorbOffer } from "./absorb.js";
import { SLIVER_MAX } from "../pause-piece.js";

export type SliverAction = "absorb" | "delete" | "keep" | "listen";

export interface SliverPlan {
  action: SliverAction;
  /** one line for the panel badge's hover and the CLI's sample */
  why: string;
  /** present when action === "absorb" */
  absorb?: AbsorbOffer;
}

/** Longest orphan stub deleted outright. TRIM_MIN is 30ms. In the 2026-10-30 census no BUILT
 *  comp (two real pre-edit drafts) had a sliver under 50ms — build gaps
 *  start around 50ms and absorb handles them — so everything below it was made by hand-trimming. */
export const DELETE_MAX = 0.05;

export function planSliver(
  taus: readonly Tau[],
  sliverTauId: string,
  tiles: LabelsByRef,
  /** the finding's pause verdict (`pause` / `pauseWhy` on its data), when it has one */
  pause?: { pause?: boolean; pauseWhy?: string },
): SliverPlan | null {
  const idx = taus.findIndex((t) => t.id === sliverTauId);
  const seg = idx >= 0 ? taus[idx].audioSegment : undefined;
  if (!seg?.mediaRefId || seg.duration == null) return null;
  const s0 = seg.offset, s1 = plus(seg.offset, seg.duration);
  const rendered = renderedDuration(seg);
  const notPause = pause?.pause === false ? `not a clean pause (${pause.pauseWhy ?? "fails the pause tests"})` : null;
  if (rendered >= SLIVER_MAX) return { action: "listen", why: `${rendered.toFixed(2)}s with no words, ${notPause ?? "not a clean pause"} — needs an ear` };

  const offer = absorbOfferFor(taus, sliverTauId, tiles);
  if (offer) return { action: "absorb", why: `silence — ${offer.side === "prev" ? "previous" : "next"} clip grows over it, length unchanged`, absorb: offer };

  // Contiguous = a neighbour on the same ref whose source edge meets the sliver's.
  const meets = (j: number, side: "prev" | "next") => {
    const a = taus[j]?.audioSegment;
    if (!a?.mediaRefId || a.mediaRefId !== seg.mediaRefId || a.duration == null) return false;
    return Math.abs(side === "prev" ? s0 - (a.offset + a.duration) : a.offset - s1) <= SAME_EDGE_S;
  };
  const orphan = !meets(idx - 1, "prev") && !meets(idx + 1, "next");
  const labelled = seg.mediaRefId in tiles;
  const silent = silentOn(tiles, seg.mediaRefId, s0, s1);
  const ms = `${Math.round(rendered * 1000)}ms`;

  if (orphan && rendered < DELETE_MAX) return { action: "delete", why: `${ms} trim stub, continues neither neighbour${labelled && !silent ? " — carries a chip of cut audio" : ""}` };
  if (silent && notPause) return { action: "listen", why: `${ms} of labelled silence, but ${notPause} — needs an ear` };
  if (silent) return { action: "keep", why: `${ms} of silence between cuts — harmless; no neighbour can grow over it${taus[idx - 1]?.isBlocked || taus[idx + 1]?.isBlocked ? ": a clip beside it is struck" : " without taking in words"}` };
  return { action: "listen", why: labelled ? `${ms} of ${orphan ? "isolated " : ""}voice — a breath or a word fragment; needs an ear` : `${ms}, no labeling here — needs an ear` };
}
