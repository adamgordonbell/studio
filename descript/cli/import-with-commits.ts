#!/usr/bin/env tsx
/**
 * CLI tool to import a .debackup file into Descript via API + commit sync.
 *
 * Unlike import-backup.js (which only uploads document.json to S3),
 * this tool replays the trimerge CRDT commits via POST /projects/{id}/collab/commits,
 * which is what the native import does. This produces projects that actually open.
 *
 * Usage: descript import <input.debackup> [--flatten]
 *
 * Flags:
 *   --flatten   Skip commit replay; fall back to S3 document upload (like import-backup.js)
 *
 * Prerequisites:
 *   - Descript desktop app must be running (or recently used) so cookies exist
 *   - npm install (jszip, better-sqlite3)
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import { fileURLToPath } from "node:url";

import {
  getDescriptJWT,
  ensureFreshJwt,
  api,
  ApiShapeError,
  transformCommitForPost,
  cleanCommitMetadata,
  postCommitsInBatches,
  copyMediaAssets,
  getDriveId,
  jwtTimeRemaining,
} from "../lib/descript-api.js";
import { appWarnings, validateDocumentDeep } from "../lib/validate-project-lib.js";
import type { DescriptDocument, Commit, ProjectInfo, SignedUploadUrlResponse } from "../lib/types.js";
import { renderedDuration } from "../lib/coordinate-clock.js";
import { jsonIn } from "../lib/zip-json.js";
import { commandFlags } from "./flags.js";
import { inputPath } from "./typed-path.js";

// --- S3 document upload fallback (unique to this file) ---

function assertSignedUrl(data: unknown, context: string): asserts data is SignedUploadUrlResponse {
  const d = data as Record<string, unknown>;
  if (!d || typeof d !== "object") throw new ApiShapeError(context, "object", data);
  if (typeof d.signed_url !== "string") throw new ApiShapeError(context, "signed_url: string", d.signed_url);
}

async function getSignedUploadUrl(jwt: string, projectId: string, contentType: string, filename: string): Promise<SignedUploadUrlResponse> {
  const ext = path.extname(filename);
  const base = path.basename(filename, ext);
  const result = await api<SignedUploadUrlResponse>("GET", `/projects/${projectId}/upload_file?content_type=${encodeURIComponent(contentType)}&extension=${encodeURIComponent(ext)}&filename=${encodeURIComponent(base)}`, null, jwt);
  assertSignedUrl(result, `GET /projects/${projectId}/upload_file`);
  return result;
}

async function uploadToSignedUrl(signedUrl: string, data: string, contentType: string): Promise<void> {
  const res = await fetch(signedUrl, {
    method: "PUT",
    headers: { "Content-Type": contentType },
    body: data,
  });
  if (!res.ok) {
    throw new Error(`Upload failed: ${res.status} ${res.statusText}`);
  }
}

/** What a revision says of each composition. */
export const compositionSummaries = (doc: DescriptDocument) =>
  doc.compositions.map((c) => ({
    id: c.id,
    name: c.name || "Untitled",
    duration: c.timeline.superTau.taus.reduce((sum, t) => sum + renderedDuration(t.audioSegment), 0),
    media_type: "audio",
  }));

async function uploadDocumentFallback(jwt: string, projectId: string, doc: DescriptDocument, assetJsons: Record<string, unknown>, alignmentAssets: Record<string, unknown>): Promise<void> {
  console.log("\n   Uploading document to S3 (flatten mode)...");
  const docJson = JSON.stringify(doc);
  const docFilename = `document-${crypto.randomUUID().replace(/-/g, "")}.json`;
  const { signed_url } = await getSignedUploadUrl(
    jwt, projectId, "application/json", docFilename
  );
  await uploadToSignedUrl(signed_url, docJson, "application/json");
  const docUrl = `https://descript-assets.s3.amazonaws.com/${projectId}/${docFilename}`;
  console.log(`   Document uploaded (${docJson.length} bytes)`);

  // Upload alignment assets
  const revisionAssets: Record<string, unknown> = {};
  const alignmentUrls: Record<string, { url: string; size: number }> = {};
  for (const [key, alignData] of Object.entries(alignmentAssets)) {
    const filename = `alignment-${crypto.randomUUID().replace(/-/g, "")}.json`;
    const payload = JSON.stringify(alignData);
    const { signed_url: alignSignedUrl } = await getSignedUploadUrl(
      jwt, projectId, "application/json", filename
    );
    await uploadToSignedUrl(alignSignedUrl, payload, "application/json");
    const alignUrl = `https://descript-assets.s3.amazonaws.com/${projectId}/${filename}`;
    alignmentUrls[key] = { url: alignUrl, size: payload.length };
  }

  for (const [key, assetData] of Object.entries(assetJsons)) {
    if (key.endsWith(".json")) {
      const mediaRefId = key.replace(/\.json$/, "");
      if (alignmentUrls[mediaRefId]) {
        revisionAssets[key] = {
          url: alignmentUrls[mediaRefId].url,
          copied_from_url: (assetData as Record<string, unknown>).url,
          size: alignmentUrls[mediaRefId].size,
        };
      } else {
        revisionAssets[key] = assetData;
      }
    } else {
      revisionAssets[key] = assetData;
    }
  }

  // Create revision
  const revisionId = crypto.randomUUID();
  await api<void>(
    "POST",
    `/projects/${projectId}/revisions?content_format_version=2`,
    {
      id: revisionId,
      message: "Import from backup",
      bundle_version: "1.0.0",
      contents: {
        content_url: docUrl,
        content: { url: docUrl, size: docJson.length },
        assets: revisionAssets,
        json: {},
      },
      composition_summaries: compositionSummaries,
    },
    jwt
  );
  console.log(`   Revision created: ${revisionId}`);
}

