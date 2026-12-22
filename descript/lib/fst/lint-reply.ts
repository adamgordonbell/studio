/**
 * lint-reply.ts — what the panel does with an answer, or no answer, to a request for its rows.
 *
 * In: what was asked for and when, and what is open now. Out: which rows to show, and which of the
 * rows hidden by an edit on its way stay hidden. It must not know the DOM or the network.
 */
export interface Asked {
  /** project and composition */
  view: string;
  /** requests are numbered: a slow answer must not replace a newer one */
  n: number;
  /** an edit was made here and not yet confirmed: the answer is about the document before it */
  writing: boolean;
  hidden: ReadonlySet<string>;
}
export interface Shown { view: string; n: number }

/** `apply`: these are the rows now, `keep` still hidden. `drop`: another composition's, or older than
 *  what is shown. */
export function lintReply(asked: Asked, open: string, shown: Shown, hidden: ReadonlySet<string>): { apply: true; keep: string[] } | { apply: false } {
  if (asked.view !== open || asked.n < shown.n) return { apply: false };
  // hidden after the question was asked: the answer cannot know of that edit either
  return { apply: true, keep: [...hidden].filter((k) => asked.writing || !asked.hidden.has(k)) };
}

/** A load that failed: `stale` keeps the rows, marked; `clear` = they are another composition's. */
export function lintFailed(asked: Asked, open: string, shown: Shown): "drop" | "stale" | "clear" {
  if (asked.view !== open || asked.n < shown.n) return "drop";
  return shown.view === open ? "stale" : "clear";
}

/** What History says when it could not be loaded. A 404 is a server started before the view existed. */
export const historyFailed = (status: number | null, why: string): string =>
  status === 404 ? "history unavailable — the server predates this view (restart fst-serve)" : `history could not be loaded: ${why}`;
