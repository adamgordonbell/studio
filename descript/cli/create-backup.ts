#!/usr/bin/env tsx
/**
 * Generate a .debackup file from a live Descript project via API.
 *
 * Fetches commits from the API, replays them locally to reconstruct
 * the full document, then packages everything as a .debackup ZIP.
 *
 * Usage:
 *   node create-backup.js <project-id-or-url> [--output <path>]
 *
 * Prerequisites:
 *   - Descript desktop app must be running (or recently used) so cookies exist
 *   - npm install (jszip, better-sqlite3, jsondiffpatch)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getDescriptJWT,
  createBackup,
  packageBackup,
  parseProjectId,
  jwtTimeRemaining,
} from "../lib/descript-api";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let outputPath: string | null = null;
  let input: string | null = null;
  let force = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--output" && args[i + 1]) {
      outputPath = args[++i];
    } else if (args[i] === "--force") {
      force = true;
    } else if (!args[i].startsWith("--")) {
      input = args[i];
    }
  }

  if (!input) {
    console.error("Usage: node create-backup.js <project-id-or-url> [--output <path>] [--force]");
    process.exit(1);
  }

  const projectId = parseProjectId(input);
  if (!projectId) {
    console.error(`Cannot parse project ID from: ${input}`);
    process.exit(1);
  }

  // 1. Auth
  console.log("1. Authenticating...");
  const jwt = getDescriptJWT();
  console.log(`   JWT acquired (expires in ${jwtTimeRemaining(jwt)}s)`);

  // 2-5. Fetch, replay, validate, convert
  console.log("\n2. Creating backup...");
  const backup = await createBackup(jwt, projectId, { force });

  // 6. Package ZIP
  console.log("\n3. Packaging .debackup...");
  const buf = await packageBackup(backup);

  // Determine output path
  if (!outputPath) {
    const safeName = (backup.project.name || "project")
      .replace(/[^a-zA-Z0-9_.-]/g, "_")
      .replace(/_+/g, "_");
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const ts = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}.${pad(now.getMinutes())}`;
    const backupsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "backups");
    fs.mkdirSync(backupsDir, { recursive: true });
    outputPath = path.join(backupsDir, `${ts}_${safeName}.debackup`);
  }

  fs.writeFileSync(outputPath, buf);

  const sizeMB = (buf.length / 1024 / 1024).toFixed(1);
  console.log(`   Written: ${outputPath} (${sizeMB} MB)`);

  console.log("\n--- Backup complete ---");
  console.log(`Project: ${backup.project.name}`);
  console.log(`ID: ${backup.project.id}`);
  console.log(`Output: ${outputPath}`);
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
