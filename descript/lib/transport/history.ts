/**
 * history.ts — Fetch and interpret a project's full CRDT commit log.
 *
 * Unlike the sparse_graph path (createBackup / fetchDocument), which returns only
 * the reconstruction set (snapshot + linear commits on top, ~7-12 commits), the
 * `/projects/{id}/collab/commits?index=0` endpoint returns the FULL op-log —
 * every commit ever posted, in chronological order, with server timestamps.
 *
 * Provenance note: the server STRIPS the write-time `debug.app` block (which is
 * where `app.variant: "cli"` lives) from read responses. The only provenance
 * signals that survive are:
 *   - `edit.message`    — our CLI writes "In-place edit via CLI" (edit ops) and
 *                          "Duplicating from project" (clone/import). See
 *                          projects.ts:editProjectInPlace and
 *                          split-doc-for-commits.ts:generateCommits.
 *   - `edit.actionType` — desktop-app edits carry a Redux action type like
 *                          "EDITOR/TIMELINE/EXTEND_TAU". Our CLI commits never do.
 *   - `server.*`        — backend import activities (transcription, merges).
 * We classify each commit into cli / app / server / unknown from these.
 */

import { api } from "./transport.js";
import { decodeDelta } from "./validate-project-lib.js";
import type { DescriptDocument } from "../types.js";

export type CommitSource = "cli" | "app" | "server" | "unknown";

/** Raw commit shape as returned by the read endpoint (debug.app is stripped). */
export interface LogCommit {
  graph?: { ref?: string; baseRef?: string; delta?: string };
  delta?: string;
  ref?: string;
  edit?: {
    message?: string;
    actionType?: string;
    [key: string]: unknown;
  };
  server?: {
    index?: number;
    main?: boolean;
    timestamp?: string;
    userId?: string;
    userTime?: string;
  };
  [key: string]: unknown;
}

export interface CommitLog {
  commits: LogCommit[];
  index: number;
  partial: boolean;
}

/**
 * Fetch the full commit log for a project, chronologically ordered.
 * Returns every commit the server retains, with `server.timestamp`.
 */
export async function fetchCommitLog(jwt: string, projectId: string): Promise<CommitLog> {
  const result = await api<{ commits?: LogCommit[]; index?: number; partial?: boolean }>(
    "GET",
    `/projects/${projectId}/collab/commits?index=0`,
    null,
    jwt
  );
  return {
    commits: result.commits ?? [],
    index: result.index ?? 0,
    partial: result.partial ?? false,
  };
}

// ─── Provenance classification ────────────────────────────────────────────────

const CLI_MESSAGES = new Set(["In-place edit via CLI", "Duplicating from project"]);

/**
 * Classify a commit as cli / app / server / unknown from the surviving metadata.
 * - app:    has a Redux actionType (EDITOR/*, LIVE_COLLAB/*) — only the desktop app emits these.
 * - cli:    message is one of our programmatic markers and there is no actionType.
 * - server: backend import/merge activity (no actionType, non-CLI message).
 * - unknown: nothing distinguishing.
 */
