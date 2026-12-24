#!/usr/bin/env tsx
/**
 * Rename a LIVE Descript project via the API.
 *
 * Usage:
 *   descript rename-project <project-id-or-url> <new-name> [--dry-run]
 *
 * Renames in place — the project id/URL is unchanged, only its display name.
 * (Descript accepts PUT /projects/{id} {name}; PATCH is not routed.)
 *
 * NOTE: this replaced an earlier ".debackup file rename" tracer bullet. To
 * rename inside a backup file, edit project.json in the zip directly.
 */

import { fileURLToPath } from "node:url";
import { getDescriptJWT, api, listProjects } from "../lib/descript-api.js";
import type { ProjectInfo } from "../lib/types.js";
import { commandFlags } from "./flags.js";
import { EXIT, runMain } from "./exit.js";
import { episodeForProject } from "./first-arg.js";

const UUID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

/** Resolve an id / URL / exact project name to a single project. */
function resolveProject(input: string, projects: ProjectInfo[]): ProjectInfo {
  const byId = input.match(UUID)?.[1];
  if (byId) {
    const p = projects.find((x) => x.id === byId);
    if (!p) throw new Error(`No project with id ${byId}`);
    return p;
  }
  const named = projects.filter((x) => (x.name || "") === input);
  if (named.length === 0) throw new Error(episodeForProject(input) ?? `No project named "${input}"`);
  if (named.length > 1) throw new Error(`${named.length} projects named "${input}" — pass an id instead:\n` + named.map((x) => `  ${x.id}`).join("\n"));
  return named[0];
}

async function main(): Promise<void> {
  const { positional, options } = commandFlags("rename", { booleans: ["dry-run"] });
  const dryRun = "dry-run" in options;
  const [input, ...nameParts] = positional;
  const newName = nameParts.join(" ").trim();

  if (!input || !newName) {
    console.error("Usage: descript rename-project <project-id-or-url-or-name> <new-name> [--dry-run]");
    process.exit(EXIT.error);
  }

  const jwt = getDescriptJWT();
  const projects = await listProjects(jwt, { limit: 80 });
  const target = resolveProject(input, projects);
  const projectId = target.id;
  const oldName = target.name ?? "(unknown)";

  console.log(`Project ${projectId}`);
  console.log(`  "${oldName}"  →  "${newName}"${dryRun ? "   (dry-run)" : ""}`);
  if (dryRun) {
    console.log("Dry run — no change made.");
    return;
  }
  if (oldName === newName) {
    console.log("Name already matches — nothing to do.");
    return;
  }

  await api("PUT", `/projects/${projectId}`, { name: newName }, jwt);

  // Confirm via read-back
  const after = (await listProjects(jwt, { limit: 80 })).find((p) => p.id === projectId);
  if (after?.name === newName) {
    console.log(`Renamed. https://web.descript.com/${projectId}`);
  } else {
    console.error(`WARNING: read-back shows name "${after?.name}" — rename may not have applied.`);
    process.exit(EXIT.partial);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runMain(main);
}
