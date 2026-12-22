/**
 * apply.ts — the optimistic-apply primitive (migration-research/12 B1). The typed core of
 * Chunk 2: apply an FST edit locally through the SAME shared lib/ engine the server runs,
 * write the result into the store's doc plane so the view re-derives at 0 ms, and hold a
 * single pending op to confirm against the server's post-apply {seq,hash}.
 *
 * This module owns only the store/engine mechanism; the DOM glue (which POST site is
 * optimistic, the banners, the re-render call) lives in main.ts, which calls these. The
 * split keeps this half strictly typed (client/tsconfig.check.json) while main.ts stays the
 * verbatim-moved JS esbuild compiles.
 *
 * Confirm path (server contract): fst-serve's write endpoint applies ASYNC on a serialized
 * write chain and, for a request carrying `{baseSeq}`, responds only AFTER its own apply with
 * `{seq, hash}` (a 409 + current {seq,hash} if the head moved first). So the confirm rides the
 * WRITE POST RESPONSE, not the `applied` SSE poke — the poke is fan-out to other tabs and the
 * backup; main.ts's applied handler swallows the one poke matching this op's seq (baseSeq+1).
 */

import { store } from "./store.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { Edit } from "../lib/store/types.js";
import type { WriteName } from "../lib/fst/write-request.js";
import { hashDocAsync } from "../lib/hash-doc.js";
import type { DescriptDocument, ResolvedProject } from "../lib/types.js";

/** Builds the `Edit[]` for one op from a freshly-resolved base project — the SAME
 *  builder the server runs (buildFstEdits for trim/cut/redact/restore; the batch builders
 *  for delete-range). Passed by each optimistic call site so this module stays op-agnostic
 *  while the apply pipeline (resolve → build → applyEdits share) matches the server's byte
 *  for byte (R4). */
export type EditBuilder = (working: ResolvedProject) => Edit[];

/** Is this op type currently on the optimistic path AND is nothing already in flight?
 *  Single-entry FIFO — one POST at a time — so a second optimistic op while one is pending
 *  takes the round-trip path (main.ts). */
export function canApplyOptimistically(opType: string): boolean {
  const s = store.state;
  return !!s.sync.optimistic[opType] && s.sync.pending === null && s.doc.resolved !== null && s.doc.raw !== null;
}

/** Why canApplyOptimistically(opType) is false right now, or null if it would pass.
 *  Diagnosability: every silent drop to the round-trip path logs this — "every edit
 *  feels slow" must never again mean guessing which precondition failed. */
export function optimisticSkipReason(opType: string): string | null {
  const s = store.state;
  if (!s.sync.optimistic[opType]) return "op disabled for the session (tripwire latched after a mismatch)";
  if (s.sync.pending !== null) return "another optimistic op in flight (single-entry FIFO)";
  if (s.doc.resolved === null || s.doc.raw === null) return "no local doc (raw/resolved not loaded)";
  return null;
}

/** Apply an op locally via the shared engine and write the new doc into the store's doc
 *  plane SYNCHRONOUSLY (so the caller can re-derive/render immediately). `buildEdits` is the
 *  same builder the server runs; `editRecord` is stashed for the divergence log only (not
 *  replay). Records the pending op at stage "hashing" — {@link finalizePendingHash} moves it
 *  to "posting" before the write goes out. `seq` is NOT advanced: it stays `baseSeq` until the
 *  server confirms. Throws if the builder/engine rejects the edit (caller falls back to the
 *  round-trip path). */
