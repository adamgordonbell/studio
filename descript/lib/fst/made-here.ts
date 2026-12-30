/**
 * made-here.ts — the edits a page can make by itself, with the builders the server runs: plain data, so that
 * one can be kept in the browser and made again on the document it was made on.
 *
 * In: a document and an edit. Out: the document it leaves, and the edit by its tape. Pure; what is kept, sent
 * and shown is lib/fst/outbox.ts's and client/edits-controller.ts's.
 */
import { applyEdits } from "../store/apply-edits.js";
import type { Edit } from "../store/types.js";
import type { ResolvedProject } from "../types.js";
import { capture } from "./commands/capture.js";
import type { Command, Made } from "./commands/command.js";
import { buildCompRangeDeleteEdits, buildFstEdits, type CompRangeDeleteSpec, type FstEdit, type TrackRedactRangeSpec } from "./edits.js";
import { trackSilenceEdits } from "./silence-preview.js";
import type { WriteName } from "./write-request.js";

/** Its `op` is the write's name, the rest is what the builder takes. */
export type LocalEdit =
  | Extract<FstEdit, { op: "trim" | "cut" | "redact" | "restore" | "remove-taus" | "space" | "split" | "music" }>
  | ({ op: "delete-range" } & CompRangeDeleteSpec)
  | ({ op: "silence-range" } & TrackRedactRangeSpec);

export type MadeHere =
  | LocalEdit
  /** the server's own plan, for the document it was made for */
  | { op: "undo" | "redo"; edits: Edit[] }
  /** an edit of this page taken back while the server cannot say how: to the document before it, by its hash */
  | { op: "undo"; to: string };

export function buildLocal(w: ResolvedProject, e: LocalEdit): Edit[] {
  if (e.op === "delete-range") return buildCompRangeDeleteEdits(w, e);
  if (e.op === "silence-range") return trackSilenceEdits(w, e); // the call the lane's preview reads back (silence-preview.ts)
  return buildFstEdits(w, e);
}

/** The document an edit leaves. `left`: a document by its hash, when the page still has it. Throws when the
 *  edit cannot be made on this one. */
export function makeHere(on: ResolvedProject, e: MadeHere, left: (hash: string) => ResolvedProject | undefined): ResolvedProject {
  if ("to" in e) {
    const before = left(e.to);
    if (!before) throw new Error("the document before the edit is not here any more");
    return applyEdits(before, [], { share: true }); // as any write leaves it, an undo too
  }
  return applyEdits(on, "edits" in e ? e.edits : buildLocal(on, e), { share: true });
}

/** The edit by its tape; null for one that can only be made on the document it was made on. */
export function tapeOf(on: ResolvedProject, e: MadeHere, made: Made, before: readonly Command[]): Command | null {
  if ("to" in e || "edits" in e) return null;
  const c = capture(on, e.op === "delete-range" ? { kind: e.op, range: e } : e.op === "silence-range" ? { kind: e.op, range: e } : { kind: "edit", edit: e }, made, before);
  return c.is === "command" ? c.command : null;
}

/** Every write a page has, and why the server has to make it; null for one the page makes itself. */
export const NEEDS_SERVER = {
  trim: null, cut: null, redact: null, restore: null, "remove-taus": null, space: null, split: null, music: null, "delete-range": null, "silence-range": null,
  undo: null, redo: null, // as far as a plan or the page's own edits reach
  merge: "which clips are joined is worked out on the server",
  absorb: "it is two edits the server makes as one",
  spread: "how much silence goes in is worked out from the labels, on the server",
  "remove-pool": "which fillers it takes is worked out on the server",
  "silence-fillers": "it is many silences the server makes as one",
  "resolve-slivers": "which slivers it takes is worked out on the server",
  "trim-silence": "which gaps it shortens is worked out from the sound, on the server",
  "edit-comp": "it is a command's list of edits the server makes as one",
  repair: "the server works out what is mended",
  revert: "how a row of History is taken back is worked out from the log, on the server",
} as const satisfies Record<WriteName, string | null>;
