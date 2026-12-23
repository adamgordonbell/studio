/**
 * clip-edge.ts — a cut edge that reads back as itself.
 *
 * A piece of a clip is stored as offset + duration, and everything after (the action log's
 * bands, the undo, the redo) reads its end back as `offset + duration`. For a cut asked at `x`
 * the piece from `from` has duration `x - from`, and `from + (x - from)` is not always `x` (far
 * from `from` it is an ulp or a few off). The undo then records that read-back end, the redo
 * cuts there, and the redo's pieces differ from the silence's in the last bits.
 *
 * `settledEdge(from, x)` is the edge, within a few ulps of `x`, that reads back as itself: with
 * `d = e - from`, `from + d === e`. A cut placed there is laid the same way every time it is
 * asked for again, so silence, undo and redo agree to the bit.
 */
import { plus, type Clocked } from "./clock-types.js";

export function settledEdge<T extends Clocked>(from: T, x: T): T {
  let e = x;
  for (let k = 0; k < 8; k++) {
    const back = plus(from, e - from);
    if (back === e) return e;
    e = back;
  }
  return e;
}
