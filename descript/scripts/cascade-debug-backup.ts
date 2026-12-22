#!/usr/bin/env tsx
/**
 * cascade-debug-backup.ts — Run cascade-debug against a .debackup file + draft.md.
 *
 * Lets us exercise an offline corpus (a saved backup) without
 * uploading the debackup as a live Descript project.
 *
 * Usage:
 *   npx tsx descript/scripts/cascade-debug-backup.ts <path.debackup> <draft.md> [--llm-match]
 *
 * --llm-match compares the LLM tier too: an API call per line it has no cached answer for.
 */

import fs from "node:fs";
import JSZip from "jszip";
import { locateSegments } from "../lib/build/build-composition.js";
import { parseDraft } from "../lib/build/draft-model.js";
import { resolveProject } from "../lib/doc-helpers.js";
import type { DescriptDocument } from "../lib/types.js";

async function loadFromBackup(filePath: string): Promise<DescriptDocument> {
  const buf = fs.readFileSync(filePath);
  const zip = await JSZip.loadAsync(buf);
  const docFile = zip.file("document.json");
  if (!docFile) throw new Error("No document.json in backup");
  return JSON.parse(await docFile.async("string")) as DescriptDocument;
}

async function main() {
  const [, , debackupPath, draftPath] = process.argv;
  if (!debackupPath || !draftPath) {
    console.error("Usage: tsx cascade-debug-backup.ts <path.debackup> <draft.md>");
    process.exit(1);
  }
  console.log(`Loading ${debackupPath}...`);
  const doc = await loadFromBackup(debackupPath);
  const project = resolveProject(doc);

  console.log(`Parsing ${draftPath}...`);
  const segments = parseDraft(fs.readFileSync(draftPath, "utf-8"));

  console.log(`Locating with cascadeDebug...\n`);
  await locateSegments(
    segments,
    project.sequences,
    project.tracks,
    project.compositions,
    project.voiceMap,
    undefined,
    {
      cascadeDebug: true,
      findPassages: process.argv.includes("--llm-match") ? (await import("../lib/build/llm-match.js")).findPassagesByLlm : undefined,
    },
  );
}

main().catch((e) => { console.error(e); process.exit(1); });
