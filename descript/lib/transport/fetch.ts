/**
 * fetch.ts — Backup creation, document fetching, and backup packaging.
 */

import JSZip from "jszip";
import { api, assertProjectInfo, assertSparseGraph } from "./transport.js";
import { generateCommits } from "./split-doc-for-commits.js";
import { appWarnings, applyDelta, validateDocumentDeep } from "./validate-project-lib.js";
import type { DescriptDocument, Commit, ProjectInfo, SparseGraph } from "../types.js";

// ─── Backup creation ─────────────────────────────────────────────────────────

export async function createBackup(
  jwt: string,
  projectId: string,
  opts?: { force?: boolean },
): Promise<{ doc: DescriptDocument; project: ProjectInfo; headRef: string; serverIndex: number }> {
  // Fetch project metadata
  console.log("   Fetching project metadata...");
  const project = await api<ProjectInfo>("GET", `/projects/${projectId}`, null, jwt);
  assertProjectInfo(project, `GET /projects/${projectId}`);
  console.log(`   Project: "${project.name}" (${project.id})`);

  // Fetch document via sparse_graph (snapshot + linear commits on top)
  // This is what Descript's own getLatestDocument() uses — no merge handling needed.
  console.log("   Fetching sparse graph...");
  const graph = await api<SparseGraph>("GET", `/projects/${projectId}/collab/sparse_graph`, null, jwt);
  assertSparseGraph(graph, `GET /projects/${projectId}/collab/sparse_graph`);

  let doc: unknown;
  let headRef: string | undefined;
  const serverIndex = graph.index ?? 0;

  if (graph.snapshot) {
    console.log(`   Fetching snapshot ${graph.snapshot.id}...`);
    doc = await api<unknown>("GET", `/snapshots/${graph.snapshot.id}?project=${projectId}`, null, jwt);
    headRef = graph.snapshot.commit?.ref || graph.snapshot.commit?.graph?.ref;
  }

  // Apply any remaining linear commits on top of snapshot
  const commits = graph.commits || [];
  if (commits.length > 0) {
    console.log(`   Applying ${commits.length} commits on top of snapshot...`);
    for (const commit of commits) {
      const delta = commit.delta || commit.graph?.delta;
      doc = applyDelta(doc, delta);
      headRef = commit.ref || commit.graph?.ref;
    }
  }

  if (!doc) {
    throw new Error("No document produced — sparse_graph returned no snapshot or commits.");
  }

  console.log(`   Document loaded (${commits.length} commits applied on top of snapshot)`);

  // Validate
  console.log("   Validating document...");
  const validation = validateDocumentDeep(doc as DescriptDocument);
  validation.warnings.push(...appWarnings(doc as DescriptDocument));
  if (validation.info.length > 0) {
    validation.info.forEach((i) => console.log(`   ${i}`));
  }
  if (validation.warnings.length > 0) {
    validation.warnings.forEach((w) => console.log(`   WARN: ${w}`));
  }
  if (validation.errors.length > 0) {
    if (opts?.force) {
      console.log(`   WARN (--force): ${validation.errors.length} validation errors skipped`);
    } else {
      validation.errors.forEach((e) => console.log(`   ERROR: ${e}`));
      throw new Error("Validation failed — backup not created.");
    }
  }
  console.log("   Validation OK");

  if (!headRef) {
    throw new Error("No head ref found in sparse_graph — cannot determine document version.");
  }

  return { doc: doc as DescriptDocument, project, headRef, serverIndex };
}

// ─── Read-only document fetch ─────────────────────────────────────────────────

export interface FetchDocumentResult {
  doc: DescriptDocument;
  project: ProjectInfo;
  headRef?: string;
  serverIndex: number;
}

/**
 * Fetch a Descript project's document for read-only inspection.
 * Unlike createBackup(), does NOT throw when headRef is missing —
 * headRef is only needed for writing commits back.
 */
