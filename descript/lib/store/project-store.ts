/**
 * project-store.ts — I/O wrapper for loading and saving Descript projects.
 *
 * Wraps the existing transport layer into a stateful store that snapshots
 * on load and diffs on save. All transport imports are from lib/, not cli/.
 */

import { freeze } from "immer";
import { notBefore } from "../no-new.js";
import { Refused } from "../refused.js";
import { fetchCommitLog, fetchStageLog, type CommitLog } from "../transport/history.js";
import type { CommitNote } from "../commit-note.js";
import { createBackup, packageBackup } from "../transport/fetch.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { editProjectInPlace, listProjects } from "../transport/projects.js";
import { validateDocumentDeep } from "../transport/validate-project-lib.js";
import { validateDrift } from "../validate-drift.js";
import { lintForSave, type SaveLintOptions } from "../lint/index.js";
import { leftOutLines, resolveProject } from "../doc-helpers.js";
import { keepSteps } from "./steps.js";
import { noteOpenedAs } from "../project-local-id.js";
import type { ProjectInfo, ResolvedProject, DescriptDocument } from "../types.js";

interface LoadSnapshot {
  originalDoc: DescriptDocument;
  /** the document `load` gave out: a command's edits start from it */
  given: DescriptDocument;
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
   *  Without `share` the snapshot is a clone, and a command may write `project.doc` in place.
   *
   *  `share: true` is the fast commit: the snapshot IS the loaded document, frozen, so an edit made
   *  with `applyEdits(.., { share: true })` shares every unchanged part with it and `save()`'s diff
   *  passes over them. A write in place would change both sides of that diff and be saved nowhere,
   *  without a word: frozen, it throws where it is made. What is shared is the *repaired* document the
   *  edit starts from (`resolveProject` returns one); a healthy one needs no repair, so the delta is
   *  the clone's, byte for byte.
   *
   *  `stored` is the document as Descript has it, before any repair (what `lint` judges). It is the
   *  snapshot: read it, never write it. Under `share` a repair may have changed it. */
  async load(projectId: string, opts?: { force?: boolean; share?: boolean }): Promise<{ project: ResolvedProject; projectInfo: ProjectInfo; stored: DescriptDocument }> {
    if (this.snapshots.has(projectId)) {
      throw new Error(`Project ${projectId} already loaded — call save() or discard() first`);
    }

    const backup = await createBackup(this.jwt, projectId, { force: opts?.force });

    noteOpenedAs(backup.doc, projectId);
    // Snapshot base. Clone path: the doc as stored, cloned, since a command may write project.doc in
    // place. Share path: the repaired doc the caller edits, so that the two share references.
    const cloned = opts?.share ? undefined : structuredClone(backup.doc);
    const project = resolveProject(backup.doc);
    const originalDoc = cloned ?? freeze(project.doc, true);
    for (const line of leftOutLines(project)) console.warn(`   ⚠ ${line}`);

    keepSteps();
    this.snapshots.set(projectId, {
      originalDoc,
      given: project.doc,
      projectInfo: backup.project,
      headRef: backup.headRef,
      serverIndex: backup.serverIndex,
    });

    return { project, projectInfo: backup.project, stored: originalDoc };
  }

  /** The save gate, without the save: every error `save()` would refuse on for this edited
   *  project (`saveFindings`), with the loaded document as the baseline. Empty means the save would
   *  commit. A dry run reports this so "would this save?" is answered by the same code that
   *  decides it. */
  gate(projectId: string, project: ResolvedProject, opts?: SaveLintOptions): string[] {
    const snapshot = this.snapshots.get(projectId);
    if (!snapshot) {
      throw new Error(`No snapshot for project ${projectId} — call load() first`);
    }
    return saveFindings(snapshot.originalDoc, project.doc, opts);
  }

  /** What a receipt names of the project that was loaded, and the document the command was given. */
  loaded(projectId: string): { doc: DescriptDocument; name: string; headRef: string } {
    const snapshot = this.snapshots.get(projectId);
    if (!snapshot) throw new Error(`No snapshot for project ${projectId} — call load() first`);
    return { doc: snapshot.given, name: snapshot.projectInfo.name, headRef: snapshot.headRef };
  }

  /** Structural errors the loaded document already had — reported, never a save blocker. */
  preexisting(projectId: string): string[] {
    const snapshot = this.snapshots.get(projectId);
    if (!snapshot) throw new Error(`No snapshot for project ${projectId} — call load() first`);
    return validateDocumentDeep(snapshot.originalDoc).errors;
  }

  /** Save a modified project. Diffs against snapshot, validates, commits.
   *  Pass `force: true` to downgrade validation errors to warnings. */
  async save(projectId: string, project: ResolvedProject, opts?: SaveLintOptions & { force?: boolean; backup?: boolean; note?: CommitNote }): Promise<{ headRef: string; serverIndex: number }> {
    const snapshot = this.snapshots.get(projectId);
    if (!snapshot) {
      throw new Error(`No snapshot for project ${projectId} — call load() first`);
    }

    // What refuses the save is the gate (`saveFindings`). lib/validate-drift.ts only prints a
    // note: it checks "does our applyEdits-derived text match what we'd re-render from
    // formattedWords", which catches cascade bugs, but it over-reports on text Descript set,
    // because our cross-talk dedup drops short backchannel words that Descript keeps
    // (validity-and-drift.md, "How to detect drift").
    const errors = this.gate(projectId, project, opts);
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
        throw new Refused(`Validation failed: ${errors.join("; ")}`);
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

/**
 * The save gate: why `edited` must not be written over `original`, one line each; empty when it may.
 *
 *   validateDocumentDeep   structure: missing media, broken tracks, a track clip's text. No-new:
 *                          an error the original has too is the project's, not this edit's.
 *   lintForSave            the rules for doubled ids, component order and picture-less cards
 *                          (refused even when old, unless `oldFindingsOk`), composition text drift
 *                          (no-new), and the app's own validator, ported (lib/app-validate.ts,
 *                          no-new), for what those miss: struck clips, pinned layers, dangling
 *                          references.
 */
export function saveFindings(original: DescriptDocument, edited: DescriptDocument, opts?: SaveLintOptions): string[] {
  const fresh = notBefore(validateDocumentDeep(edited).problems, validateDocumentDeep(original).problems, (p) => p);
  return [...fresh.map((p) => p.message), ...lintForSave(edited, original, opts)];
}

/** backups/<ts>_<name>_pre-save.debackup — the loaded (pre-edit) document as a restorable backup. */
export async function writePreSaveBackup(doc: DescriptDocument, projectInfo: ProjectInfo): Promise<string> {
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