export function applyLocalEdit(opType: WriteName, buildEdits: EditBuilder, editRecord: unknown): { edited: ResolvedProject; id: number } {
  const base = store.state.doc;
  const rollback = { raw: base.raw, resolved: base.resolved, seq: base.seq, hash: base.hash };
  // Mirror the server's applyFstEdit / applyBatchEdits pipeline EXACTLY (fst-serve): build with
  // the same builders, apply with immer structural sharing. Identical key order out of the
  // shared JSON.parse→immer path — and now-deterministic new-tau/card ids in apply-edits — is
  // what makes the client and server hashes match (R4).
  //
  // Resolve REUSE (resolve-elimination, 2026-07-18): the store already holds `resolved`, a
  // resolve of this exact raw (loadDoc and every apply set the pair together), and a fresh
  // resolveProject over an already-clamped doc is a no-op re-clamp (~185ms on a real episode — the
  // single biggest line in the ~620ms apply). Reuse it when the identity invariant holds
  // (resolved.doc IS raw); anything else falls back to today's fresh resolve. The server
  // applies the same reuse over L.project, and the reuse-equivalence fuzz suite proves the
  // edited docs stay byte-identical, with the hash tripwire as the runtime net.
  const cached = base.resolved;
  const working = cached && cached.doc === base.raw ? cached : resolveProject(base.raw as DescriptDocument);
  const edited = applyEdits(working, buildEdits(working), { share: true });
  const id = nextPendingId++;
  store.update("doc", (s) => {
    s.raw = edited.doc;
    s.resolved = edited;
  });
  store.update("sync", (s) => {
    s.pending = { stage: "hashing", id, op: opType, edit: editRecord, baseSeq: rollback.seq, rollback };
  });
  return { edited, id };
}

let nextPendingId = 1;

/** Is edit `id` still the one in flight? False once it was confirmed, rolled back, or dropped
 *  (and possibly replaced by a later edit). Every deferred step of an edit asks this first. */
export const isPending = (id: number): boolean => store.state.sync.pending?.id === id;

/** Compute the local post-apply hash (async — crypto.subtle) and move edit `id` from
 *  "hashing" to "posting". Returns false, changing nothing, if that edit is no longer the one
 *  in flight (a racing head-moved dropped it, and a later edit may hold the slot): the caller
 *  must not send its POST. */
export async function finalizePendingHash(edited: ResolvedProject, id: number): Promise<boolean> {
  const hash = await hashDocAsync(edited.doc);
  const p = store.state.sync.pending;
  if (p?.id !== id || p.stage !== "hashing") return false;
  store.update("sync", (s) => {
    s.pending = { ...p, stage: "posting", localHash: hash };
  });
  return true;
}

export type ConfirmVerdict = "match" | "mismatch" | "stale";

/** Compare the server's post-apply {seq,hash} against the pending op's local hash.
 *  - "match": pop the pending op, advance the confirmed seq/hash. ZERO repaint (the view is
 *    already the applied state).
 *  - "mismatch": the client engine diverged — pop the pending op and flip this op type to the
 *    round-trip path for the session; the caller shows the banner and refetches server truth.
 *  - "stale": no pending op (already resolved by a 409 / head-moved) — the caller ignores it. */
export function confirmPending(res: { seq: number; hash: string }): ConfirmVerdict {
  const p = store.state.sync.pending;
  if (!p) return "stale";
  // A confirm can only answer a POST, and the POST goes out at "posting"; an edit still
  // "hashing" has nothing to compare, which reads as a divergence.
  if (p.stage === "posting" && res.hash === p.localHash) {
    store.update("doc", (s) => {
      s.seq = res.seq;
      s.hash = res.hash;
    });
    store.update("sync", (s) => {
      s.pending = null;
    });
    return "match";
  }
  store.update("sync", (s) => {
    s.pending = null;
    s.optimistic[p.op] = false; // per-op fallback: this op type drops to round-trip (B3)
  });
  return "mismatch";
}

/** Roll the doc plane back to the pending op's confirmed base and drop the pending op — the
 *  409 / head-moved drop (B4/B5). No retry, no rebase (replaying onto a foreign merge is the
 *  merge-desync class). Returns the dropped op (for the banner copy), or null if none. */
export function rollbackPending(): PendingRollback | null {
  const p = store.state.sync.pending;
  if (!p) return null;
  store.update("doc", (s) => {
    s.raw = p.rollback.raw;
    s.resolved = p.rollback.resolved;
    s.seq = p.rollback.seq;
    s.hash = p.rollback.hash;
  });
  store.update("sync", (s) => {
    s.pending = null;
  });
  return { op: p.op, edit: p.edit, baseSeq: p.baseSeq };
}

export interface PendingRollback {
  op: string;
  edit: unknown;
  baseSeq: number;
}
