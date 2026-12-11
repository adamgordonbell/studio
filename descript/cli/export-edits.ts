#!/usr/bin/env tsx
/**
 * export-edits.ts — Export keep ranges from a Descript composition to .edits.msm files.
 *
 * Fetches a Descript project via API, resolves the named composition,
 * extracts keep ranges from the composition taus, and writes:
 *   - One .edits.msm file per track in the backing sequence
 *   - A project.yaml with Descript metadata and track mapping
 *
 * Usage:
 *   npx tsx descript/cli/export-edits.ts <projectId> <compositionName> --out <dir>
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDescriptJWT, fetchDocument, parseProjectId, jwtTimeRemaining } from "../lib/descript-api.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { extractKeepsFromComposition, formatEditsFile } from "../lib/extract-edits.js";
import type { ResolvedComposition } from "../lib/types.js";
import { assetGuidOf, compositionSource } from "../lib/composition-source.js";

/**
 * Find a composition by name (case-insensitive match).
 * Throws with available names if not found.
 */
function findComposition(compositions: ResolvedComposition[], name: string): ResolvedComposition {
  const match = compositions.find((c) => c.composition.name?.toLowerCase() === name.toLowerCase());
  if (!match) {
    const available = compositions.map((c) => c.composition.name || "(unnamed)").join(", ");
    throw new Error(`Composition "${name}" not found. Available: ${available}`);
  }
  return match;
}

/**
 * Format a project.yaml as a plain string (no yaml dependency needed).
 */
function formatProjectYaml(opts: {
  projectId: string;
  projectName: string;
  compositionName: string;
  /** stable across renames in Descript; sync-edits finds the composition by it */
  compositionId?: string;
  tracks: { name: string; file: string; assetGuid: string }[];
}): string {
  const lines: string[] = [];
  lines.push("descript:");
  lines.push(`  projectId: ${opts.projectId}`);
  lines.push(`  projectName: "${opts.projectName}"`);
  lines.push(`  compositionName: "${opts.compositionName}"`);
  if (opts.compositionId) lines.push(`  compositionId: ${opts.compositionId}`);
  lines.push("  tracks:");
  for (const track of opts.tracks) {
    lines.push(`    - name: ${track.name}`);
    lines.push(`      file: ${track.file}`);
    lines.push(`      assetGuid: ${track.assetGuid}`);
  }
  lines.push("");
  return lines.join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let input: string | null = null;
  let compositionName: string | null = null;
  let outDir: string | null = null;

  for (let i = 0; i < args.length; i++) {
    if ((args[i] === "--out" || args[i] === "--output") && args[i + 1]) {
      outDir = args[++i];
    } else if (!args[i].startsWith("--")) {
      if (!input) {
        input = args[i];
      } else if (!compositionName) {
        compositionName = args[i];
      }
    }
  }

  if (!input || !compositionName) {
    console.error("Usage: npx tsx descript/cli/export-edits.ts <projectId> <compositionName> --out <dir>");
    process.exit(1);
  }

  const projectId = parseProjectId(input);
  if (!projectId) {
    console.error(`Cannot parse project ID from: ${input}`);
    process.exit(1);
  }

  if (!outDir) {
    console.error("--out <dir> is required");
    process.exit(1);
  }

  // 1. Auth
  console.log("1. Authenticating...");
  const jwt = getDescriptJWT();
  console.log(`   JWT acquired (expires in ${jwtTimeRemaining(jwt)}s)`);

  // 2. Fetch document
  console.log("\n2. Fetching document...");
  const { doc, project } = await fetchDocument(jwt, projectId, { readOnly: true });

  // 3. Resolve project structure
  console.log("\n3. Resolving project structure...");
  const resolved = resolveProject(doc);
  console.log(`   ${resolved.sequences.length} sequences, ${resolved.compositions.length} compositions`);

  // 4. Find composition
  console.log(`\n4. Finding composition "${compositionName}"...`);
  const composition = findComposition(resolved.compositions, compositionName);
  const tauCount = composition.taus.length;
  const durationSec = composition.duration.toFixed(1);
  console.log(`   Found: "${composition.composition.name}" (${tauCount} taus, ${durationSec}s)`);

  // 5. What it was cut from: a sequence's tracks, or a single recording
  console.log("\n5. Finding its source...");
  const source = compositionSource(composition, resolved.sequences);
  console.log(
    `   ${source.kind === "sequence" ? "Sequence" : "Recording"}: "${source.label}" with ${source.tracks.length} track(s)`,
  );

  // 6. Extract keeps
  console.log("\n6. Extracting keep ranges...");
  const keeps = extractKeepsFromComposition(composition);
  const totalKeepMs = keeps.reduce((sum, k) => sum + (k.sourceEndMs - k.sourceStartMs), 0);
  console.log(`   ${keeps.length} keeps totaling ${(totalKeepMs / 1000).toFixed(1)}s`);

  if (keeps.length > 0) {
    console.log(
      `   First keep: ${keeps[0].sourceStartMs.toFixed(0)}-${keeps[0].sourceEndMs.toFixed(0)}ms ` +
        `(source offset ${(keeps[0].sourceStartMs / 1000).toFixed(1)}s)`,
    );
  }

  // 7. Write output files
  console.log(`\n7. Writing output to ${outDir}/...`);
  fs.mkdirSync(outDir, { recursive: true });

  const syncedAt = new Date().toISOString();

  // Write one .edits.msm per track
  const trackInfo: { name: string; file: string; assetGuid: string }[] = [];
  for (const track of source.tracks) {
    const sceneName = track.name;
    const safeFileName = sceneName.replace(/[^a-zA-Z0-9._-]/g, "-");
    const editsFileName = `${safeFileName}.edits.msm`;
    const editsPath = path.join(outDir, editsFileName);

    // Add track-specific description
    const trackEditsContent = formatEditsFile(keeps, {
      description: `${safeFileName}.edits.msm — ordered keep ranges from source recording`,
      compositionName: composition.composition.name ?? compositionName,
      syncedAt,
    });

    fs.writeFileSync(editsPath, trackEditsContent);
    console.log(`   Wrote ${editsFileName}`);

    const assetGuid = assetGuidOf(track.mediaRef) ?? "unknown";

    trackInfo.push({
      name: sceneName,
      file: `${safeFileName}.mp4`,
      assetGuid,
    });
  }

  // Write project.yaml
  const yamlContent = formatProjectYaml({
    projectId,
    projectName: project.name,
    compositionName: composition.composition.name ?? compositionName,
    compositionId: composition.composition.id,
    tracks: trackInfo,
  });

  const yamlPath = path.join(outDir, "project.yaml");
  fs.writeFileSync(yamlPath, yamlContent);
  console.log(`   Wrote project.yaml`);

  // Summary
  console.log("\n--- Export complete ---");
  console.log(`Project: ${project.name}`);
  console.log(`Composition: ${composition.composition.name}`);
  console.log(`Keeps: ${keeps.length} (${(totalKeepMs / 1000).toFixed(1)}s)`);
  console.log(`Tracks: ${source.tracks.length}`);
  console.log(`Output: ${outDir}/`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err: Error) => {
    console.error(`Fatal: ${err.message}`);
    process.exit(1);
  });
}

export { findComposition, formatProjectYaml };
