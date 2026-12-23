/**
 * projects.ts — Project lifecycle: list, import, edit-in-place.
 */

import { commitDebug, defaultCommitNote, formatCommitNote, type CommitNote } from "../commit-note.js";
import crypto from "node:crypto";
import { diff as fstDiff, type Delta } from "./fst-differ.js";
import { api, ensureFreshJwt, getDriveId, ApiError, assertProjectInfo, assertProjectList, assertSparseGraph } from "./transport.js";
import { cleanCommitMetadata, postCommitsInBatches } from "./commits.js";
import { copyMediaAssets } from "./assets.js";
import { generateCommits, encodeDelta, computeRef } from "./split-doc-for-commits.js";
import { appProblems } from "../app-validate.js";
import { replayCommits, validateDocumentDeep } from "./validate-project-lib.js";
import type { Commit, DescriptDocument, ApiCommit, ProjectInfo, CommitPostResult, SparseGraph } from "../types.js";

// ─── List projects ───────────────────────────────────────────────────────────

export async function listProjects(jwt: string, { limit = 10 }: { limit?: number } = {}): Promise<ProjectInfo[]> {
  const driveId = await getDriveId(jwt);
  const projects = await api<ProjectInfo[]>(
    "GET",
    `/drives/${driveId}/projects`,
    null,
    jwt
  );
  assertProjectList(projects, `GET /drives/${driveId}/projects`);
  return projects
    .flatMap((p) => (p.last_viewed_at ? [{ p, viewed: new Date(p.last_viewed_at).getTime() }] : []))
    .sort((a, b) => b.viewed - a.viewed)
    .slice(0, limit)
    .map(({ p }) => p);
}

// ─── Import project ──────────────────────────────────────────────────────────

/** What is wrong with a document about to be imported, given the commits that build it: `errors`
 *  stop the import (unless forced), `warnings` are printed. Touches no network. */
export function checkImport(commits: Commit[]): { errors: string[]; warnings: string[] } {
  const replay = replayCommits(commits);
  if (replay.errors.length > 0) throw new Error(`Replay errors: ${replay.errors.join("; ")}`);
  const { errors, warnings } = validateDocumentDeep(replay.doc);
  // Then what the app itself would say (lib/app-validate.ts). Text that is not its alignment's
  // words stops the import: the app would open the copy and refuse every edit in it.
  const problems = appProblems(replay.doc as DescriptDocument);
  const text = problems.filter((p) => p.kind === "text").map((p) => p.message);
  const more = text.length - SHOWN;
  return {
    errors: [...errors, ...text.slice(0, SHOWN), ...(more > 0 ? [`and ${more} more clips whose text is not their alignment's`] : [])],
    warnings: [...warnings, ...problems.filter((p) => p.kind !== "text").map((p) => `the app would reject this: ${p.message}`)],
  };
}
/** How many bad clips an import names before it counts the rest. */
const SHOWN = 10;

export async function importProject(initialJwt: string, { name, doc, sourceProjectId, force }: { name: string; doc: DescriptDocument; sourceProjectId: string; force?: boolean }): Promise<{ projectId: string; url: string }> {
  let jwt = initialJwt;
  // Generate commits from doc
  console.log("   Generating commits...");
  const commits = generateCommits(doc);
  console.log(`   Generated ${commits.length} commits`);

  // Validate before posting
  console.log("   Validating...");
  const { errors, warnings } = checkImport(commits);
  if (errors.length > 0 && !force) throw new Error(`Validation errors: ${errors.join("; ")}`);
  errors.forEach((e) => console.log(`   WARN (--force): ${e}`));
  warnings.forEach((w) => console.log(`   WARN: ${w}`));
  if (errors.length === 0) console.log("   Validation OK");

  // Create project
  console.log("   Creating project...");
  const projectId = crypto.randomUUID();
  const project = await api<ProjectInfo>(
    "POST",
    "/projects",
    {
      id: projectId,
      name,
      drive_id: await getDriveId(jwt),
      is_live_collab_enabled: true,
      is_storyboard_enabled: true,
    },
    jwt
  );
  assertProjectInfo(project, "POST /projects");
  console.log(`   Created: ${project.id} — "${project.name}"`);

  try {
    // Post commits
    jwt = ensureFreshJwt(jwt);
    console.log("   Posting commits...");
    cleanCommitMetadata(commits);
    await postCommitsInBatches(jwt, projectId, commits);

    // Copy media assets
    jwt = ensureFreshJwt(jwt);
    console.log("   Copying media assets...");
    const mediaRefs = doc.mediaLibrary.mediaRefs;
    const assetResult = await copyMediaAssets(jwt, projectId, sourceProjectId, mediaRefs);
    if (assetResult.failed > 0) {
      throw new Error(`${assetResult.failed}/${assetResult.total} media assets failed to copy — project would have broken media`);
    }

    // Mark as viewed
    jwt = ensureFreshJwt(jwt);
    await api<void>("POST", `/users/me/projects/${projectId}/view`, {}, jwt);

    const url = `https://web.descript.com/${projectId}`;
    console.log(`   URL: ${url}`);
    return { projectId, url };
  } catch (err) {
    console.error(`   Import error: ${(err as Error).message}`);
    console.log("   Cleaning up created project...");
    try {
      await api<void>("DELETE", `/projects/${projectId}`, null, jwt);
      console.log("   Project deleted.");
    } catch (e) {
      console.error(`   Failed to delete project: ${(e as Error).message}`);
    }
    throw err;
  }
}

