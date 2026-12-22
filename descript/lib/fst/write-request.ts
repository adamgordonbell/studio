/**
 * write-request.ts — what one write to the FST server asks for.
 *
 * Every write route (`/edit/*`, `/undo`, `/redo`) asks for exactly one thing. The server reads the
 * request into one `WriteRequest` before anything is queued, and `kind` says which edit it computes
 * when the write's turn comes. Except for `edit`, a request names its target and the edit itself is
 * worked out then, against the document as the writes ahead of it left it.
 *
 * Types and pure functions only: reading a body and applying the edit are cli/fst-serve.ts's.
 */

import type { RemoveFillersOptions, FillerPool } from "../remove-fillers-edits.js";
import type { SpreadSpec } from "../spread-edits.js";
import type { CompRangeDeleteSpec, FstEdit, TrackRedactRangeSpec } from "./edits.js";
import type { ReversalKind } from "./resolved.js";

export type WriteRequest =
  /** reverse the newest row of the action log that can be undone / redone */
  | { kind: "undo" }
  | { kind: "redo" }
  /** one inline edit (trim, cut, redact …) */
  | { kind: "edit"; edit: FstEdit }
  /** cut every filler of one reviewed pool, as one commit; `conf` keeps to one confidence band */
  | { kind: "remove-pool"; comp: string; pool: FillerPool; conf?: RemoveFillersOptions["conf"] }
  /** part two speakers who collide: silence at the phrase edges on both tracks */
  | { kind: "spread"; spread: Omit<SpreadSpec, "labelsDir"> }
  /** delete a composition-time range, splitting clips as needed */
  | { kind: "delete-range"; range: CompRangeDeleteSpec }
  /** silence a sequence-time range on one track */
  | { kind: "silence-range"; range: TrackRedactRangeSpec }
  /** reverse one action-log row, by entry id */
  | { kind: "revert"; id: string }
  /** every open sliver in one comp, each by its plan (absorb / delete / dismiss / leave) */
  | { kind: "resolve-slivers"; comp: string }
  /** one planned gap (s0/s1/run name it: the tau-silence row's identity) or, without a span, every
   *  un-dismissed gap in the comp as one commit */
  | { kind: "trim-silence"; comp: string; s0?: number; s1?: number; run?: [number, number] };

/** The op name a write goes by: in the reply, the action log, History and `lastWrite`. The client
 *  compares these strings. A reversal is renamed `revert:<op>` once the row it reverses is found. */
export function opLabel(r: WriteRequest): string {
  switch (r.kind) {
    case "edit":
      return r.edit.op;
    case "remove-pool":
      return `remove-pool:${r.pool}${r.conf ? `:${r.conf}` : ""}`;
    case "spread":
      return `spread:${r.spread.first}→${r.spread.second}`;
    case "undo":
    case "redo":
    case "delete-range":
    case "silence-range":
    case "revert":
    case "resolve-slivers":
    case "trim-silence":
      return r.kind;
  }
}

/** Which reversal the write is, null when it is a forward edit. */
export function reversalOf(r: WriteRequest): ReversalKind | null {
  return r.kind === "undo" || r.kind === "redo" || r.kind === "revert" ? r.kind : null;
}
