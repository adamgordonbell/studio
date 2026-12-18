import { randomUUID } from "node:crypto";
/**
 * lib/commit-note.ts — what a commit we post says about itself.
 *
 * Every save ends as one commit in the project's own log on Descript, and that log is the
 * only record that travels with the project: it is there on another machine, and it also
 * holds the commits we did not make (the Descript app). Every commit there has a message;
 * the app's are a small fixed vocabulary ("Autosave", "extend clip", "undo"). Ours are the
 * same kind of thing: which tool, which operation, and nothing else.
 *
 *   studio: build
 *   studio: silence,remove-fillers
 *   studio: fst:trim
 *
 * Nothing of the user's goes in it: no composition name, no speaker, no file name. Those
 * would make every project's messages different from every other's, in a field whoever runs
 * the backend may count. WHICH composition a commit changed is read from the commit's own
 * change (lib/transport/history.ts → commitsTouched), which also answers it for the commits
 * we did not make.
 *
 * lib/episode/stage.ts reads the notes back to say what a rebuild would lose.
 */

import path from "node:path";

export interface CommitNote {
  /** operation names, e.g. ["silence", "remove-fillers"], ["build"], ["fst:trim"] */
  ops: string[];
}

const PREFIX = "studio: ";
/** An op as written: lower-case words, at most `tool:operation`. A parameter after that
 *  (FST's `spread:adam→don`) is dropped: it is the user's data, and it is not needed. */
const word = (s: string) =>
  s.trim().toLowerCase().split(":").slice(0, 2).map((w) => w.replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "")).filter(Boolean).join(":") || "edit";

export function formatCommitNote(note: CommitNote): string {
  return `${PREFIX}${[...new Set(note.ops.map(word))].join(",")}`;
}

/** The note a command gets when it passes none: its own file name (`cli/lint-project.ts` →
 *  `lint-project`). Enough to say "ours, and which command", which is what makes a new
 *  command show up in the record without being wired in. */
export function defaultCommitNote(): CommitNote {
  return { ops: [path.basename(process.argv[1] ?? "script").replace(/\.[cm]?[jt]s$/, "") || "script"] };
}

export function parseCommitNote(message: string | undefined): CommitNote | null {
  if (!message?.startsWith(PREFIX)) return null;
  // (notes written 2026-12-17 also carried ` comp="…"`; it is ignored)
  const m = /^(\S+)/.exec(message.slice(PREFIX.length));
  return m ? { ops: m[1].split(",") } : null;
}

export const isStudioMessage = (message: string | undefined): boolean => !!message?.startsWith(PREFIX);

/**
 * The `debug` block every posted commit must carry. The server refuses a commit without it
 * (400 "Invalid request payload input"; probed 2026-12-18: it needs app.version, app.name,
 * client.id, client.timestamp, client.storeId and client.index, and nothing else).
 *
 * It says as little as the server allows, and nothing that is ours. `app` is the app's own
 * fallback, the value its client writes when it has no app metadata for a commit
 * ({version: "unknown", name: "unknown"}), so no new client name or version reaches whoever
 * counts these, and nothing here claims to be the app or goes stale when the app moves on.
 * `client.id` / `storeId` are one pair per process, as the app has one per session, with
 * `index` counting the commits it has posted: not a fresh "client" for every save.
 */
const SESSION = { id: randomUUID(), storeId: randomUUID() };
let posted = 0;
export const COMMIT_APP = { version: "unknown", name: "unknown" } as const;
export function commitDebug(): { app: typeof COMMIT_APP; client: { id: string; timestamp: string; storeId: string; index: number } } {
  return { app: COMMIT_APP, client: { id: SESSION.id, timestamp: new Date().toISOString(), storeId: SESSION.storeId, index: ++posted } };
}
