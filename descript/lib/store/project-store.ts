/**
 * project-store.ts — I/O wrapper for loading and saving Descript projects.
 *
 * Wraps the existing transport layer into a stateful store that snapshots
 * on load and diffs on save. All transport imports are from lib/, not cli/.
 */

import { fetchCommitLog, fetchStageLog, type CommitLog } from "../transport/history.js";
import type { CommitNote } from "../commit-note.js";
import { createBackup, packageBackup } from "../transport/fetch.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { editProjectInPlace, listProjects } from "../transport/projects.js";
import { validateDocumentDeep } from "../transport/validate-project-lib.js";
import { validateDrift } from "../validate-drift.js";
import { lintForSave } from "../lint/index.js";
import { resolveProject } from "../doc-helpers.js";
import { noteOpenedAs } from "../project-local-id.js";
import type { ProjectInfo, ResolvedProject, DescriptDocument } from "../types.js";

interface LoadSnapshot {
  originalDoc: DescriptDocument;
  projectInfo: ProjectInfo;
  headRef: string;
  serverIndex: number;
}

export class ProjectStore {
  private jwt: string;
  private snapshots: Map<string, LoadSnapshot>;

  constructor(jwt: string) {
    this.jwt = jwt;
    this.snapshots = new Map();
  }

  /** List recent projects. */
  async list(): Promise<ProjectInfo[]> {
    return listProjects(this.jwt);
  }

  /** Load a project's full state. Snapshots for later diffing in save().
   *  Pass `force: true` to downgrade load validation errors to warnings.
   *
   *  `share: true` enables the structural-sharing fast commit:
   *  the snapshot's `originalDoc` IS the loaded doc (no `structuredClone`), so when the caller
   *  edits via `applyEdits(.., { share: true })` the produced doc shares unchanged subtrees with
   *  it and `save()`'s `jsondiffpatch.diff` short-circuits the unchanged ~99%. CONTRACT: in share
   *  mode the caller MUST use the share path and must never mutate `project.doc` in place — immer
   *  produces fresh docs and never touches the base, so the snapshot stays a pristine pre-edit
   *  diff base. (Only callers whose edits use immer-safe handlers may opt in; copyComposition is
   *  not immer-safe, so copy-composition must NOT pass share.) `originalDoc` is the *clamped*
   *  base the edit actually starts from (`resolveProject` heals the doc); on a healthy doc that
   *  heal is a no-op, so the committed delta is byte-identical to the clone path's. */
  async load(projectId: string, opts?: { force?: boolean; share?: boolean }): Promise<{ project: ResolvedProject; projectInfo: ProjectInfo }> {
    if (this.snapshots.has(projectId)) {
      throw new Error(`Project ${projectId} already loaded — call save() or discard() first`);
    }

    const backup = await createBackup(this.jwt, projectId, { force: opts?.force });

    // Snapshot base. Clone path: deep-clone the raw doc BEFORE resolveProject heals it, exactly
    // as before (own the invariant). Share path: keep the doc itself — resolveProject clamps it
    // below, and that same clamped object is what the caller edits, so the two share references.
    const originalDoc = opts?.share ? backup.doc : structuredClone(backup.doc);
    noteOpenedAs(backup.doc, projectId);
    const project = resolveProject(backup.doc);

    this.snapshots.set(projectId, {
      originalDoc,
      projectInfo: backup.project,
      headRef: backup.headRef,
      serverIndex: backup.serverIndex,
    });

    return { project, projectInfo: backup.project };
  }

  /** The save gate, without the save: every error `save()` would refuse on for this edited
   *  project — structural validation plus the lint assertions, with the loaded document as the
   *  no-new baseline. Empty means the save would commit. A dry run (`edit-comp`) reports this so
   *  "would this save?" is answered by the same code that decides it. */
  gate(projectId: string, project: ResolvedProject): string[] {
    const snapshot = this.snapshots.get(projectId);
    if (!snapshot) {
      throw new Error(`No snapshot for project ${projectId} — call load() first`);
    }
    // Structural errors already present in the loaded document are the project's, not this edit's:
    // Descript opens that project today, so a save that adds none of its own is accepted. Only
    // NEW structural errors block (same no-new rule the lint half has always used).
    const before = new Set(validateDocumentDeep(snapshot.originalDoc).errors);
    const fresh = validateDocumentDeep(project.doc).errors.filter((e) => !before.has(e));
    return [...fresh, ...lintForSave(project.doc, snapshot.originalDoc)];
  }

  /** Structural errors the loaded document already had — reported, never a save blocker. */
  preexisting(projectId: string): string[] {
    const snapshot = this.snapshots.get(projectId);
    if (!snapshot) throw new Error(`No snapshot for project ${projectId} — call load() first`);
    return validateDocumentDeep(snapshot.originalDoc).errors;
  }

