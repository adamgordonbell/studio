/**
 * lib/close-seam.ts — which seam of a clip can be closed: the one decision behind tau-cut-sound's
 * "seam closable" offer and `descript edge --to seam`.
 *
 * A seam is where a clip meets the clip right beside it, both playing the same recording, with some
 * of it removed between. Closing it moves the clip's edge out to where the other one plays, so the
 * two run on and the cut is gone. A silence or a clip of another recording between them means there
 * is no seam: moving the edge would leave the cut and only play the removed material again.
 */

import type { Tau } from "./types.js";
import { CLOSE_SEAM_MAX_S } from "./offer.js";
import { wordsInSpan, type TimeOf } from "./word-slice.js";

/** s — two edges on one recording this close are one edge: the clips run on, and nothing is cut
 *  between them. Edges written by different producers differ by float error and rounding, well under
 *  a frame. At exactly this apart they still are. */
export const SAME_EDGE_S = 0.02;

type Clock = NonNullable<NonNullable<Tau["audioSegment"]>["offset"]>;
type SeamTau = { audioSegment?: Pick<NonNullable<Tau["audioSegment"]>, "mediaRefId" | "offset" | "duration"> | null };

export interface Seam {
  /** where the neighbour's near edge is, on the recording's clock: where closing puts this edge */
  to: Clock;
  /** seconds of the recording removed between the two; negative = the neighbour plays material
   *  from the other side of this edge (a reorder), so there is nothing to close */
  gap: number;
}

/** The seam at one edge of clip `i` of a composition's list, or null when the clip beside it there
 *  does not play the same recording. */
export function seamBeside(taus: readonly SeamTau[], i: number, edge: "start" | "end"): Seam | null {
  const me = taus[i]?.audioSegment;
  const nb = taus[edge === "start" ? i - 1 : i + 1]?.audioSegment;
  if (me?.offset == null || !me.mediaRefId || nb?.mediaRefId !== me.mediaRefId || nb.offset == null) return null;
  if (edge === "end") return { to: nb.offset, gap: nb.offset - (me.offset + (me.duration ?? 0)) };
  const to = (nb.offset + (nb.duration ?? 0)) as Clock;
  return { to, gap: me.offset - to };
}

export const isClosable = (s: Seam): boolean => s.gap >= 0 && s.gap <= CLOSE_SEAM_MAX_S;

/** The words that come back when this edge of a clip moves out to `to`: those the clip then holds and did
 *  not. "" when only a breath, a pause or the rest of a word it has already does. */
export function wordsBack<W extends { startTime: number; endTime: number; formatted?: string }>(words: W[], [a, b]: readonly [TimeOf<W>, TimeOf<W>], edge: "start" | "end", to: TimeOf<W>): string {
  const had = new Set(wordsInSpan(words, a, b));
  const has = edge === "end" ? wordsInSpan(words, a, to) : wordsInSpan(words, to, b);
  return has.filter((w) => !had.has(w)).map((w) => w.formatted ?? "").join(" ").trim();
}

/** The seam at an edge someone asked to close, or an error that says why it cannot be. */
export function seamToClose(taus: readonly SeamTau[], i: number, edge: "start" | "end"): Seam {
  const s = seamBeside(taus, i, edge);
  if (!s) throw new Error(`no seam to close: what plays right ${edge === "start" ? "before" : "after"} this clip is not the same recording`);
  if (s.gap < -1e-3) throw new Error("no seam to close: the neighbouring clip plays later material");
  if (s.gap > CLOSE_SEAM_MAX_S) throw new Error(`that seam is ${s.gap.toFixed(2)} s, wider than a close (${CLOSE_SEAM_MAX_S} s): give the time the edge should go to`);
  return s;
}
