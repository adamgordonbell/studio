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

import { mainLine, type LogView } from "../commit-log.js";
import { isStudioMessage } from "../commit-note.js";
import { api } from "./transport.js";
import { applyDelta, decodeDelta } from "./validate-project-lib.js";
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
  /** set by fetchCommitLog on main commits: what this commit changed (annotateTouched) */
  touched?: Touched;
  [key: string]: unknown;
}

export interface CommitLog extends LogView<LogCommit> {
  index: number;
}

/**
 * Fetch the full commit log for a project, chronologically ordered.
 * Returns every commit the server retains, with `server.timestamp`.
 */
/** The log as last read, per project, for this process. The log only grows (every change,
 *  an undo included, is a new commit with the next server index), so a later read asks the
 *  server only for what came after: a full read of a long project is several seconds and the
 *  editor's start-up used to make three of them. */
const logMemo = new Map<string, CommitLog>();

/** Test seam: forget what was read. */
export function resetCommitLogMemo(): void {
  logMemo.clear();
}

export async function fetchCommitLog(jwt: string, projectId: string): Promise<CommitLog> {
  const had = logMemo.get(projectId);
  if (had && !had.partial && had.commits.length > 0) {
    try {
      const tail = await readLogFrom(jwt, projectId, had.index);
      const first = tail.commits[0]?.server?.index;
      // What comes back must start exactly where the memo ends; anything else and the memo is not trusted.
      if (tail.commits.length === 0 || first === had.index) {
        const merged: CommitLog = { commits: [...had.commits, ...tail.commits], index: tail.commits.length ? tail.index : had.index, partial: tail.partial };
        logMemo.set(projectId, merged);
        return { ...merged, commits: [...merged.commits] };
      }
    } catch {
      /* fall through to a full read */
    }
  }
  const full = await readLogFrom(jwt, projectId, 0);
  logMemo.set(projectId, full);
  return { ...full, commits: [...full.commits] };
}

async function readLogFrom(jwt: string, projectId: string, from: number): Promise<CommitLog> {
  // The server hands the log back 500 commits at a time, oldest first: `partial` says there
  // is more, and `index` is where the next page starts. Read every page: the newest commits
  // are the ones a stage or provenance question is about, and they are on the LAST page.
  const commits: LogCommit[] = [];
  let index = from;
  let partial = false;
  for (let page = 0; page < MAX_LOG_PAGES; page++) {
    const result = await api<{ commits?: LogCommit[]; index?: number; partial?: boolean }>(
      "GET",
      `/projects/${projectId}/collab/commits?index=${index}`,
      null,
      jwt
    );
    const got = result.commits ?? [];
    commits.push(...got);
    partial = result.partial ?? false;
    const next = result.index ?? index + got.length;
    if (!partial || !got.length || next <= index) break; // done, or a page that does not advance
    index = next;
  }
  // `partial` still true here means the log really is incomplete (the page cap, or a page
  // that would not advance): callers treat that as "cannot tell", never as "nothing happened".
  return { commits, index: commits.length ? (commits[commits.length - 1].server?.index ?? index) + 1 : index, partial };
}

/** 200 pages = 100,000 commits; the largest project seen has a few thousand. */
const MAX_LOG_PAGES = 200;

/**
 * The log, with what each commit changed worked out (`touched`): what lib/episode/stage.ts
 * reads. Costs a replay of the whole log, so it is asked for by the commands that need the
 * stage and not by every load. A log that cannot be replayed comes back without `touched`, and
 * `partial` as well unless its own chain shows that no commit is missing.
 */
export async function fetchStageLog(jwt: string, projectId: string): Promise<CommitLog> {
  const log = await fetchCommitLog(jwt, projectId);
  if (!log.partial && !annotateTouched(log.commits)) log.partial = !holdsEveryCommit(log.commits);
  return log;
}

/** Is every commit on main here, by the commits' own links? The first makes the whole document
 *  (it builds on nothing) and each later one names the one before it. The server's word that there
 *  are no more pages covers the end. */
export function holdsEveryCommit(commits: LogCommit[]): boolean {
  const main = mainLine(commits);
  const ref = (c: LogCommit) => c.graph?.ref ?? c.ref;
  const base = (c: LogCommit) => c.graph?.baseRef ?? (c as { baseRef?: string }).baseRef;
  if (main.length === 0) return false;
  try {
    if (base(main[0]) || !Array.isArray(decodeDelta(main[0].graph?.delta ?? main[0].delta).delta)) return false;
  } catch {
    return false;
  }
  return main.every((c, i) => !!ref(c) && (i === 0 || base(c) === ref(main[i - 1])));
}

