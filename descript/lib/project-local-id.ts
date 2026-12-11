/**
 * project-local-id.ts — the id a project's LOCAL state is filed under.
 *
 * Labels, the draft/transcript pairings, source manifests and FST ignores live in folders named
 * by project id — the id the project is opened by. A document also carries a `projectId` field,
 * and it is not always that id: a clone's document keeps its SOURCE project's id, and so did
 * every project made by `descript create` before 2026-12-05. Reading local state by the
 * document's field then looks in another project's folder: a clone silently reads its source's
 * labels (stale after a media swap and relabel), and a created project finds none at all, so
 * spread and build fall back to raw transcription timings without saying so.
 *
 * So the loader records which id each document was opened by, and `applyEdits` carries that to
 * the documents it produces. `localProjectId(doc)` is what to file local state under; with
 * nothing recorded (a document read from a file) it is the document's own field, as before.
 */
import type { DescriptDocument } from "./types.js";

const openedAs = new WeakMap<object, string>();

/** Record the project id this document was opened by. */
export function noteOpenedAs(doc: DescriptDocument, projectId: string): void {
  if (projectId) openedAs.set(doc, projectId);
}

/** Carry the opened-by id from one document to a document derived from it. */
export function inheritOpenedAs(from: DescriptDocument, to: DescriptDocument): void {
  const id = openedAs.get(from);
  if (id && from !== to) openedAs.set(to, id);
}

/** The id this document's local state is filed under. */
export function localProjectId(doc: DescriptDocument): string {
  return openedAs.get(doc) ?? doc.projectId;
}