export async function fetchDocument(
  jwt: string,
  projectId: string,
  /** readOnly: the caller never writes this document back (exporting a cut), so what
   *  validateDocumentDeep refuses warns instead of throwing. */
  opts: { readOnly?: boolean } = {},
): Promise<FetchDocumentResult> {
  console.log("   Fetching project metadata...");
  const project = await api<ProjectInfo>("GET", `/projects/${projectId}`, null, jwt);
  assertProjectInfo(project, `GET /projects/${projectId}`);
  console.log(`   Project: "${project.name}" (${project.id})`);

  console.log("   Fetching sparse graph...");
  const graph = await api<SparseGraph>("GET", `/projects/${projectId}/collab/sparse_graph`, null, jwt);
  assertSparseGraph(graph, `GET /projects/${projectId}/collab/sparse_graph`);

  let doc: unknown;
  let headRef: string | undefined;
  const serverIndex = graph.index ?? 0;

  if (graph.snapshot) {
    console.log(`   Fetching snapshot ${graph.snapshot.id}...`);
    doc = await api<unknown>("GET", `/snapshots/${graph.snapshot.id}?project=${projectId}`, null, jwt);
    headRef = graph.snapshot.commit?.ref || graph.snapshot.commit?.graph?.ref;
  }

  const commits = graph.commits || [];
  if (commits.length > 0) {
    console.log(`   Applying ${commits.length} commits on top of snapshot...`);
    for (const commit of commits) {
      const delta = commit.delta || commit.graph?.delta;
      doc = applyDelta(doc, delta);
      headRef = commit.ref || commit.graph?.ref;
    }
  }

  if (!doc) {
    throw new Error("No document produced — sparse_graph returned no snapshot or commits.");
  }

  console.log(`   Document loaded (${commits.length} commits applied on top of snapshot)`);

  const validation = validateDocumentDeep(doc as DescriptDocument);
  validation.warnings.push(...appWarnings(doc as DescriptDocument));
  if (validation.info.length > 0) validation.info.forEach((i) => console.log(`   ${i}`));
  if (validation.warnings.length > 0) validation.warnings.forEach((w) => console.log(`   WARN: ${w}`));
  if (validation.errors.length > 0) {
    if (opts.readOnly) {
      validation.errors.forEach((e) => console.warn(`   WARN (read-only, not saving): ${e}`));
    } else {
      validation.errors.forEach((e) => console.log(`   ERROR: ${e}`));
      throw new Error("Validation failed.");
    }
  }
  console.log(
    validation.errors.length > 0 ? "   Validation: read-only, the errors above are not fatal" : "   Validation OK",
  );

  if (headRef) {
    console.log(`   headRef: ${headRef.substring(0, 24)}...`);
  } else {
    console.log("   headRef: not present (read-only access only)");
  }

  return { doc: doc as DescriptDocument, project, headRef, serverIndex };
}

// ─── Backup packaging ────────────────────────────────────────────────────────

export async function packageBackup({
  doc,
  project,
  commits: providedCommits,
}: {
  doc: DescriptDocument;
  project: ProjectInfo;
  commits?: Commit[];
}): Promise<Buffer> {
  // Generate commits from doc if not provided (sparse_graph path has no commits)
  let commits = providedCommits;
  if (!commits || commits.length === 0) {
    commits = generateCommits(doc);
  }
  const lastCommit = commits[commits.length - 1];
  const lastRef = lastCommit.ref;

  const projectJson = {
    name: project.name,
    id: project.id,
    // The API always returns the drive; the env value only fills a hand-built ProjectInfo.
    driveId: project.drive_id || project.driveId || process.env.DESCRIPT_DRIVE_ID || "",
    isLiveCollab: true,
    isStoryboard: true,
    isTemplate: false,
  };

  const backupJson = {
    type: "manual",
    creationTimestamp: new Date().toISOString(),
    commitRef: lastRef,
  };

  const zip = new JSZip();
  zip.file("document.json", JSON.stringify(doc));
  zip.file("project.json", JSON.stringify(projectJson));
  zip.file("commits.json", JSON.stringify(commits));
  zip.file("backup.json", JSON.stringify(backupJson));

  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
