/**
 * merge-acks.ts — persisted acknowledgments of server-merge alarms.
 *
 * A server merge (merge / merge_dangling_head) warns at every fst-serve load and
 * CLI edit until the owner has verified the project (track-sync lint, ears) and
 * dismisses it. The dismissal lands here — one JSON file per project under
 * `.fst-acks/` (gitignored, like `.fst-ignores/`) holding the acknowledged merge
 * commit refs — so both surfaces go quiet for exactly those merges and any FUTURE
 * merge alarms anew.
 */

import path from "node:path";
import { fstStateDir, readStateFile, updateStateFile } from "./state-dir.js";

/** The acks folder (FST_STATE_DIR-aware; see state-dir.ts). */
export const acksDir = (): string => fstStateDir("acks");

function fileFor(projectId: string, dir: string): string {
  return path.join(dir, `${projectId}.json`);
}

const ackedIn = (json: unknown): string[] | undefined => {
  const ids = (json as { acked?: unknown } | null)?.acked;
  return Array.isArray(ids) && ids.every((id) => typeof id === "string") ? ids : undefined;
};

/** Acknowledged merge-commit ids for a project (empty set if none; a corrupt file is set
 *  aside, see readStateFile). */
export function readMergeAcks(projectId: string, dir: string = acksDir()): Set<string> {
  return new Set(readStateFile(fileFor(projectId, dir), ackedIn, "merges dismissed before now warn again."));
}

/** Add merge-commit ids to a project's acknowledged set and persist. */
export function addMergeAcks(projectId: string, ids: string[], dir: string = acksDir()): Set<string> {
  const how = { read: () => readMergeAcks(projectId, dir), text: (acked: Set<string>) => JSON.stringify({ acked: [...acked].sort() }, null, 1) };
  return updateStateFile(fileFor(projectId, dir), how, (acked) => new Set([...acked, ...ids])).now;
}
