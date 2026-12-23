/** maps.ts — what a Map is asked for besides get and set, each as one call that gives back a value. */

/** The value at `key`, made and kept when there is none yet. */
export function getOrMake<K, V>(map: Map<K, V>, key: K, make: () => V): V {
  const had = map.get(key);
  if (had !== undefined) return had;
  const made = make();
  map.set(key, made);
  return made;
}

/** Add to the list at `key`. */
export function pushTo<K, V>(map: Map<K, V[]>, key: K, ...values: V[]): void {
  getOrMake(map, key, () => []).push(...values);
}

/** The value at `key`, which the caller knows is there; `what` names it in the error when it is not. */
export function mustGet<K, V>(map: ReadonlyMap<K, V>, key: K, what: string): V {
  const v = map.get(key);
  if (v === undefined) throw new Error(`no ${what} for ${String(key)}`);
  return v;
}

/** Drop the entries set first until `keep` are left. */
export function dropOldest<K>(map: Map<K, unknown>, keep: number): void {
  for (const key of map.keys()) {
    if (map.size <= keep) return;
    map.delete(key);
  }
}
