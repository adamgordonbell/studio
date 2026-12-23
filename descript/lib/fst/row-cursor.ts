/**
 * row-cursor.ts — which row the cursor, the armed band and the greyed-out row belong to, once the list
 * has been rebuilt under them.
 *
 * The cursor is a FINDING, not a position: every edit relints and every chip refilters, and a position
 * would come to mean another finding. In: that finding, and the rows as they are now. Out: an index or
 * a row. It must not know the DOM, the keys, or the store.
 */
import { probeOfRow, sameFinding, type FindingProbe } from "./finding-id.js";
import type { LintRow } from "./routes.js";
import { placeOf, probKey, type ListFilter } from "./row-list.js";

const probe = (i: LintRow): FindingProbe | null => (i.mark ? null : probeOfRow({ ...i, raw: i.raw }));

/** The row that is this finding now, matched as a dismissal is (`sameFinding`), so an edit upstream does
 *  not lose it. A stretch that plays twice is two rows, so among those the one nearest where it was. */
export function rowNow(rows: readonly LintRow[], was: LintRow): LintRow | null {
  if (rows.includes(was)) return was;
  const me = probe(was), key = probKey(was), far = (i: LintRow): number => Math.abs((i.compTime ?? Infinity) - (was.compTime ?? 0));
  const isIt = (i: LintRow): boolean => {
    const p = me && probe(i);
    return p ? sameFinding(p, me) : probKey(i) === key;
  };
  let best: LintRow | null = null;
  for (const i of rows) if (isIt(i) && (!best || far(i) < far(best))) best = i;
  return best;
}

/** What the cursor is on after a rebuild. `listed` = the rows it can walk, `rows` = every row. `gone` =
 *  just handled: hold its place. `off` = only filtered out: it comes back with the filter. */
export function reanchor(cur: LintRow, listed: readonly LintRow[], rows: readonly LintRow[], hidden: ReadonlySet<string>): { at: number } | { gone: "ignored" | "resolved" } | { off: true } {
  const here = rowNow(listed, cur);
  if (here) return { at: listed.indexOf(here) };
  const now = rowNow(rows, cur);
  if (now?.ignored) return { gone: "ignored" };
  return !now || hidden.has(probKey(cur)) ? { gone: "resolved" } : { off: true };
}

/** Next (`dir` 1) or previous (-1) of `listed`, round the ends. `at` is the cursor; when its row has
 *  left the list (-1), the walk goes on from where that row was in the list's own order. */
export function stepTarget(listed: readonly LintRow[], at: number, cur: LintRow | null, dir: 1 | -1, sort: ListFilter["sort"], words: ReadonlySet<string>): number {
  const n = listed.length;
  const from = at >= 0 ? at + dir : cur ? placeOf(cur, listed, sort, words) + (dir > 0 ? 0 : -1) : dir > 0 ? 0 : -1;
  return ((from % n) + n) % n;
}