// --- Exports for reuse by other scripts ---

export {
  getDescriptJWT,
  ensureFreshJwt,
  api,
  transformCommitForPost,
  cleanCommitMetadata,
  postCommitsInBatches,
  copyMediaAssets,
  getDriveId,
};

// --- Main (CLI only) ---

async function main(): Promise<void> {
  const { positional: [typed], options } = commandFlags({ booleans: ["flatten"] });
  const flatten = "flatten" in options;

  if (!typed) {
    console.error("Usage: descript import <input.debackup> [--flatten]");
    process.exit(1);
  }

  const backupPath = inputPath(typed);
  console.log(`Input: ${backupPath}`);
  if (flatten) console.log("Mode: flatten (skip commit replay, use S3 upload)");

  // 1. Auth
  console.log("\n1. Authenticating...");
  let jwt = getDescriptJWT();
  console.log(`   JWT acquired (expires in ${jwtTimeRemaining(jwt)}s)`);

  // 2. Parse backup
  console.log("\n2. Parsing backup...");
  const buf = fs.readFileSync(backupPath);
  const zip = await JSZip.loadAsync(buf);

  const doc = await jsonIn<DescriptDocument>(zip, "document.json");
  const proj = await jsonIn<ProjectInfo>(zip, "project.json");

  const commitsFile = zip.file("commits.json");
  const commits: Commit[] | null = commitsFile
    ? JSON.parse(await commitsFile.async("string")) as Commit[]
    : null;

  console.log(`   Project: "${proj.name}" (source ID: ${proj.id})`);
  console.log(`   Document version: ${doc.documentVersion}`);
  console.log(`   Commits: ${commits ? commits.length : "none"}`);

  // Collect asset JSONs and alignment assets
  const assetJsons: Record<string, unknown> = {};
  const alignmentAssets: Record<string, unknown> = {};
  for (const [name, file] of Object.entries(zip.files)) {
    if (file.dir) continue;
    if (name.startsWith("assetJsons/")) {
      assetJsons[path.basename(name)] = JSON.parse(await file.async("string"));
    } else if (name.startsWith("alignmentAssets/")) {
      const key = path.basename(name, ".json");
      alignmentAssets[key] = JSON.parse(await file.async("string"));
    }
  }
  console.log(`   Asset JSONs: ${Object.keys(assetJsons).length}`);
  console.log(`   Alignment assets: ${Object.keys(alignmentAssets).length}`);

  // 2b. Validate document before importing
  console.log("\n   Validating document...");
  const validation = validateDocumentDeep(doc);
  if (validation.errors.length > 0) {
    console.error("\n   Document validation FAILED — aborting import:");
    for (const err of validation.errors) console.error(`     ERROR: ${err}`);
    for (const warn of validation.warnings) console.warn(`     WARN: ${warn}`);
    process.exit(1);
  }
  validation.warnings.push(...appWarnings(doc)); // a backup of a broken project may be imported to repair it
  if (validation.warnings.length > 0) {
    for (const warn of validation.warnings) console.warn(`   WARN: ${warn}`);
  }
  console.log(`   Validation passed (${validation.info.length} checks)`);

  // 3. Create project
  console.log("\n3. Creating project...");
  const projectId = crypto.randomUUID();
  const project = await api<ProjectInfo>(
    "POST",
    "/projects",
    {
      id: projectId,
      name: proj.name,
      drive_id: await getDriveId(jwt),
      is_live_collab_enabled: true,
      is_storyboard_enabled: true,
    },
    jwt
  );
  console.log(`   Created: ${project.id} — "${project.name}"`);

  try {
    const useCommits = commits && commits.length > 0 && !flatten;

    if (useCommits) {
      // 4. Commit replay path
      jwt = ensureFreshJwt(jwt);
      console.log(`\n4. Replaying ${commits.length} commits...`);
      cleanCommitMetadata(commits);
      console.log("   Metadata cleaned");
      await postCommitsInBatches(jwt, projectId, commits);

      // 5. Copy media assets from source project
      jwt = ensureFreshJwt(jwt);
      console.log("\n5. Copying media assets from source project...");
      const mediaRefs = doc.mediaLibrary?.mediaRefs || [];
      await copyMediaAssets(jwt, projectId, proj.id, mediaRefs);
    } else {
      // 4. Flatten path — S3 upload
      jwt = ensureFreshJwt(jwt);
      console.log("\n4. Flatten path (S3 document upload)...");
      await uploadDocumentFallback(jwt, projectId, doc, assetJsons, alignmentAssets);
    }

    // 6. Mark as viewed
    jwt = ensureFreshJwt(jwt);
    console.log("\n6. Marking as viewed...");
    await api<void>("POST", `/users/me/projects/${projectId}/view`, {}, jwt);
    console.log("   Done");

    console.log("\n--- Import complete ---");
    console.log(`Project: ${proj.name}`);
    console.log(`ID: ${projectId}`);
    console.log(`URL: https://web.descript.com/${projectId}`);
    console.log(`Mode: ${useCommits ? "commit replay" : "flatten (S3)"}`);
  } catch (err) {
    console.error(`\nError: ${(err as Error).message}`);
    console.log("Cleaning up created project...");
    try {
      await api<void>("DELETE", `/projects/${projectId}`, null, jwt);
      console.log("Project deleted.");
    } catch (e) {
      console.error(`Failed to delete project: ${(e as Error).message}`);
    }
    process.exit(1);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: Error) => {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  });
}
