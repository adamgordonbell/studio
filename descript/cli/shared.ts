/**
 * shared.ts — Shared CLI helpers for Descript commands.
 *
 * Interactive picker (prompt, formatAge, pickProject), arg parsing,
 * and focused helpers for common auth → fetch → edit flows.
 */

import readline from "node:readline";
import {
  getDescriptJWT,
  listProjects,
  parseProjectId,
  jwtTimeRemaining,
} from "../lib/descript-api.js";
import { serverMergeWarnings } from "../lib/transport/history.js";
import { readMergeAcks } from "../lib/fst/merge-acks.js";
import { CompositionNameError, requireComposition } from "../lib/pick-comp.js";
import type { ProjectInfo } from "../lib/types.js";

// ─── Interactive picker ──────────────────────────────────────────────────────

export function prompt(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

export function formatAge(dateStr: string): string {
  const ms = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(ms / 60000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export async function pickProject(jwt: string): Promise<string> {
  console.log("\nFetching recent projects...\n");
  const projects = await listProjects(jwt, { limit: 10 });

  if (projects.length === 0) {
    console.error("No projects found.");
    process.exit(1);
  }

  const maxNameLen = Math.min(50, Math.max(...projects.map((p) => (p.name || "Untitled").length)));

  for (let i = 0; i < projects.length; i++) {
    const p = projects[i];
    const num = String(i + 1).padStart(2);
    const name = (p.name || "Untitled").substring(0, 50).padEnd(maxNameLen);
    const age = formatAge(p.updated_at || p.created_at || new Date().toISOString());
    console.log(`  ${num}. ${name}  ${age}`);
  }

  console.log("");
  const answer = await prompt("Pick a project (number): ");
  const idx = parseInt(answer, 10) - 1;

  if (isNaN(idx) || idx < 0 || idx >= projects.length) {
    console.error("Invalid selection.");
    process.exit(1);
  }

  const picked = projects[idx];
  console.log(`\nSelected: "${picked.name}" (${picked.id})`);
  return picked.id;
}

// ─── Arg parsing ─────────────────────────────────────────────────────────────

/**
 * Parse CLI args into positional args and named --flag value pairs.
 * Boolean flags (not in namedFlags) are collected into options with value "true".
 */
export function parseArgs(
  args: string[],
  namedFlags: string[],
): { positional: string[]; options: Record<string, string> } {
  const options: Record<string, string> = {};
  const positional: string[] = [];
  const flagSet = new Set(namedFlags);

  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith("--")) {
      const flag = args[i].slice(2);
      if (flagSet.has(flag) && i + 1 < args.length) {
        options[flag] = args[++i];
      } else {
        options[flag] = "true";
      }
    } else {
      positional.push(args[i]);
    }
  }

  return { positional, options };
}

// ─── Focused helpers for auth → fetch → edit flows ──────────────────────────

/** Shortest non-UUID selector `resolveProjectId` will look up by listing projects. */
export const MIN_SELECTOR_LEN = 6;

/**
 * Match a short project selector against the project list: a unique id prefix wins, then an
 * exact (case-insensitive) name, then a unique case-insensitive name substring. `match` is set
 * only when exactly one project qualifies; `candidates` carries whatever the last stage found
 * so the caller can list them (empty = nothing matched, 2+ = ambiguous). Pure; no network.
 */
export function matchProjectSelector(
  projects: ProjectInfo[],
  selector: string,
): { match?: ProjectInfo; candidates: ProjectInfo[] } {
  const q = selector.toLowerCase();
  const byPrefix = projects.filter((p) => p.id.toLowerCase().startsWith(q));
  if (byPrefix.length > 0) return { match: byPrefix.length === 1 ? byPrefix[0] : undefined, candidates: byPrefix };
  const exact = projects.filter((p) => (p.name ?? "").toLowerCase() === q);
  if (exact.length === 1) return { match: exact[0], candidates: exact };
  const hits = exact.length > 1 ? exact : projects.filter((p) => (p.name ?? "").toLowerCase().includes(q));
  return { match: hits.length === 1 ? hits[0] : undefined, candidates: hits };
}

/** Exit code of a command given a composition name that means none, or several. */
export const COMPOSITION_NAME_EXIT = 2;

/** The composition a typed `--comp` / `--composition` means (`selectComposition`,
 *  lib/pick-comp.ts). None or several: prints which there are and exits 2. */
export function compositionOrExit<T extends Parameters<typeof requireComposition>[0][number]>(comps: readonly T[], name: string): T {
  try {
    return requireComposition(comps, name);
  } catch (e) {
    if (!(e instanceof CompositionNameError)) throw e;
    console.error(e.message);
    process.exit(COMPOSITION_NAME_EXIT);
  }
}

/**
 * Auth + resolve project ID (from input or picker). Input may be a full id/URL, or — at least
 * MIN_SELECTOR_LEN chars — an id prefix or a name fragment, resolved against the project list
 * (one read-only GET). Ambiguity lists the candidates and exits instead of guessing.
 */
export async function resolveProjectId(input: string | null): Promise<{ jwt: string; projectId: string }> {
  console.log("1. Authenticating...");
  const jwt = getDescriptJWT();
  console.log(`   JWT acquired (expires in ${jwtTimeRemaining(jwt)}s)`);

  let projectId: string;
  if (input) {
    const parsed = parseProjectId(input);
    if (parsed) {
      projectId = parsed;
    } else if (input.length >= MIN_SELECTOR_LEN) {
      const projects = await listProjects(jwt, { limit: 9999 });
      const { match, candidates } = matchProjectSelector(projects, input);
      if (!match) {
        const rows = candidates
          .map((p) => `  ${(p.name || "Untitled").substring(0, 50).padEnd(50)}  ${formatAge(p.last_viewed_at || p.updated_at || p.created_at || new Date().toISOString()).padEnd(8)}  ${p.id}`)
          .join("\n");
        console.error(
          candidates.length === 0
            ? `No project matches "${input}" (by id prefix or name). \`descript list\` shows recent ones.`
            : `"${input}" is ambiguous — ${candidates.length} projects match:\n${rows}`,
        );
        process.exit(1);
      }
      console.log(`   Project "${match.name}" (${match.id}) ← "${input}"`);
      projectId = match.id;
    } else {
      console.error(`Cannot parse project ID from: ${input} (an id prefix or name fragment needs ${MIN_SELECTOR_LEN}+ chars)`);
      process.exit(1);
    }
  } else {
    projectId = await pickProject(jwt);
  }

  // Server-merge alarm: a divergent app branch folded onto main can silently desync
  // the tracks (this morning's incident). Warn before any edit runs against it; the
  // named remedy (track-sync lint) is what proves whether the merge did damage.
  // Merges the owner acknowledged (FST banner dismiss → .fst-acks/) stay quiet.
  // Best-effort — never block a command on a diagnostic fetch (helper swallows errors).
  for (const w of await serverMergeWarnings(jwt, projectId, readMergeAcks(projectId))) {
    console.warn(`   ⚠ ${w.message}`);
  }

  return { jwt, projectId };
}

