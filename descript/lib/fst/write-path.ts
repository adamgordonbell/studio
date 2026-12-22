/**
 * write-path.ts — every write the FST server knows: the route it posts to, and how its failure
 * reads. A write missing here, or one the server does not know, fails to compile; so does a body
 * its route won't take (`WriteBody`).
 *
 * Shared by the editor (client/edits-controller.ts) and `descript problems`. Pure.
 */
import type { EditCommon, EditPath, RouteBody } from "./routes.js";
import type { WriteName } from "./write-request.js";

export const WRITES = {
  trim: { path: "/edit/trim", fail: "trim failed" },
  cut: { path: "/edit/cut", fail: "remove failed" },
  redact: { path: "/edit/redact", fail: "redact failed" },
  restore: { path: "/edit/restore", fail: "restore failed" },
  "delete-range": { path: "/edit/delete-range", fail: "delete failed" },
  "silence-range": { path: "/edit/delete-range", fail: "silence failed" }, // the route's track form
  "remove-taus": { path: "/edit/remove-taus", fail: "batch remove failed" },
  merge: { path: "/edit/merge", fail: "merge failed" },
  absorb: { path: "/edit/absorb", fail: "absorb failed" },
  spread: { path: "/edit/spread", fail: "spread failed" },
  "remove-pool": { path: "/edit/remove-pool", fail: "remove-pool failed" },
  "resolve-slivers": { path: "/edit/resolve-slivers", fail: "resolve slivers failed" },
  "trim-silence": { path: "/edit/trim-silence", fail: "trim silence failed" },
  revert: { path: "/edit/revert", fail: "revert failed" },
  undo: { path: "/undo", fail: "undo failed" },
  redo: { path: "/redo", fail: "redo failed" },
} as const satisfies Record<WriteName, { path: EditPath; fail: string }>;

export type WriteBody<O extends WriteName> = RouteBody<(typeof WRITES)[O]["path"]> & EditCommon;
