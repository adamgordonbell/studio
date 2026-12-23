/**
 * duplicate-ids.ts — ids that two objects of one kind share, anywhere in a document.
 *
 *   in      a document, and the walk that finds the kind (lib/effects.ts, lib/card-layers.ts)
 *   out     each id found more than once, with every path that has it, in document order
 *   owns    putting the parts of a document back in order, so a caller that keeps what it found in
 *           the parts an edit left alone gets what a whole walk gives
 *   not     which kinds may share an id (lib/app-validate.ts)
 */
export type EachWithId = (node: unknown, path: string, visit: (found: { id?: string }, path: string) => void) => void;
/** An id and where it is. */
type Place = readonly [id: string, path: string];
/** What a walk found under each of a document's own keys. */
export type PlacesByKey = ReadonlyMap<string, readonly Place[]>;

/** Every id `each` finds under the keys of `doc` that `wanted` takes. */
export function idPlaces(doc: object, each: EachWithId, wanted: (key: string) => boolean = () => true): PlacesByKey {
  const out = new Map<string, Place[]>();
  for (const key of Object.keys(doc).filter(wanted)) {
    const places: Place[] = [];
    // the key goes in with its value: a walk looks at the names it passes
    each({ [key]: (doc as Record<string, unknown>)[key] }, "doc", ({ id }, path) => {
      if (id) places.push([id, path]);
    });
    out.set(key, places);
  }
  return out;
}

/** The ids found more than once in `parts` together, read in the order of `doc`'s keys. */
export function duplicatesIn(doc: object, ...parts: PlacesByKey[]): { id: string; paths: string[] }[] {
  const seen = new Map<string, string[]>();
  for (const key of Object.keys(doc)) {
    for (const [id, path] of parts.flatMap((p) => p.get(key) ?? [])) {
      const at = seen.get(id);
      if (at) at.push(path);
      else seen.set(id, [path]);
    }
  }
  return [...seen].filter(([, paths]) => paths.length > 1).map(([id, paths]) => ({ id, paths }));
}