  /** Save a modified project. Diffs against snapshot, validates, commits.
   *  Pass `force: true` to downgrade validation errors to warnings. */
  async save(projectId: string, project: ResolvedProject, opts?: { force?: boolean; backup?: boolean; note?: CommitNote }): Promise<{ headRef: string; serverIndex: number }> {
    const snapshot = this.snapshots.get(projectId);
    if (!snapshot) {
      throw new Error(`No snapshot for project ${projectId} — call load() first`);
    }

    // The save gate uses validateDocumentDeep ONLY — it implements Descript's
    // own `lJ` invariant (text vs raw alignment slice) across all scenes. The
    // older lib/validate-drift.ts is left in place as a development tool: it
    // checks "does our applyEdits-derived text match what we'd re-render from
    // formattedWords" and is useful for catching cascade bugs in tests, but
    // it OVER-reports drift on Descript-set state because our cross-talk dedup
    // is more aggressive than Descript's (we drop short backchannel "yeah"s
    // that Descript keeps in stored composition text). See validity-and-drift.md
    // "How to detect drift" and the comment at validate-project-lib.ts's
    // composition drift section.
    //
    // validateDocumentDeep has no duplicate-id or card-layer checks, so the save gate ALSO runs
    // the structural lint assertions (`saveGateRules`): the document-level rejections Descript
    // raises at load / on every edit, and the silent misroutes. Same blocker/--force semantics.
    // Composition text drift is among them (validateDocumentDeep skips compositions) as a
    // no-new check against the loaded doc: a save may not ADD drift (lib/lint/index.ts). Last, the
    // app's own validator, ported (lib/app-validate.ts), also no-new: it covers what the rules do
    // not, such as struck clips, pinned layers and dangling references.
    const errors = this.gate(projectId, project);
    const consistencyWarnings = validateDrift(project);
    if (consistencyWarnings.length > 0 && !opts?.force) {
      console.warn(`Note: ${consistencyWarnings.length} apply-edits consistency warning(s) (validateDrift) — not a save blocker.`);
    }
    if (errors.length > 0) {
      if (opts?.force) {
        console.warn(`Validation warnings (--force): ${errors.length} errors skipped`);
        for (const e of errors) console.warn(`   ${e}`);
      } else {
        this.snapshots.delete(projectId);
        throw new Error(`Validation failed: ${errors.join("; ")}`);
      }
    }

    // A full .debackup of the PRE-save document next to the project's other backups, so every
    // script save (lint --fix, repairs, one-offs) leaves the state it overwrote on disk. The FST
    // server persists through editProjectInPlace directly — per-edit backups there would be
    // hundreds a session — so this covers the CLI/script path only. Opt out with
    // `backup: false` (tests, bulk tooling that keeps its own).
    if (opts?.backup !== false && !process.env.VITEST) {
      try {
        const file = await writePreSaveBackup(snapshot.originalDoc, snapshot.projectInfo);
        console.log(`   Pre-save backup: ${file}`);
      } catch (e) {
        console.warn(`   Pre-save backup failed (continuing): ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    try {
      const r = await editProjectInPlace(this.jwt, {
        projectId,
        originalDoc: snapshot.originalDoc,
        editedDoc: project.doc,
        headRef: snapshot.headRef,
        serverIndex: snapshot.serverIndex,
        note: opts?.note,
      });
      return { headRef: r.newHeadRef, serverIndex: r.newServerIndex };
    } finally {
      this.snapshots.delete(projectId);
    }
  }

  /** The project's commit log on Descript: every commit, ours and anyone else's, oldest first
   *  (lib/episode/stage.ts reads a composition's stage from it). */
  commitLog(projectId: string): Promise<CommitLog> {
    return fetchStageLog(this.jwt, projectId);
  }

  /** The project's commit log without the replay (what the return gate reads: each commit's
   *  sections come from its own delta, lib/episode/rollup-version.ts touchedSections). */
  rawCommitLog(projectId: string): Promise<CommitLog> {
    return fetchCommitLog(this.jwt, projectId);
  }

  /** Discard a loaded project without saving. Clears the snapshot. */
  discard(projectId: string): void {
    this.snapshots.delete(projectId);
  }
}

/** backups/<ts>_<name>_pre-save.debackup — the loaded (pre-edit) document as a restorable backup. */
async function writePreSaveBackup(doc: DescriptDocument, projectInfo: ProjectInfo): Promise<string> {
  const buf = await packageBackup({ doc, project: projectInfo });
  const safeName = (projectInfo.name || "project").replace(/[^a-zA-Z0-9_.-]/g, "_").replace(/_+/g, "_");
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const ts = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}.${pad(now.getMinutes())}.${pad(now.getSeconds())}`;
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "backups");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${ts}_${safeName}_pre-save.debackup`);
  fs.writeFileSync(file, buf);
  return file;
}
