/** maps.ts — what a Map is asked for besides get and set, each as one call that gives back a value; and
 *  `must`, the same promise for a value that is in no map. */

/** The value at `key`, made and kept when there is none yet. */
export function getOrMake<K, V>(map: { get(key: K): V | undefined; set(key: K, value: V): unknown }, key: K, make: () => V): V {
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

/** The values in lists, one for each key, in the order each key is first seen. */
export function groupBy<K, V>(values: Iterable<V>, key: (v: V) => K): Map<K, V[]> {
  const out = new Map<K, V[]>();
  for (const v of values) pushTo(out, key(v), v);
  return out;
}

/** The value at `key`, which the caller knows is there; `what` names it in the error when it is not. */
export function mustGet<K, V>(map: ReadonlyMap<K, V>, key: K, what: string): V {
  const v = map.get(key);
  if (v === undefined) throw new Error(`no ${what} for ${String(key)}`);
  return v;
}

/** `v`, which the caller knows is there though its type cannot say so; `what` names it when it is not. */
export function must<T>(v: T, what: string): NonNullable<T> {
  if (v === undefined || v === null) throw new Error(`no ${what}`);
  return v;
}

/** Drop the entries set first until `keep` are left. */
export function dropOldest<K>(map: Map<K, unknown>, keep: number): void {
  for (const key of map.keys()) {
    if (map.size <= keep) return;
    map.delete(key);
  }
}
