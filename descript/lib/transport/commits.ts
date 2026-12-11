/**
 * commits.ts — Commit transformation, cleaning, and batch posting.
 */

import crypto from "node:crypto";
import { api, ensureFreshJwt, ApiError, assertCommitPostResult } from "./transport.js";
import type { Commit, ApiCommit, CommitPostResult } from "../types.js";

// ─── Commit helpers ──────────────────────────────────────────────────────────

export function transformCommitForPost(commit: Commit): ApiCommit | undefined {
  const { ref, baseRef, mergeRef, metadata, delta } = commit;
  const { edit, client, backup, server, merge } = metadata;
  let { app } = metadata;

  if (mergeRef) {
    if (!baseRef) {
      throw new Error(`Invalid commit: mergeRef ${mergeRef} without baseRef`);
    }
    if (!merge && !backup) {
      if (server) return undefined;
      throw new Error(`Invalid commit: mergeRef ${mergeRef} without merge metadata`);
    }
  }

  if (!app || !client) {
    if (!backup) {
      if (server) return undefined;
      throw new Error("Invalid commit: missing app/client/backup metadata");
    }
    app = { version: "unknown", name: "unknown", variant: "cli" };
  }

  const graph: ApiCommit["graph"] = { ref, baseRef, delta };
  if (mergeRef) graph.mergeRef = mergeRef;

  const debug: ApiCommit["debug"] = { app, client };
  if (merge) debug.merge = merge;
  if (backup) debug.backup = backup;

  return { graph, debug, edit };
}

export function cleanCommitMetadata(commits: Commit[]): void {
  const clientId = crypto.randomUUID();
  const storeId = crypto.randomUUID();

  commits
    .sort((a, b) => (a.syncId ?? Infinity) - (b.syncId ?? Infinity))
    .forEach((commit, idx) => {
      delete commit.syncId;
      delete commit.remoteSyncId;

      commit.metadata ||= {
        edit: { message: "backup import" },
      };

      if (commit.metadata.client) {
        commit.metadata.client.storeId = storeId;
        commit.metadata.client.index = idx + 1;
        commit.metadata.client.timeOffset = commit.metadata.client.timeOffset ?? 0;
      } else {
        commit.metadata.client = {
          id: clientId,
          timestamp: new Date().toISOString(),
          storeId,
          index: idx + 1,
          timeOffset: 0,
        };
      }

      if (commit.metadata.server) {
        delete commit.metadata.server;
      }
    });
}

export async function postCommitsInBatches(initialJwt: string, projectId: string, commits: Commit[]): Promise<void> {
  let jwt = initialJwt;
  const apiCommits = commits
    .map(transformCommitForPost)
    .filter((c): c is ApiCommit => c !== undefined);

  if (apiCommits.length === 0) {
    console.log("   No valid commits to post (all server-only?)");
    return;
  }

  console.log(`   ${apiCommits.length} commits to post (${commits.length - apiCommits.length} skipped)`);

  let serverIndex = 0;
  let batchLimit = 50;
  let sent = 0;

  while (sent < apiCommits.length) {
    jwt = ensureFreshJwt(jwt);
    const batchSize = Math.min(batchLimit, apiCommits.length - sent);
    const batch = apiCommits.slice(sent, sent + batchSize);

    try {
      const result = await api<CommitPostResult>(
        "POST",
        `/projects/${projectId}/collab/commits`,
        { index: serverIndex, commits: batch },
        jwt
      );
      assertCommitPostResult(result, `POST /projects/${projectId}/collab/commits`);

      if (result && typeof result.index === "number") {
        serverIndex = result.index;
      } else {
        serverIndex += batch.length;
      }

      sent += batch.length;
      batchLimit = Math.min(1000, batchLimit * 2);

      console.log(`   Posted ${sent}/${apiCommits.length} commits (batch ${batchSize}, serverIndex ${serverIndex})`);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 400 || err.status === 414)) {
        if (batchLimit <= 1) {
          throw new Error(
            `Cannot post commit at index ${sent}: ${err.message}`
          );
        }
        batchLimit = Math.max(1, Math.floor(batchLimit / 2));
        console.log(`   Batch too large (${err.status}), reducing to ${batchLimit}`);
        continue;
      }
      throw err;
    }
  }

  console.log(`   All commits posted. Final serverIndex: ${serverIndex}`);
}
