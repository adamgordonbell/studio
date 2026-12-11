#!/usr/bin/env tsx
/**
 * pull-sources.ts — Download audio source files for a test fixture.
 *
 * Reads a .debackup file, finds all per-track media refs with assetGuids,
 * and downloads the audio (transcribable m4a) into the fixture's sources/ dir.
 *
 * Usage:
 *   descript pull-sources <path-to-debackup>
 *   descript pull-sources test/fixtures/112/112.debackup
 *
 * Prerequisites:
 *   - Descript desktop app must be running (for JWT cookie)
 *   - The .debackup file must exist (run `descript backup` first)
 */

import fs from "node:fs";
import path from "node:path";
import JSZip from "jszip";
import { getDescriptJWT, jwtTimeRemaining } from "../lib/descript-api.js";
import { downloadMediaArtifact } from "../lib/transport/assets.js";
import { ensureFreshJwt } from "../lib/transport/transport.js";

interface MediaRef {
  id: string;
  displayName?: string;
  assetGuid?: string;
  guid?: string;
  asset?: { guid?: string };
  audio?: {
    duration?: number;
    trackSceneIds?: string[];
  };
  voiceover?: {
    metadata?: {
      alignment?: unknown[];
    };
    speakerIdentity?: {
      displayName?: string;
    };
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const videoMode = args.includes("--video");
  let filterPattern: string | undefined;
  const filterIdx = args.indexOf("--filter");
  if (filterIdx >= 0 && args[filterIdx + 1]) {
    filterPattern = args[filterIdx + 1].toLowerCase();
  }
  const flagArgs = new Set(["--video", "--filter"]);
  const positionalArgs = args.filter((a, i) => !flagArgs.has(a) && (i === 0 || !flagArgs.has(args[i - 1])));
  const backupPath = positionalArgs[0];

  if (!backupPath || backupPath.startsWith("--")) {
    console.error("Usage: descript pull-sources <path-to-debackup> [--video] [--filter <name>]");
    console.error("Example: descript pull-sources test/fixtures/112/112.debackup");
    console.error("         descript pull-sources path/to/project.debackup --video --filter wide-with-head");
    process.exit(1);
  }

  if (!fs.existsSync(backupPath)) {
    console.error(`File not found: ${backupPath}`);
    process.exit(1);
  }

  // Load the backup
  console.log(`1. Loading ${backupPath}...`);
  const buf = fs.readFileSync(backupPath);
  const zip = await JSZip.loadAsync(buf);

  const docJson = await zip.file("document.json")?.async("string");
  if (!docJson) {
    console.error("No document.json in backup");
    process.exit(1);
  }
  const doc = JSON.parse(docJson);

  const projJson = await zip.file("project.json")?.async("string");
  const project = projJson ? JSON.parse(projJson) : {};
  const projectId = project.id || doc.projectId;

  if (!projectId) {
    console.error("Cannot determine project ID from backup");
    process.exit(1);
  }

  console.log(`   Project: ${project.name || "(unnamed)"}`);
  console.log(`   ID: ${projectId}`);

  // Find per-track media refs (ones with assetGuids and alignment)
  const mediaRefs: MediaRef[] = doc.mediaLibrary?.mediaRefs || [];
  const trackRefs = mediaRefs.filter((ref: MediaRef) => {
    const guid = ref.assetGuid || ref.guid || ref.asset?.guid;
    const alignment = ref.voiceover?.metadata?.alignment;
    // Want refs that have audio with alignment (actual recordings, not combined refs)
    // Skip combined refs (ones with trackSceneIds) — they reference other scenes, not raw audio
    const isTrackRef = !ref.audio?.trackSceneIds?.length;
    if (!guid || !alignment || !alignment.length || !isTrackRef) return false;
    // Apply name filter if provided
    if (filterPattern) {
      const name = (ref.displayName || ref.id).toLowerCase();
      if (!name.includes(filterPattern)) return false;
    }
    return true;
  });

  if (trackRefs.length === 0) {
    console.log("   No downloadable track refs found");
    process.exit(0);
  }

  console.log(`\n2. Found ${trackRefs.length} track refs with alignment:`);
  for (const ref of trackRefs) {
    const words = (ref.voiceover?.metadata?.alignment as unknown[])?.length || 0;
    const speaker = ref.voiceover?.speakerIdentity?.displayName || ref.displayName || "?";
    const dur = ref.audio?.duration ? `${Math.round(ref.audio.duration)}s` : "?";
    console.log(`   ${speaker.padEnd(15)} ${String(words).padStart(6)} words  ${dur}`);
  }

  // Output directory: sources/ next to the .debackup file
  const fixtureDir = path.dirname(path.resolve(backupPath));
  const sourcesDir = path.join(fixtureDir, "sources");
  fs.mkdirSync(sourcesDir, { recursive: true });

  // Auth
  const mediaType = videoMode ? "video" : "audio";
  const ext = videoMode ? "mp4" : "m4a";
  console.log(`\n3. Downloading ${mediaType}...`);
  let jwt = getDescriptJWT();
  console.log(`   JWT acquired (expires in ${jwtTimeRemaining(jwt)}s)`);

  let downloaded = 0;
  for (const ref of trackRefs) {
    const assetGuid = (ref.assetGuid || ref.guid || ref.asset?.guid)!;
    const speaker = ref.voiceover?.speakerIdentity?.displayName || ref.displayName || ref.id.substring(0, 8);
    const safeName = speaker.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/-+/g, "-");
    const outPath = path.join(sourcesDir, `${safeName}.${ext}`);

    if (fs.existsSync(outPath)) {
      const sizeMB = (fs.statSync(outPath).size / 1024 / 1024).toFixed(1);
      console.log(`   ${path.basename(outPath)} — already exists (${sizeMB} MB), skipping`);
      downloaded++;
      continue;
    }

    jwt = ensureFreshJwt(jwt);
    console.log(`   ${path.basename(outPath)} — downloading (asset ${assetGuid.substring(0, 8)}...)...`);

    const cachedPath = await downloadMediaArtifact(jwt, projectId, assetGuid, { type: mediaType });
    fs.copyFileSync(cachedPath, outPath);

    const sizeMB = (fs.statSync(outPath).size / 1024 / 1024).toFixed(1);
    console.log(`   ${path.basename(outPath)} — done (${sizeMB} MB)`);
    downloaded++;
  }

  console.log(`\n--- Done ---`);
  console.log(`Downloaded ${downloaded} source files to ${sourcesDir}`);
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
