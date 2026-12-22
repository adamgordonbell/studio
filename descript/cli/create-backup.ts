#!/usr/bin/env tsx
/**
 * Generate a .debackup file from a live Descript project via API.
 *
 * Fetches commits from the API, replays them locally to reconstruct
 * the full document, then packages everything as a .debackup ZIP.
 *
 * Usage:
 *   node create-backup.js <project> [--output <path>]
 *
 * Prerequisites:
 *   - Descript desktop app must be running (or recently used) so cookies exist
 *   - npm install (jszip, better-sqlite3, jsondiffpatch)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createBackup,
  packageBackup,
} from "../lib/descript-api";
import { commandFlags } from "./flags.js";
import { resolveProjectId } from "./shared.js";

async function main(): Promise<void> {
  const { positional: [input], options } = commandFlags({ values: ["output"], booleans: ["force"] });
  const force = "force" in options;
  let outputPath = options.output;

  if (!input) {
    console.error("Usage: descript backup <project> [--output <path>] [--force]");
    process.exit(1);
  }

  const { jwt, projectId } = await resolveProjectId(input);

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
