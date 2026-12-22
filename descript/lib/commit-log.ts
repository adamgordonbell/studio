/**
 * lib/commit-log.ts — a project's commit log as the functions that judge it take it: the commits
 * together with whether they are all there. Passed as one value, so a caller cannot hand over the
 * commits and leave the flag behind.
 */

/** What lib/transport/history.ts's CommitLog is to a reader of it. */
export interface LogView<C> {
  commits: C[];
  /** the log is not known to hold every commit: what it does not show may still have happened,
   *  so "not in the log" means "cannot tell". A log that is all there but could not be replayed
   *  is not this: its commits have no `touched`, so what each CHANGED cannot be told, but that
   *  each happened, when, and what its message says can. */
  partial: boolean;
}

/** Why a partial log answers nothing, for a report. */
export const PARTIAL_LOG = "the project's commit log came back incomplete";

/** The commits that are part of the document: a commit the server put on an orphaned branch
 *  (`main: false`) is not. One that does not say is taken as on main. */
export function mainLine<C extends { server?: { main?: boolean } }>(commits: C[]): C[] {
  return commits.filter((c) => c.server?.main !== false);
}
