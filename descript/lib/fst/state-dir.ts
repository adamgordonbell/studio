/**
 * state-dir.ts — where FST keeps per-project state on disk.
 *
 * By default each kind lives next to the code (`.fst-ignores/`, `.fst-resolved/`, `.fst-acks/`,
 * `.fst-session/`). Set FST_STATE_DIR and all four move under that one folder instead — the
 * offline test server does this so a test run never reads or writes the real state
 * (docs/fst-offline-plan.md). Read on every call, not at import, so a server can set it at boot.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";

export type StateKind = "ignores" | "resolved" | "acks" | "session" | "marks";

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export function fstStateDir(kind: StateKind): string {
  const base = process.env.FST_STATE_DIR;
  return base ? path.join(base, kind) : path.join(REPO_ROOT, `.fst-${kind}`);
}
