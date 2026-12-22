#!/usr/bin/env tsx
/**
 * Clone a live Descript project.
 *
 * Fetches the document via createBackup(), then creates a new project
 * via importProject() which posts CRDT commits and copies media assets.
 *
 * Usage:
 *   tsx cli/clone-project.ts <project-id-or-url> [--name "..."]
 *   tsx cli/clone-project.ts                      # interactive picker
 */

import {
  createBackup,
  importProject,
} from "../lib/descript-api.js";
import { commandFlags } from "./flags.js";
import { resolveProjectId } from "./shared.js";

// ─── Main ────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  const { positional, options } = commandFlags({ values: ["name"], booleans: ["force"] });
  const input = positional[0] ?? null;
  const cloneName = options.name ?? null;
  const force = "force" in options;

  // 1-2. Auth + resolve project ID
  const { jwt, projectId } = await resolveProjectId(input);

  // 3. Fetch document
  console.log("\n2. Fetching project...");
  const backup = await createBackup(jwt, projectId, { force });
  const originalName = backup.project.name || "Untitled";
  console.log(`   Project: "${originalName}"`);

  // 4. Import as clone
  const name = cloneName || `${originalName} (copy)`;
  console.log(`\n3. Cloning as "${name}"...`);
  const { projectId: newId, url } = await importProject(jwt, {
    name,
    doc: backup.doc,
    sourceProjectId: projectId,
    force,
  });

  console.log("\n--- Clone complete ---");
  console.log(`Name: ${name}`);
  console.log(`ID: ${newId}`);
  console.log(`URL: ${url}`);
}

main().catch((err: Error) => {
  console.error(`Fatal: ${err.message}`);
  process.exit(1);
});