// ─── In-place editing ─────────────────────────────────────────────────────────

type LandedVerdict = { landed: true } | { landed: false } | { landed: "unknown"; recheckError: Error };

/** Re-fetch the commit graph and report whether our client-computed `ref` is present. That
 *  ref is deterministic (sha256 of base+delta) and stored verbatim, so its presence is proof
 *  the commit landed. `unknown` = the re-check itself failed (a long op can outlive the JWT),
 *  so landing can't be decided here — must not mask the original error.
 *
 *  POLLED, because sparse_graph is read-after-write LAGGY for large commits. On 2026-07-29 a
 *  871KB `remove-continuers` delta was accepted at serverIndex 8 and was still absent from
 *  sparse_graph when checked immediately after the POST — yet present moments later, at that
 *  same index. A single miss is therefore NOT proof of orphaning, and treating it as such
 *  aborted a write that had in fact succeeded. Worse, it told the caller to redo the edit:
 *  that double-applies 160 cuts. Give the read time to catch up before concluding.
 *
 *  The lag is not only about size: on 2026-11-23 a 24KB `add-narration` delta was
 *  still absent after the original 6s window and present minutes later. A real orphan never
 *  appears, so a long window only costs time on the failure path — hence ~39s. */
const RECHECK_BACKOFF_MS = [0, 400, 800, 1600, 3200, 5000, 8000, 10000, 10000];

async function verifyCommitLanded(jwt: string, projectId: string, ref: string): Promise<LandedVerdict> {
  let lastError: Error | null = null;
  for (const delay of RECHECK_BACKOFF_MS) {
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    try {
      const fresh = ensureFreshJwt(jwt);
      const graph = await api<SparseGraph>("GET", `/projects/${projectId}/collab/sparse_graph`, null, fresh);
      assertSparseGraph(graph, `GET /projects/${projectId}/collab/sparse_graph`);
      const present =
        graph.snapshot?.commit?.ref === ref ||
        graph.snapshot?.commit?.graph?.ref === ref ||
        (graph.commits ?? []).some((c) => c.ref === ref || c.graph?.ref === ref);
      if (present) return { landed: true };
      lastError = null; // a clean read that simply didn't show it — keep waiting
    } catch (recheckError) {
      lastError = recheckError as Error;
    }
  }
  return lastError ? { landed: "unknown", recheckError: lastError } : { landed: false };
}

/** The live head of a project's main branch, read fresh from sparse_graph. Same walk as
 *  fetch.ts: the snapshot's commit, then whatever linear commits sit on top. `index` is the
 *  server's commit counter. Exported for fst-serve's head poll (plan criterion 4), which
 *  needs the same read the stale-base pre-flight below uses. */
export async function fetchLiveHead(jwt: string, projectId: string): Promise<{ headRef: string | undefined; serverIndex: number }> {
  const graph = await api<SparseGraph>("GET", `/projects/${projectId}/collab/sparse_graph`, null, ensureFreshJwt(jwt));
  assertSparseGraph(graph, `GET /projects/${projectId}/collab/sparse_graph`);
  let headRef = graph.snapshot?.commit?.ref || graph.snapshot?.commit?.graph?.ref;
  for (const commit of graph.commits ?? []) headRef = commit.ref || commit.graph?.ref || headRef;
  return { headRef, serverIndex: graph.index ?? 0 };
}

/** The pre-flight refusal below, as a type rather than a string.
 *
 *  Callers have to ACT on this one differently from every other persist failure: a stale base
 *  is positive proof that someone else committed, so the caller can raise the same alarm the
 *  head poll raises instead of reporting a dead-end error. Matching on the message text would
 *  couple that behaviour to the wording, which is written for a human reading a banner. */
export class StaleBaseError extends Error {
  readonly liveHeadRef: string;
  readonly baseHeadRef: string;
  constructor(message: string, baseHeadRef: string, liveHeadRef: string) {
    super(message);
    this.name = "StaleBaseError";
    this.baseHeadRef = baseHeadRef;
    this.liveHeadRef = liveHeadRef;
  }
}

/** Is this failure the stale-base pre-flight refusal? `instanceof` alone is unreliable across
 *  the tsx/esbuild module boundary (a re-instantiated module gives a second class identity),
 *  so the tag is checked too. */
export function isStaleBaseError(e: unknown): e is StaleBaseError {
  return e instanceof StaleBaseError || (e instanceof Error && e.name === "StaleBaseError");
}

