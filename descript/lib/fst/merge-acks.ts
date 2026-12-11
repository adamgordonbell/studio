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

import fs from "node:fs";
import path from "node:path";
import { fstStateDir } from "./state-dir.js";

/** The acks folder (FST_STATE_DIR-aware; see state-dir.ts). */
export const acksDir = (): string => fstStateDir("acks");

function fileFor(projectId: string, dir: string): string {
  return path.join(dir, `${projectId}.json`);
}

/** Acknowledged merge-commit ids for a project (empty set if none / unreadable). */
export function readMergeAcks(projectId: string, dir: string = acksDir()): Set<string> {
  try {
    const raw = fs.readFileSync(fileFor(projectId, dir), "utf8");
    return new Set((JSON.parse(raw).acked as string[]) ?? []);
  } catch {
    return new Set();
  }
}

/** Add merge-commit ids to a project's acknowledged set and persist. */
export function addMergeAcks(projectId: string, ids: string[], dir: string = acksDir()): Set<string> {
  const acked = readMergeAcks(projectId, dir);
  for (const id of ids) acked.add(id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(fileFor(projectId, dir), JSON.stringify({ acked: [...acked].sort() }, null, 1));
  return acked;
}
