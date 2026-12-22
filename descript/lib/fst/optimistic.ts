/**
 * optimistic.ts — the verdicts of an edit shown before the server confirms it.
 *
 * In: what the page holds and what the server answered. Out: which way an edit goes, whether its
 * result was the server's, what to do when it was not taken. It must not know the store, the banners
 * or the timers: client/apply.ts keeps the pending edit, client/edits-controller.ts posts and says.
 */

export interface PathState {
  frozen: boolean;
  /** kinds of edit this session still makes locally (a mismatch turns one off) */
  optimistic: Readonly<Record<string, boolean>>;
  pending: boolean;
  /** the page holds the document */
  loaded: boolean;
}
/** `local`: shown at once, confirmed after. `wait`: posted and waited for, and why. */
export function editPath(op: string, s: PathState): { local: true } | { wait: string } {
  if (s.frozen) return { wait: "write-frozen" };
  if (!s.optimistic[op]) return { wait: "op disabled for the session (tripwire latched after a mismatch)" };
  if (s.pending) return { wait: "another optimistic op in flight (single-entry FIFO)" };
  if (!s.loaded) return { wait: "no local doc (raw/resolved not loaded)" };
  return { local: true };
}

/** ⌘Z is planned by the server for one head: `held` is the one this page has. */
export function undoPlanFor<T>(plan: T | null | undefined, planSeq: number, held: number | null): { plan: T } | { wait: string } {
  if (!plan) return { wait: "no plan advertised (refused, too big, or older server)" };
  return planSeq === held ? { plan } : { wait: "plan is for an older head" };
}

export type ConfirmVerdict = "match" | "mismatch" | "stale";
/** The server's hash after the edit against ours. `stale`: the edit was already dropped. One still
 *  hashing never posted, so an answer to it is a mismatch. */
export function confirmVerdict(pending: { stage: "hashing" } | { stage: "posting"; localHash: string } | null, serverHash: string): ConfirmVerdict {
  if (!pending) return "stale";
  return pending.stage === "posting" && pending.localHash === serverHash ? "match" : "mismatch";
}

/** What a write that failed means. `resync`: the project moved under it, so freeze and start again from
 *  the server. `revert`: take the edit back; `diverged` when the server could not make an edit this
 *  page could, which will not get better by trying again. */
export function dropAction(status: number | undefined): { do: "resync" } | { do: "revert"; diverged: boolean } {
  return status === 409 ? { do: "resync" } : { do: "revert", diverged: status === 422 };
}