export async function editProjectInPlace(initialJwt: string, { projectId, originalDoc, editedDoc, delta: known, headRef, serverIndex, note }: {
  projectId: string;
  originalDoc: DescriptDocument;
  editedDoc: DescriptDocument;
  /** `fstDiff(originalDoc, editedDoc)`, when the caller has it already. */
  delta?: Delta;
  headRef: string;
  serverIndex: number;
  /** What this commit says about itself in the project's log (lib/commit-note.ts). Without
   *  one it is labelled with the running command's name. */
  note?: CommitNote;
}): Promise<{ newHeadRef: string; newServerIndex: number }> {
  const delta = known ?? fstDiff(originalDoc, editedDoc);
  if (!delta) {
    throw new Error("No differences between original and edited document");
  }

  // PRE-FLIGHT: is `headRef` still the live head? The caller's headRef comes from its cached
  // load state, which goes stale the moment anything else commits — the Descript desktop app
  // editing the same project, or another CLI session. Posting onto a stale base does NOT fail:
  // the server accepts the commit, returns a success index, and silently marks it `main:false`,
  // so the write lands on an orphaned fork that the document never sees. That is exactly how
  // One project lost 41 commits on 2026-07-29 (6:42–7:00am) with every POST reporting success.
  // Refuse instead, and make the caller reload.
  // The caller's token may be as old as its load: an upload can come between the two.
  const jwt = ensureFreshJwt(initialJwt);
  const live = await fetchLiveHead(jwt, projectId);
  if (live.headRef && live.headRef !== headRef) {
    throw new StaleBaseError(
      `Stale base: this edit was computed against ${headRef.substring(0, 12)} but the project's head is now ` +
        `${live.headRef.substring(0, 12)} (someone else committed — the Descript app, or another session). ` +
        `Posting anyway would land on an orphaned branch that the document never sees. Reload the project and redo this edit.`,
      headRef,
      live.headRef,
    );
  }

  const deltaStr = encodeDelta(delta);
  const ref = computeRef(headRef, undefined, deltaStr);

  const apiCommit: ApiCommit = {
    graph: { ref, baseRef: headRef, delta: deltaStr },
    debug: commitDebug(),
    edit: { message: formatCommitNote(note ?? defaultCommitNote()) },
  };

  console.log(`   Posting incremental commit (delta: ${deltaStr.length} chars)...`);
  let result: CommitPostResult;
  try {
    result = await api<CommitPostResult>(
      "POST",
      `/projects/${projectId}/collab/commits`,
      { index: serverIndex, commits: [apiCommit] },
      jwt,
    );
  } catch (err) {
    // An ApiError carries an HTTP status — the server received and rejected the request,
    // so the commit did not land; surface it unchanged. A network-level failure (fetch
    // failed / timeout) is ambiguous: the POST may have landed before the socket dropped.
    if (err instanceof ApiError) throw err;
    const netErr = err as Error;
    const verdict = await verifyCommitLanded(jwt, projectId, ref);
    if (verdict.landed === true) {
      console.log(`   Save reported "${netErr.message}", but commit ${ref.substring(0, 12)} is on the server — it landed. No retry needed.`);
      return { newHeadRef: ref, newServerIndex: serverIndex + 1 };
    }
    if (verdict.landed === false) {
      throw new Error(`Save failed (${netErr.message}); the commit did NOT land — safe to retry.`);
    }
    throw new Error(
      `Save failed (${netErr.message}); the landed-check also failed (${verdict.recheckError.message}). ` +
      `Cannot tell whether the commit landed — compare the project's commit count in Descript before retrying (a retry double-applies if it landed).`,
    );
  }

  const newServerIndex = (result && typeof result.index === "number")
    ? result.index
    : serverIndex + 1;

  // POST-FLIGHT: a 200 does NOT mean the commit is on main. The server accepts a commit
  // built on a stale base and flags it `main:false`; it is then invisible to sparse_graph,
  // which is what every reader reconstructs the document from. `verifyCommitLanded` looks
  // the ref up in sparse_graph precisely — a dangling commit never appears there — so this
  // is the assertion that turns silent orphaning into a loud failure. The pre-flight above
  // should make this unreachable; it's here because "the write succeeded" was believed for
  // 41 commits that had not.
  const verdict = await verifyCommitLanded(jwt, projectId, ref);
  if (verdict.landed === false) {
    throw new Error(
      `Commit ${ref.substring(0, 12)} was accepted (serverIndex ${newServerIndex}) but is still NOT visible on the ` +
        `main branch after ${(RECHECK_BACKOFF_MS.reduce((a, b) => a + b, 0) / 1000).toFixed(1)}s of polling — it most ` +
        `likely landed on an orphaned fork the document does not contain.\n` +
        `DO NOT simply re-run this edit: if it did land, re-running double-applies it. Open the project in Descript ` +
        `and check whether the change is present first. (An orphaned commit still exists server-side and can be ` +
        `replayed from the commit log.)`,
    );
  }
  if (verdict.landed === "unknown") {
    console.warn(`   ⚠ could not confirm commit ${ref.substring(0, 12)} is on main (${verdict.recheckError.message}) — verify before continuing.`);
  }

  console.log(`   Commit posted (serverIndex: ${serverIndex} → ${newServerIndex})`);
  return { newHeadRef: ref, newServerIndex };
}
