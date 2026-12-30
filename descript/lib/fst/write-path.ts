/**
 * write-path.ts — every write the FST server knows: the route it posts to, and how its failure
 * reads. A write missing here, or one the server does not know, fails to compile; so does a body
 * its route won't take (`WriteBody`). And, once a write was accepted, what became of it.
 *
 * Shared by the editor (client/edits-controller.ts) and `descript problems`. Pure.
 */
import type { DeleteRangeCompBody, DeleteRangeTrackBody, EditCommon, EditPath, LastWrite, RouteBody } from "./routes.js";
import { isWriteOf, type WriteName } from "./write-request.js";

export const WRITES = {
  trim: { path: "/edit/trim", fail: "trim failed" },
  cut: { path: "/edit/cut", fail: "remove failed" },
  redact: { path: "/edit/redact", fail: "redact failed" },
  restore: { path: "/edit/restore", fail: "restore failed" },
  "delete-range": { path: "/edit/delete-range", fail: "delete failed" },
  "silence-range": { path: "/edit/delete-range", fail: "silence failed" },
  "remove-taus": { path: "/edit/remove-taus", fail: "batch remove failed" },
  merge: { path: "/edit/merge", fail: "merge failed" },
  absorb: { path: "/edit/absorb", fail: "absorb failed" },
  space: { path: "/edit/space", fail: "space not changed" },
  split: { path: "/edit/split", fail: "split failed" },
  music: { path: "/edit/music", fail: "music not changed" },
  spread: { path: "/edit/spread", fail: "spread failed" },
  "remove-pool": { path: "/edit/remove-pool", fail: "remove-pool failed" },
  "silence-fillers": { path: "/edit/silence-fillers", fail: "silence fillers failed" },
  "resolve-slivers": { path: "/edit/resolve-slivers", fail: "resolve slivers failed" },
  "trim-silence": { path: "/edit/trim-silence", fail: "trim silence failed" },
  "edit-comp": { path: "/edit/comp", fail: "edit-comp failed" },
  repair: { path: "/edit/repair", fail: "repair failed" },
  revert: { path: "/edit/revert", fail: "revert failed" },
  undo: { path: "/undo", fail: "undo failed" },
  redo: { path: "/redo", fail: "redo failed" },
} as const satisfies Record<WriteName, { path: EditPath; fail: string }>;

/** What a write posts. Two writes share /edit/delete-range, each with its own form of the body. */
export type WriteBody<O extends WriteName> = (O extends "delete-range" ? DeleteRangeCompBody : O extends "silence-range" ? DeleteRangeTrackBody : RouteBody<(typeof WRITES)[O]["path"]>) & EditCommon;

/** What `/edit-state` says became of the write just posted. `last` is the last write of ANYONE: the
 *  other of the editor and the command line may have written since, and its refusal is not this one's.
 *  Then all that is known is that ours was accepted (`unknown`). */
export function writeOutcome(last: LastWrite | null | undefined, name: WriteName): { did: LastWrite } | { refused: string } | { unknown: true } {
  if (!last || !isWriteOf(last.op, name)) return { unknown: true };
  return last.ok ? { did: last } : { refused: last.error || "no reason given" };
}
