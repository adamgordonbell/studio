/**
 * offer.ts — the ready-made fixes a lint finding can carry.
 *
 * An OFFER is an edit a rule has already worked out for its finding: apply it as it stands and the
 * problem at that spot is dealt with. A finding may carry none, one, or several to choose between.
 * The rules make them, the server sends them on `/lint` rows (lib/fst/routes.ts), and the Problems
 * panel and `descript problems` show and apply them. A short clip's `AbsorbOffer` is declared with
 * the code that works it out (lib/fst/absorb.ts).
 *
 * The browser client imports this file, so it imports types only.
 */

import type { RefT, SeqT, TrackT } from "./clock-types.js";
import type { TrackName } from "./id-types.js";

/** Move one edge of one clip to a better place to cut, so the clip starts or ends a little earlier
 *  or later. No other clip is touched. */
export interface MoveEdgeOffer {
  tauId: string;
  edge: "start" | "end";
  /** where the edge goes, on the clip's own ref clock (what /edit/trim takes) */
  toSrcTime: RefT;
  /** how far that is, in seconds; always positive */
  by: number;
  /** the move in words, for the label ("out to the breath 0.12 s past the cut") */
  why: string;
}

/** The move takes sound away: the edge goes INTO its clip. Otherwise it goes out, and that much of the
 *  removed audio plays again. `by` has no sign, so the rule's own words are what says it. */
export const movesIn = (m: Pick<MoveEdgeOffer, "why">): boolean => m.why.startsWith("in ");

/** Where the edge is before the move, on the clock of `toSrcTime`. */
export const movedFrom = (m: MoveEdgeOffer): number =>
  (m.edge === "end") === movesIn(m) ? m.toSrcTime + m.by : m.toSrcTime - m.by;

/** Part two speakers who collide by adding silence to their tracks: `first` keeps their timing and
 *  `second` is moved `d` seconds later, so they no longer play over each other. The span to part is
 *  the finding's own. */
export interface SpreadOffer {
  first: string;
  second: string;
  d: number;
}

/** The spread that takes the other speaker's sound out of a cut. Unlike a plain `SpreadOffer` it
 *  brings its own span, because the finding's span is only the instant of the cut. */
export interface SpreadOutOffer extends SpreadOffer {
  /** the stretch to part, in sequence time; s0, s1 and overlap are what /edit/spread takes */
  s0: SeqT;
  s1: SeqT;
  /** how far the other speaker's sound runs past the cut into the clip, in seconds */
  overlap: number;
}

/** Silence one speaker from s0 to s1 on their own track; everyone else plays on and nothing moves.
 *  The times are on that speaker's track (what /edit/redact takes), so the silence holds wherever
 *  that stretch of the recording is used. */
export interface MuteSpan {
  speaker: TrackName;
  s0: TrackT;
  s1: TrackT;
}

/** Seconds: the widest seam that may be closed, i.e. the most removed material that may play again
 *  when a clip's edge is dragged out to meet its neighbour. Up to here the two clips become
 *  contiguous and the cut stops existing rather than merely sounding better. Beyond it you are
 *  replaying real removed speech, an editorial decision rather than a repair. */
export const CLOSE_SEAM_MAX_S = 0.5;
