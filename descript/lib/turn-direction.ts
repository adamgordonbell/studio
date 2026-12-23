/**
 * turn-direction.ts — the shape of a turn where two speakers overlap (tau-crosstalk decides it),
 * and which of the two a spread lets play first.
 */

export type Turn = "floor-switch" | "yield" | "interjection";
/** Floor-switch subtypes. takeover: the interloper takes the floor and the holder gives
 *  way. both-continue: both keep talking (contested). finishing-speaker: the "interloper"
 *  had the floor and is finishing while the other came in early — the rule's
 *  holder/interloper labels read BACKWARDS for these (the incoming speaker has more
 *  word-mass in the window). */
export type TurnSub = "takeover" | "both-continue" | "finishing-speaker";

/** The spread direction the turn implies: the speaker who holds / finishes the floor
 *  plays first, the one coming in moves after. For takeover, both-continue and yield
 *  that's first = holder, second = interloper; for finishing-speaker the rule's
 *  "interloper" is the outgoing speaker, so it reverses (the early starter waits). */
export function turnDirection(sub: TurnSub | undefined, holder: string, interloper: string): { first: string; second: string } {
  return sub === "finishing-speaker" ? { first: interloper, second: holder } : { first: holder, second: interloper };
}
