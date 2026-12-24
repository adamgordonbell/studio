/**
 * duplicate-ids.ts — ids that more than one object of a document has.
 *
 *   in      a document, or parts of one
 *   out     each id more than one object declares, with the type and the place of each
 *   owns    which of the shared ids count (an effect's does, though the app accepts it)
 *   not     where a document holds ids (lib/doc-references.ts), what the app refuses
 *           (lib/app-validate.ts), who gets a new one (store/handlers/repair.ts)
 */
import { APP_IDS, walkIds } from "./doc-references.js";
import { getOrMake } from "./maps.js";

/** An object that has the id: its type in the app's table, and the way to it from the document. */
export interface IdPlace {
  type: string;
  sharedOk: boolean;
  path: readonly (string | number)[];
}
/** Every id declared in a document or a part of one, and where. */
export type IdPlaces = ReadonlyMap<string, readonly IdPlace[]>;

export function idPlaces(doc: object): IdPlaces {
  const out = new Map<string, IdPlace[]>();
  walkIds(APP_IDS, doc, (decl, id, _holder, _key, path) => {
    if (decl.kind === "entity" && id) getOrMake(out, id, () => []).push({ type: decl.type, sharedOk: decl.sharedOk, path: path.slice(0, -1) });
  });
  return out;
}

/** The ids that `parts` together give to more than one object. Where every object may share its id with
 *  another, only effects count: a timeline or a track of components with a neighbour's id is ordinary. */
export function duplicatesIn(...parts: IdPlaces[]): { id: string; places: IdPlace[] }[] {
  const ids = new Set(parts.flatMap((p) => [...p.keys()]));
  return [...ids].flatMap((id) => {
    const all = parts.flatMap((p) => p.get(id) ?? []);
    const places = all.every((p) => p.sharedOk) ? all.filter((p) => p.type === "effect") : all;
    return places.length > 1 ? [{ id, places }] : [];
  });
}

export const duplicateIds = (doc: object): { id: string; places: IdPlace[] }[] => duplicatesIn(idPlaces(doc));
