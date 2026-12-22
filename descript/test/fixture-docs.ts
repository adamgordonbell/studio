/**
 * fixture-docs.ts — the project backups under test/fixtures, read one way.
 *
 * A `.debackup` is a zip holding `document.json`. The ui-edit fixture is a gzipped document of
 * its own: `loadDoc` / `freshProject` in fst-commit-fuzz-util.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import JSZip from "jszip";
import { computeCreateCompositionEdits } from "../lib/create-composition-edits.js";
import { resolveProject } from "../lib/doc-helpers.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { DescriptDocument, ResolvedProject } from "../lib/types.js";

export const FIXTURES = join(__dirname, "fixtures");

/** A backup's document; `rel` is relative to test/fixtures (`"116/116.debackup"`). */
export async function backupDoc(rel: string): Promise<DescriptDocument> {
  const zip = await JSZip.loadAsync(readFileSync(join(FIXTURES, rel)));
  return JSON.parse(await zip.file("document.json")!.async("string")) as DescriptDocument;
}

/** A backup, resolved. */
export const backupProject = async (rel: string): Promise<ResolvedProject> => resolveProject(await backupDoc(rel));

/** A backup, resolved, with a new composition of its whole sequence added under `compositionName`. */
export async function backupWithComp(rel: string, compositionName: string): Promise<ResolvedProject> {
  const project = await backupProject(rel);
  return applyEdits(project, computeCreateCompositionEdits(project, { compositionName }).edits);
}
