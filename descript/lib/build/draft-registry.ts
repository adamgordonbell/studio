/**
 * build/draft-registry.ts — which draft file a composition was built from.
 *
 * `descript build` writes the pairing; `descript lint --draft` can declare one for a
 * composition built before this existed. Kept per project in `.draft-manifests/<projectId>.json`
 * as `{ "<composition name>": "<absolute path>" }` — local state, like the source-WAV manifest.
 * (A sequence's transcript file is recorded in the same manifest; see the end of this file.)
 * The draft is the reference the comp-draft-missing lint holds a composition to.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readStateFile, updateStateFile } from "../fst/state-dir.js";

/** `.draft-manifests/` next to the code, or under FST_STATE_DIR with the rest of the state kept here (fst/state-dir.ts). */
const manifestsDir = (): string => (process.env.FST_STATE_DIR ? path.join(process.env.FST_STATE_DIR, "draft-manifests") : path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", ".draft-manifests"));
const fileFor = (projectId: string, dir: string) => path.join(dir, `${projectId}.json`);

/** The pairing file itself and every file it names: what a cached lint must be keyed on. */
export function draftManifestFiles(projectId: string, dir: string = manifestsDir()): string[] {
  return [fileFor(projectId, dir), ...Object.values(readDraftManifest(projectId, dir))];
}

export function readDraftManifest(projectId: string, dir: string = manifestsDir()): Record<string, string> {
  const pairs = (m: unknown) => (m && typeof m === "object" ? (m as Record<string, string>) : undefined);
  return readStateFile(fileFor(projectId, dir), pairs, "no composition is held to its draft until it is built or linted with --draft again.") ?? {};
}

/** The draft a composition was built from, or null when none is recorded or the file is gone. */
export function draftPathFor(projectId: string, compName: string, dir: string = manifestsDir()): string | null {
  const p = readDraftManifest(projectId, dir)[compName];
  return p && fs.existsSync(p) ? p : null;
}

export function registerDraft(projectId: string, compName: string, draftPath: string, dir: string = manifestsDir()): void {
  if (!projectId) throw new Error("registerDraft: no project id");
  updateStateFile(fileFor(projectId, dir), { read: () => readDraftManifest(projectId, dir), text: (m) => JSON.stringify(m, null, 2) }, (m) => ({ ...m, [compName]: path.resolve(draftPath) }));
}

/** The recorded pairings of `names` with one more, for a run that records nothing (a dry run).
 *  `pathFor`: draftPathFor or transcriptPathFor. */
export function pairedWith(projectId: string, names: readonly string[], more: { name: string; file: string }, pathFor: typeof draftPathFor, dir: string = manifestsDir()): Record<string, string> {
  const recorded = names.flatMap((n) => {
    const file = pathFor(projectId, n, dir);
    return file ? [[n, file] as const] : [];
  });
  return { ...Object.fromEntries(recorded), [more.name]: path.resolve(more.file) };
}

// ─── a sequence and its transcript file ──────────────────────────────────────
// The other pairing: a sequence's text is meant to match the project's transcript.md one to
// one (seq-transcript-drift). Same manifest, under a key no composition name can take.

const seqKey = (sequenceLabel: string) => `sequence\u0000${sequenceLabel}`;

export function transcriptPathFor(projectId: string, sequenceLabel: string, dir: string = manifestsDir()): string | null {
  return draftPathFor(projectId, seqKey(sequenceLabel), dir);
}

export function registerTranscript(projectId: string, sequenceLabel: string, transcriptPath: string, dir: string = manifestsDir()): void {
  registerDraft(projectId, seqKey(sequenceLabel), transcriptPath, dir);
}
