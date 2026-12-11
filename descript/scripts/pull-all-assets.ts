/**
 * Download all API assets for a Descript project that aren't already on disk.
 *
 * Usage:
 *   npx tsx descript/scripts/pull-all-assets.ts <path.debackup> <episode-folder>
 *   npx tsx descript/scripts/pull-all-assets.ts <path.debackup> <episode-folder> --dry-run
 *
 * Fetches the full asset list from the API, checks what's already in the
 * episode folder tree, and downloads missing ones as FLAC to descript-assets/.
 */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import JSZip from "jszip";
import { getDescriptJWT, api, jwtTimeRemaining } from "../lib/descript-api.js";
import { downloadMediaArtifact } from "../lib/transport/assets.js";
import { ensureFreshJwt } from "../lib/transport/transport.js";

interface ApiAsset {
  id: string;
  lookup_key?: string;
  [key: string]: unknown;
}

const AUDIO_EXTS = new Set([".wav", ".mp3", ".m4a", ".flac", ".aac", ".ogg"]);

function scanDiskFiles(dir: string): Set<string> {
  const files = new Set<string>();
  function walk(d: string) {
    try {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        if (entry.name.startsWith(".")) continue;
        const full = path.join(d, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (AUDIO_EXTS.has(path.extname(entry.name).toLowerCase())) {
          files.add(entry.name.toLowerCase());
          files.add(path.basename(entry.name, path.extname(entry.name)).toLowerCase());
        }
      }
    } catch {}
  }
  walk(dir);
  return files;
}

/** Extract the filename from an S3 lookup_key URL */
function lookupKeyFilename(key: string): string {
  const url = new URL(key);
  return path.basename(url.pathname);
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const positional = args.filter(a => !a.startsWith("--"));
  const [backupPath, folderPath] = positional;

  if (!backupPath || !folderPath) {
    console.error("Usage: pull-all-assets.ts <path.debackup> <episode-folder> [--dry-run]");
    process.exit(1);
  }

  // Get project ID from backup
  const buf = fs.readFileSync(backupPath);
  const zip = await JSZip.loadAsync(buf);
  const proj = zip.file("project.json")
    ? JSON.parse(await zip.file("project.json")!.async("string"))
    : {};
  const doc = JSON.parse(await zip.file("document.json")!.async("string"));
  const projectId = proj.id || doc.projectId;
  const projectName = proj.name || path.basename(backupPath, ".debackup");

  console.log(`Project: ${projectName} (${projectId})`);

  // Fetch all API assets
  let jwt = getDescriptJWT();
  console.log(`JWT (expires in ${jwtTimeRemaining(jwt)}s)`);

  const result = await api<ApiAsset[] | { data: ApiAsset[] }>(
    "GET", `/projects/${projectId}/media_assets`, null, jwt
  );
  const apiAssets: ApiAsset[] = Array.isArray(result) ? result : (result as any).data || [];
  console.log(`API assets: ${apiAssets.length}`);

  // Scan disk
  const diskFiles = scanDiskFiles(folderPath);

  // Also build a set of lookup_key filenames already downloaded
  const existingLookupFiles = new Set<string>();
  try {
    const assetsDir = path.join(folderPath, "descript-assets");
    if (fs.existsSync(assetsDir)) {
      for (const f of fs.readdirSync(assetsDir)) {
        existingLookupFiles.add(f.toLowerCase());
      }
    }
  } catch {}

  // Figure out which assets to download
  const toDownload: { guid: string; filename: string }[] = [];
  const skipped: string[] = [];

  for (const asset of apiAssets) {
    if (!asset.lookup_key || !asset.id) continue;

    const origFilename = lookupKeyFilename(asset.lookup_key);
    const baseName = path.basename(origFilename, path.extname(origFilename)).toLowerCase();

    // Skip AI-generated overdub/imputation assets and internal scene bounces
    if (baseName.startsWith("imputation-") || baseName.startsWith("media_imputation-") || baseName.startsWith("scene_bounce-")) {
      skipped.push(`${origFilename} (generated)`);
      continue;
    }

    // Skip if a file with this base name exists on disk
    if (diskFiles.has(baseName) || diskFiles.has(origFilename.toLowerCase())) {
      skipped.push(origFilename);
      continue;
    }

    // Skip if we already have a flac version in descript-assets
    const flacName = baseName + ".flac";
    if (existingLookupFiles.has(flacName)) {
      skipped.push(`${origFilename} (flac exists)`);
      continue;
    }

    toDownload.push({ guid: asset.id, filename: baseName + ".flac" });
  }

  console.log(`Skipped: ${skipped.length}, To download: ${toDownload.length}`);
  if (skipped.length > 0 && skipped.length <= 10) {
    for (const s of skipped) console.log(`  skip: ${s}`);
  }

  if (toDownload.length === 0) {
    console.log("Nothing to download.");
    return;
  }

  if (dryRun) {
    console.log("\nDry run — would download:");
    for (const d of toDownload) console.log(`  ${d.filename} (${d.guid})`);
    return;
  }

  // Download
  const outDir = path.join(folderPath, "descript-assets");
  fs.mkdirSync(outDir, { recursive: true });

  let downloaded = 0;
  let failed = 0;
  for (const { guid, filename } of toDownload) {
    const outPath = path.join(outDir, filename);
    jwt = ensureFreshJwt(jwt);

    try {
      const cachedPath = await downloadMediaArtifact(jwt, projectId, guid, { type: "audio", quality: "original" });

      // Convert to FLAC
      execSync(`ffmpeg -v quiet -y -i "${cachedPath}" -c:a flac "${outPath}"`);

      // Clean cache
      try { fs.unlinkSync(cachedPath); } catch {}

      const sizeMB = (fs.statSync(outPath).size / 1024 / 1024).toFixed(1);
      console.log(`  ${filename} (${sizeMB} MB)`);
      downloaded++;
    } catch (e) {
      console.log(`  FAILED: ${filename} — ${(e as Error).message.substring(0, 100)}`);
      failed++;
    }
  }

  console.log(`\nDone: ${downloaded} downloaded, ${failed} failed, ${skipped.length} skipped`);
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
