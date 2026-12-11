/**
 * Download a single media asset from a Descript project by asset GUID.
 *
 * Usage:
 *   npx tsx descript/scripts/pull-asset.ts <project-id> <asset-guid> --output <path>
 *   npx tsx descript/scripts/pull-asset.ts <path.debackup> <asset-guid> --output <path>
 *
 * Reads project ID from a .debackup file or directly. Downloads the audio
 * artifact and saves to the specified path.
 */
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import JSZip from "jszip";
import { getDescriptJWT, jwtTimeRemaining, parseProjectId } from "../lib/descript-api.js";
import { downloadMediaArtifact } from "../lib/transport/assets.js";

async function main() {
  const args = process.argv.slice(2);
  let outputPath: string | undefined;
  let videoMode = false;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--output" && args[i + 1]) outputPath = args[++i];
    else if (args[i] === "--video") videoMode = true;
    else if (!args[i].startsWith("--")) positional.push(args[i]);
  }

  const [source, assetGuid] = positional;
  if (!source || !assetGuid || !outputPath) {
    console.error("Usage: pull-asset.ts <project-id-or-debackup> <asset-guid> --output <path>");
    process.exit(1);
  }

  // Resolve project ID
  let projectId: string;
  if (source.endsWith(".debackup") && fs.existsSync(source)) {
    const buf = fs.readFileSync(source);
    const zip = await JSZip.loadAsync(buf);
    const projFile = zip.file("project.json");
    if (projFile) {
      const proj = JSON.parse(await projFile.async("string"));
      projectId = proj.id;
    } else {
      const docFile = zip.file("document.json");
      if (!docFile) { console.error("No project.json or document.json in backup"); process.exit(1); }
      const doc = JSON.parse(await docFile.async("string"));
      projectId = doc.projectId;
    }
  } else {
    projectId = parseProjectId(source) || source;
  }

  console.log(`Project: ${projectId}`);
  console.log(`Asset:   ${assetGuid}`);
  console.log(`Output:  ${outputPath}`);

  const jwt = getDescriptJWT();
  console.log(`JWT acquired (expires in ${jwtTimeRemaining(jwt)}s)`);

  const type = videoMode ? "video" : "audio";
  console.log(`Downloading ${type} (original quality)...`);
  const cachedPath = await downloadMediaArtifact(jwt, projectId, assetGuid, { type, quality: "original" });

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  // Convert to FLAC if output path ends in .flac
  if (outputPath.endsWith(".flac") && !videoMode) {
    console.log(`Converting to FLAC...`);
    execSync(`ffmpeg -v quiet -y -i "${cachedPath}" -c:a flac "${outputPath}"`);
  } else {
    fs.copyFileSync(cachedPath, outputPath);
  }

  // Clean up cache entry to save local disk
  try { fs.unlinkSync(cachedPath); } catch {}

  const sizeMB = (fs.statSync(outputPath).size / 1024 / 1024).toFixed(1);
  console.log(`Written: ${outputPath} (${sizeMB} MB)`);
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
