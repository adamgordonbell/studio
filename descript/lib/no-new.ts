/**
 * no-new.ts — which problems a document has that it did not have before.
 *
 * A save is held to its own problems, not to the project's. So a problem needs an identity that
 * outlives an edit: what it is about, by id. Its sentence will not do: it quotes words, names,
 * positions and counts, and an edit that touches one of those would be blamed for a problem as old as
 * the project. Ids can repeat, so problems are counted: a third copy of an id used twice is new.
 */
export interface ProblemId {
  /** The kind of problem and the id of what it is about. */
  key: string;
  /** How many times it is so, when one problem says it of several. */
  count?: number;
}

/** Those of `now` that go beyond what `before` had. */
export function notBefore<T>(now: readonly T[], before: readonly T[], idOf: (problem: T) => ProblemId): T[] {
  const had = new Map<string, number>(), seen = new Map<string, number>();
  const tally = (into: Map<string, number>, p: T): [string, number] => {
    const { key, count = 1 } = idOf(p), n = (into.get(key) ?? 0) + count;
    into.set(key, n);
    return [key, n];
  };
  for (const p of before) tally(had, p);
  return now.filter((p) => {
    const [key, n] = tally(seen, p);
    return n > (had.get(key) ?? 0);
  });
}