// ─── What each commit changed ─────────────────────────────────────────────────

/** What one commit changed, read from its own delta. */
export interface Touched {
  /** names of the compositions it changed, made or removed */
  comps: string[];
  /** of those, the ones it made or removed whole (a build, a copy, a delete, a duplicate in the app) */
  whole: string[];
  /** top-level sections of the document it changed ("compositions", "sequenceScenes", "pinScenes", …) */
  sections: string[];
}

/**
 * For every commit on main, what it changed: replay the log from its first commit and read
 * each delta against the composition list as it stood before and after. This is what tells
 * an edit to one composition from an edit to another, for our commits and for the app's
 * alike; the commit's message says nothing about it (lib/commit-note.ts).
 *
 * Sets `touched` on each main commit. Returns false, having set nothing, when the log cannot
 * be replayed (it starts mid-history, a delta does not apply, the chain has a gap): callers
 * then cannot tell, and must not read that as "nothing changed".
 */
export function annotateTouched(commits: LogCommit[]): boolean {
  type RawComp = { id?: string; name?: string };
  const comps = (doc: unknown): RawComp[] => (doc as { compositions?: RawComp[] } | undefined)?.compositions ?? [];
  const idOf = (c: RawComp | undefined, i: number) => c?.id ?? `#${i}`;
  const out = new Map<LogCommit, Touched>();
  let doc: unknown;
  let lastRef: string | undefined;
  try {
    for (const c of mainLine(commits)) {
      const ref = c.graph?.ref ?? c.ref;
      const baseRef = (c.graph as { baseRef?: string } | undefined)?.baseRef ?? (c as { baseRef?: string }).baseRef;
      if (lastRef !== undefined && baseRef !== lastRef) return false; // a gap in the chain
      if (lastRef === undefined && baseRef) return false; // the log starts mid-history
      const deltaStr = c.graph?.delta ?? c.delta;
      const delta = decodeDelta(deltaStr).delta as Record<string, unknown> | unknown[] | undefined;
      const whole = Array.isArray(delta);
      const cd = whole ? delta : (delta)?.compositions;
      // The delta addresses compositions by their place in the list, and the list is diffed
      // place by place: remove the second of three and the delta says "the second changed
      // (into the third) and the third is gone". So a composition is told by its id, not its
      // place. When the list itself changed (anything added, removed or moved), what each
      // one was before is kept and compared after; when it did not, the places in the delta
      // are the compositions.
      const reshaped = whole || Array.isArray(cd) || (!!cd && typeof cd === "object" && Object.entries(cd as Record<string, unknown>).some(([k, v]) => k !== "_t" && (k.startsWith("_") || Array.isArray(v))));
      const before = comps(doc).map((x, i) => ({ id: idOf(x, i), name: x?.name ?? "", json: reshaped ? JSON.stringify(x) : "" }));
      doc = applyDelta(doc, deltaStr);
      const after = comps(doc).map((x, i) => ({ id: idOf(x, i), name: x?.name ?? "", raw: x }));
      lastRef = ref;
      const t: Touched = { comps: [], whole: [], sections: whole ? ["*"] : delta && typeof delta === "object" ? Object.keys(delta).filter((k) => k !== "_t") : [] };
      const add = (name: string | undefined, isWhole: boolean) => {
        if (!name) return;
        if (!t.comps.includes(name)) t.comps.push(name);
        if (isWhole && !t.whole.includes(name)) t.whole.push(name);
      };
      if (reshaped) {
        const was = new Map(before.map((x) => [x.id, x]));
        const now = new Map(after.map((x) => [x.id, x]));
        for (const x of before) if (!now.has(x.id)) add(x.name, true); // removed
        for (const x of after) {
          const b = was.get(x.id);
          if (!b) add(x.name, true); // made
          else if (JSON.stringify(x.raw) !== b.json) {
            add(x.name, false); // changed inside
            if (b.name !== x.name) add(b.name, false); // …and renamed
          }
        }
      } else if (cd && typeof cd === "object") {
        for (const key of Object.keys(cd as Record<string, unknown>)) {
          if (key === "_t") continue;
          const i = Number(key);
          add(after[i]?.name, false);
          if (before[i] && before[i].name !== after[i]?.name) add(before[i].name, false); // renamed
        }
      }
      out.set(c, t);
    }
  } catch {
    return false;
  }
  for (const [c, t] of out) c.touched = t;
  return true;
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
  if (msg && (CLI_MESSAGES.has(msg) || isStudioMessage(msg))) return "cli";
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