export function classifyCommit(c: LogCommit): CommitSource {
  const actionType = c.edit?.actionType;
  if (actionType && /^[A-Z_]+\//.test(actionType)) return "app";
  const msg = c.edit?.message;
  if (msg && CLI_MESSAGES.has(msg)) return "cli";
  if (msg) return "server";
  return "unknown";
}

// ─── Server-merge detection ───────────────────────────────────────────────────

/** Merge-commit messages the server writes when it reconciles a divergent branch
 *  into main — the signature of this morning's incident (a stale desktop-app edit
 *  branch, forked ~20 commits back, folded onto the sequence, silently displacing
 *  a track scene). Both classify as "server" (a message, no Redux actionType). */
const MERGE_MESSAGES = new Set(["merge", "merge_dangling_head"]);

/** Server merge/merge_dangling_head commits in a log, chronological. Empty when a
 *  project's history is a clean linear CLI/app chain (the common case). */
export function findServerMerges(commits: LogCommit[]): LogCommit[] {
  return commits.filter(
    (c) => classifyCommit(c) === "server" && MERGE_MESSAGES.has(c.edit?.message ?? ""),
  );
}

/** One server-merge alarm, addressable so it can be acknowledged: `id` is the merge
 *  commit's ref (stable across fetches), `message` the human line to print/show. */
export interface MergeWarning {
  id: string;
  message: string;
}

/**
 * One warning per server merge in a project's history — the alarm the CLI and
 * fst-serve print (and the banner fst-serve shows) so a merge that may have
 * desynced the tracks can't pass unnoticed. Merges whose id is in `ackIds`
 * (verified by the owner — see lib/fst/merge-acks) are filtered out, so an alarm
 * fires until it is explicitly dismissed, then stays quiet. Best-effort: any
 * failure fetching the log yields `[]` rather than blocking a load/edit on a
 * diagnostic. The remedy it names — run the `track-sync` lint — is what actually
 * proves whether a given merge damaged the co-timing.
 */
export async function serverMergeWarnings(
  jwt: string,
  projectId: string,
  ackIds?: ReadonlySet<string>,
): Promise<MergeWarning[]> {
  let log: CommitLog;
  try {
    log = await fetchCommitLog(jwt, projectId);
  } catch {
    return [];
  }
  return findServerMerges(log.commits)
    .map((c, i) => {
      const ts = c.server?.timestamp;
      const when = ts ? new Date(ts).toLocaleString() : "an unknown time";
      return {
        id: c.graph?.ref ?? c.ref ?? `${ts ?? "merge"}#${i}`,
        message: `server merged a divergent app branch at ${when} — run lint (track-sync) and verify before editing`,
      };
    })
    .filter((w) => !ackIds?.has(w.id));
}

// ─── Delta summary ────────────────────────────────────────────────────────────

/** Safely walk a nested object path on an unknown value. */
function dig(v: unknown, ...path: string[]): Record<string, unknown> | undefined {
  let cur: unknown = v;
  for (const k of path) {
    if (!cur || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur && typeof cur === "object" ? (cur as Record<string, unknown>) : undefined;
}

/** jsondiffpatch array-delta marker. */
function isArrayDelta(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && (v as Record<string, unknown>)._t === "a";
}

/** Count added (+) and removed (-) entries in a jsondiffpatch array delta. */
function countArrayDelta(d: Record<string, unknown>): { added: number; removed: number; modified: number } {
  let added = 0, removed = 0, modified = 0;
  for (const key of Object.keys(d)) {
    if (key === "_t") continue;
    if (key.startsWith("_")) {
      // Removed/moved: [value, 0, 0] = delete, [, index, 3] = move
      const v = d[key] as unknown[];
      if (Array.isArray(v) && v[2] === 0) removed++;
    } else {
      const v = d[key];
      if (Array.isArray(v) && v.length === 1) added++;
      else modified++;
    }
  }
  return { added, removed, modified };
}

export interface DeltaSummary {
  /** Human one-line description of what changed. */
  text: string;
  /** Composition display names this commit touched (resolved against the doc). */
  compositions: string[];
  /** Top-level document sections touched. */
  sections: string[];
}

/**
 * Summarize a commit's delta: which compositions were touched, tau add/remove
 * counts, and which top-level sections changed. `compNames` maps composition
 * array index → display name (built by the caller from the reconstructed doc).
 */
export function summarizeDelta(deltaStr: string | undefined, compNames: Map<number, string>): DeltaSummary {
  let delta: Record<string, unknown> | undefined;
  try {
    const decoded = decodeDelta(deltaStr);
    delta = decoded.delta as Record<string, unknown> | undefined;
  } catch {
    delta = undefined;
  }
  if (!delta || typeof delta !== "object") {
    return { text: "(no change)", sections: [], compositions: [] };
  }
  // Top-level array delta = whole-document add/replace (jsondiffpatch wraps a new
  // value as [value]). Shows up on the initial "Duplicating from project" commit.
  if (Array.isArray(delta)) {
    return { text: "(full document)", sections: [], compositions: [] };
  }

  const sections = Object.keys(delta).filter((k) => k !== "_t");
  const comps: string[] = [];
  const parts: string[] = [];

  // Composition-level tau changes
  const compDelta = delta.compositions as Record<string, unknown> | undefined;
  if (compDelta && typeof compDelta === "object") {
    let tauAdded = 0, tauRemoved = 0, tauModified = 0, textEdits = 0;
    for (const key of Object.keys(compDelta)) {
      if (key === "_t") continue;
      const idx = parseInt(key.replace(/^_/, ""), 10);
      const name = compNames.get(idx);
      if (name && !comps.includes(name)) comps.push(name);
      // Drill into taus
      const cd = compDelta[key];
      if (Array.isArray(cd)) continue; // whole composition added/removed
      const taus = dig(cd, "timeline", "superTau", "taus");
      if (isArrayDelta(taus)) {
        const counts = countArrayDelta(taus);
        tauAdded += counts.added;
        tauRemoved += counts.removed;
        tauModified += counts.modified;
        // Count text-string diffs among modified taus
        for (const tk of Object.keys(taus)) {
          if (tk === "_t" || tk.startsWith("_")) continue;
          const t = taus[tk];
          if (dig(t, "text", "string")) textEdits++;
        }
      }
    }
    const tauBits: string[] = [];
    if (tauAdded) tauBits.push(`+${tauAdded} tau`);
    if (tauRemoved) tauBits.push(`-${tauRemoved} tau`);
    if (textEdits) tauBits.push(`${textEdits} text`);
    else if (tauModified) tauBits.push(`${tauModified} tau changed`);
    if (tauBits.length) parts.push(tauBits.join(" "));
  }

  // Other notable sections
  const others = sections.filter((s) => s !== "compositions");
  if (others.length) parts.push(others.join(","));

  let text = parts.join("  ");
  if (comps.length) text = `[${comps.join(", ")}] ${text}`.trim();
  if (!text) text = sections.join(",") || "(structural)";

  return { text, sections, compositions: comps };
}

/**
 * Reconstruct an index→composition-name map by replaying the commit log's deltas
 * far enough to know the composition list. Cheap: we only need names, so we apply
 * deltas to a stub doc and read `doc.compositions[i].name` at the end.
 *
 * Falls back to an empty map if replay fails — summaries then omit comp names.
 */
export function buildCompositionNameMap(doc: DescriptDocument | undefined): Map<number, string> {
  const map = new Map<number, string>();
  const comps = doc?.compositions ?? [];
  comps.forEach((c, i) => {
    if (c?.name) map.set(i, c.name);
  });
  return map;
}
