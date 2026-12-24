/**
 * shared.ts — Shared CLI helpers for Descript commands.
 *
 * Interactive picker (prompt, formatAge, pickProject) and focused helpers for common auth → fetch → edit flows.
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
import { sequenceLabel } from "../lib/doc-helpers.js";
import { CompositionNameError, requireComposition, selectComposition, soleComposition } from "../lib/pick-comp.js";
import type { ProjectInfo, ResolvedSequence } from "../lib/types.js";
import { EXIT } from "./exit.js";
import { nowAbout } from "./flags.js";
import { episodeForProject } from "./first-arg.js";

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

export async function pickProject(jwt: string, say: (line: string) => void = console.log): Promise<string> {
  say("\nFetching recent projects...\n");
  const projects = await listProjects(jwt, { limit: 10 });

  if (projects.length === 0) {
    console.error("No projects found.");
    process.exit(EXIT.error);
  }

  const maxNameLen = Math.min(50, Math.max(...projects.map((p) => (p.name || "Untitled").length)));

  for (let i = 0; i < projects.length; i++) {
    const p = projects[i];
    const num = String(i + 1).padStart(2);
    const name = (p.name || "Untitled").substring(0, 50).padEnd(maxNameLen);
    const age = formatAge(p.updated_at || p.created_at || new Date().toISOString());
    say(`  ${num}. ${name}  ${age}`);
  }

  say("");
  const answer = await prompt("Pick a project (number): ");
  const idx = Number(answer) - 1;

  if (!Number.isInteger(idx) || idx < 0 || idx >= projects.length) {
    console.error("Invalid selection.");
    process.exit(EXIT.error);
  }

  const picked = projects[idx];
  say(`\nSelected: "${picked.name}" (${picked.id})`);
  return picked.id;
}

// ─── Focused helpers for auth → fetch → edit flows ──────────────────────────

/** Shortest non-UUID selector `resolveProjectId` will look up by listing projects. */
export const MIN_SELECTOR_LEN = 6;

/**
 * Match a short project selector against the project list: a unique id prefix wins (but over a
 * project with exactly that name, which is ambiguous), then an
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
  const exact = projects.filter((p) => (p.name ?? "").toLowerCase() === q);
  if (byPrefix.length > 0) {
    // a name of letters and digits can start another project's id: both are what was typed
    const meant = [...new Set([...byPrefix, ...exact])];
    return { match: meant.length === 1 ? meant[0] : undefined, candidates: meant };
  }
  if (exact.length === 1) return { match: exact[0], candidates: exact };
  const hits = exact.length > 1 ? exact : projects.filter((p) => (p.name ?? "").toLowerCase().includes(q));
  return { match: hits.length === 1 ? hits[0] : undefined, candidates: hits };
}

/** Exit code of a command that cannot tell which composition is meant. */
export const COMPOSITION_NAME_EXIT = 2;

/** The composition a typed `--comp` / `--composition` means (`selectComposition`, lib/pick-comp.ts);
 *  with none typed, the project's only one. None or several: prints which there are and exits 2. */
export function compositionOrExit<T extends Parameters<typeof requireComposition>[0][number]>(comps: readonly T[], name: string | undefined, projectName?: string): T {
  try {
    return name ? requireComposition(comps, name) : soleComposition(comps, projectName);
  } catch (e) {
    if (!(e instanceof CompositionNameError)) throw e;
    console.error(e.message);
    process.exit(COMPOSITION_NAME_EXIT);
  }
}

/** The sequence a command's words go to: the one `name` means, by the composition rule
 *  (lib/pick-comp.ts); with none typed, the only one with several tracks, or the only one there is.
 *  Several or none: why, listing them. Two over the same recordings count as several. */
export function chooseSequence<T extends { tracks: unknown[] }>(sequences: readonly T[], label: (s: T) => string, name: string | undefined): { sequence: T } | { error: string } {
  const list = (of: readonly T[]) => of.map((s) => `\n  ${label(s) || "(unnamed)"}`).join("") || " (none)";
  if (name) {
    const m = selectComposition(sequences.map((s) => ({ name: label(s), s })), name);
    if (m.status === "found") return { sequence: m.comp.s };
    return { error: `sequence "${name}" ${m.status === "none" ? "not found" : `is ambiguous: ${m.candidates.length} match`}. Sequences:${list(sequences)}` };
  }
  const multi = sequences.filter((s) => s.tracks.length >= 2);
  const candidates = multi.length ? multi : sequences;
  if (candidates.length === 1) return { sequence: candidates[0] };
  return { error: candidates.length ? `--sequence is required: the project has ${candidates.length} sequences:${list(candidates)}` : "the project has no sequence" };
}

/** The sequence whose text a transcript file is recorded for (`lint --transcript`), by its label: the one
 *  named exactly, else the first with several tracks, else the first. */
export function transcriptSequence(sequences: readonly ResolvedSequence[], name: string | undefined): { label: string } | { error: string } {
  if (!sequences.length) return { error: "--transcript: the project has no sequence" };
  const labels = sequences.map(sequenceLabel);
  const label = name ?? sequenceLabel(sequences.find((q) => q.tracks.length >= 2) ?? sequences[0]);
  if (!labels.includes(label)) return { error: `--sequence: no sequence "${label}" (have: ${labels.map((l) => JSON.stringify(l)).join(", ")})` };
  return { label };
}

/** chooseSequence for a command that writes: says which it took, or prints why not and exits 2. */
export function sequenceOrExit(sequences: readonly ResolvedSequence[], name: string | undefined): ResolvedSequence {
  const r = chooseSequence(sequences, sequenceLabel, name);
  if ("error" in r) {
    console.error(r.error);
    process.exit(COMPOSITION_NAME_EXIT);
  }
  console.log(`Sequence: "${sequenceLabel(r.sequence)}"`);
  return r.sequence;
}

/** `[<project>] <composition name>` as typed: one argument is the composition, its project to be picked. */
export function projectAndComposition([first, ...rest]: readonly string[]): { projectInput: string | null; compositionName: string } {
  return rest.length ? { projectInput: first, compositionName: rest.join(" ") } : { projectInput: null, compositionName: first };
}

/**
 * Auth + resolve project ID (from input or picker). Input may be a full id/URL, or — at least
 * MIN_SELECTOR_LEN chars — an id prefix or a name fragment, resolved against the project list
 * (one read-only GET). Ambiguity lists the candidates and exits instead of guessing. `say` takes
 * the progress lines: a command whose stdout is its document passes console.error.
 */
export async function resolveProjectId(input: string | null | undefined, say: (line: string) => void = console.log): Promise<{ jwt: string; projectId: string }> {
  const episode = input ? episodeForProject(input) : undefined;
  if (episode) {
    console.error(episode);
    process.exit(EXIT.error);
  }
  say("1. Authenticating...");
  const jwt = getDescriptJWT();
  say(`   JWT acquired (expires in ${jwtTimeRemaining(jwt)}s)`);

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
        process.exit(EXIT.error);
      }
      say(`   Project "${match.name}" (${match.id}) ← "${input}"`);
      projectId = match.id;
    } else {
      console.error(`Cannot parse project ID from: ${input} (an id prefix or name fragment needs ${MIN_SELECTOR_LEN}+ chars)`);
      process.exit(EXIT.error);
    }
  } else {
    projectId = await pickProject(jwt, say);
  }

  nowAbout({ project: projectId });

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

