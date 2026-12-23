/**
 * lint-reply.ts — what the panel does with an answer, or no answer, to a request for its rows.
 *
 * In: what was asked for and when, and what is open now. Out: whether to show it. Whether the rows know
 * of the edits made here is lib/fst/page-sync.ts `lintIsCurrent`. It must not know the DOM or the network.
 */
export interface Asked {
  /** project and composition */
  view: string;
  /** requests are numbered: a slow answer must not replace a newer one */
  n: number;
}
export interface Shown { view: string; n: number }

/** Are these the rows to show now? Not another composition's, nor older than those shown. */
export const lintReplies = (asked: Asked, open: string, shown: Shown): boolean => asked.view === open && asked.n >= shown.n;

/** Where the panel stands once a row was changed here (ignored, answered) and the server has it. Answers
 *  still on their way may be older than that, and would bring the row back as it was: they count as left
 *  behind, and the rows have to be asked for again. Null: none is on its way. `asks`: the last one's number. */
export const afterRowChange = (asks: number, shown: Shown): Shown | null => (asks > shown.n ? { ...shown, n: asks + 1 } : null);

/** A load that failed: `stale` keeps the rows, marked; `clear` = they are another composition's. */
export function lintFailed(asked: Asked, open: string, shown: Shown): "drop" | "stale" | "clear" {
  if (asked.view !== open || asked.n < shown.n) return "drop";
  return shown.view === open ? "stale" : "clear";
}

/** What History says when it could not be loaded. A 404 is a server started before the view existed. */
export const historyFailed = (status: number | null, why: string): string =>
  status === 404 ? "history unavailable — the server predates this view (restart fst-serve)" : `history could not be loaded: ${why}`;
