/**
 * write-request.ts — what one write to the FST server asks for.
 *
 * Every write route (`/edit/*`, `/undo`, `/redo`) asks for exactly one thing. The server reads the
 * request into one `WriteRequest` before anything is queued, and `kind` says which edit it computes
 * when the write's turn comes. Except for `edit`, a request names its target and the edit itself is
 * worked out then, against the document as the writes ahead of it left it.
 *
 * Types and pure functions only: reading a body is read-body.ts's, working out its edits
 * write-plan.ts's, applying them cli/fst/write-pipeline.ts's.
 */

import type { CompEditSpec } from "../comp-edits.js";
import type { FillerPool, PoolBand } from "../remove-fillers-edits.js";
import type { SpreadSpec } from "../spread-edits.js";
import type { CompRangeDeleteSpec, FstEdit, TrackRedactRangeSpec, TrackRedactSpan } from "./edits.js";
import { musicSays } from "./music-edits.js";
import type { ReversalKind } from "./resolved.js";
import type { SilenceScope } from "./routes.js";

export type WriteRequest =
  /** reverse the newest row of the action log that can be undone / redone */
  | { kind: "undo" }
  | { kind: "redo" }
  /** one inline edit (trim, cut, redact …) */
  | { kind: "edit"; edit: FstEdit }
  /** cut every filler of one reviewed pool, as one commit, in one confidence band or those the pool takes */
  | { kind: "remove-pool"; comp: string; pool: FillerPool; conf: PoolBand }
  /** part two speakers who collide: silence at the phrase edges on both tracks */
  | { kind: "spread"; spread: Omit<SpreadSpec, "labelsDir"> }
  /** delete a composition-time range, splitting clips as needed */
  | { kind: "delete-range"; range: CompRangeDeleteSpec }
  /** silence a sequence-time range on one track */
  | { kind: "silence-range"; range: TrackRedactRangeSpec }
  /** silence many words, each on its speaker's own track, as one write; every one is a row of its own in History */
  | { kind: "silence-fillers"; spans: TrackRedactSpan[] }
  /** reverse one action-log row, by entry id; `with`: and these in the same write */
  | { kind: "revert"; id: string; with?: string[]; run?: undefined }
  /** … or all of a run that is still in effect */
  | { kind: "revert"; run: string }
  /** every open sliver in one comp, each by its plan (absorb / delete / dismiss / leave) */
  | { kind: "resolve-slivers"; comp: string }
  /** one planned gap, named as its tau-silence row is, or every un-dismissed gap in the comp as one commit */
  | { kind: "trim-silence"; comp: string; gaps: SilenceScope }
  /** a list of clip edits (`descript edit-comp`), each on what the one before it left; the clips are named as they were before any */
  | { kind: "edit-comp"; comp: string; specs: CompEditSpec[]; byIndex?: true }
  /** every repair the project's own damage has (lib/mend.ts), as one write */
  | { kind: "repair" };

/** Which write it is, without the details its label carries: an inline edit goes by its own op. */
export type WriteName = Exclude<WriteRequest["kind"], "edit"> | FstEdit["op"];

/** The op name a write goes by: in the reply, the action log, History and `lastWrite`. Some
 *  carry details after a colon, so ask `isWriteOf` which write a label is, never `===`. A reversal is
 *  renamed `revert:<op>` once the row it reverses is found. */
export type OpLabel =
  | Exclude<WriteName, "remove-pool" | "spread" | "space" | "music">
  | `space:${string}`
  | `split:${string}`
  | `music:${string}`
  | `remove-pool:${string}`
  | `spread:${string}`
  | `revert:${string}`
  /** the server's own write, no request behind it: the return gate's reset on load */
  | "return-gate";

export function opLabel(r: WriteRequest): OpLabel {
  switch (r.kind) {
    case "edit": {
      const e = r.edit;
      if (e.op === "space") return `space:${"before" in e.at ? `${e.seconds.toFixed(2)} s put in` : e.seconds > 0 ? `made ${e.seconds.toFixed(2)} s` : "taken out"}`;
      if (e.op === "music") return `music:${musicSays(e.change)}`;
      return e.op === "split" && e.space ? `split:${e.space.toFixed(2)} s of space put in` : e.op;
    }
    case "remove-pool":
      return `remove-pool:${r.pool}${r.conf === "pool" ? "" : `:${r.conf}`}`;
    case "spread":
      return `spread:${r.spread.first}→${r.spread.second}`;
    case "undo":
    case "redo":
    case "delete-range":
    case "silence-range":
    case "silence-fillers":
    case "revert":
    case "resolve-slivers":
    case "trim-silence":
    case "edit-comp":
    case "repair":
      return r.kind;
  }
}

/** Is `label` the label of a `name` write? ⌘Z and ⌘⇧Z are renamed like any other reversal, so a
 *  `revert:<op>` label can be any of the three. */
export function isWriteOf(label: OpLabel, name: WriteName): boolean {
  if (label.startsWith("revert:")) return name === "undo" || name === "redo" || name === "revert";
  return label.split(":", 1)[0] === name;
}

/** Which reversal the write is, null when it is a forward edit. */
export function reversalOf(r: WriteRequest): ReversalKind | null {
  return r.kind === "undo" || r.kind === "redo" || r.kind === "revert" ? r.kind : null;
}
