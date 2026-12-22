/**
 * fst/head-poll.ts — deciding whether the project moved under us.
 *
 * FST holds a whole document in memory and renders every view from it. If the Descript app
 * (or a `descript edit` run) commits to the same project, FST keeps showing — and keeps
 * editing — a document that no longer matches the server. Every subsequent persist is then
 * computed against a base that isn't the head; the pre-flight in `editProjectInPlace`
 * refuses it, so the edits are lost rather than corrupting anything, but the user has by
 * then done a session's work on a stale document. That is criterion 4 of
 * FST must not silently show a document that differs from Descript.
 *
 * The `head-moved` event already exists; until now it only fired REACTIVELY, when a
 * `/load` or `/reload` happened to notice merge warnings. This is the proactive half: poll
 * the live head on a timer and compare.
 *
 * THE FAILURE THAT WOULD KILL THE FEATURE is firing on our OWN commits. Every edit moves
 * the head, so a naive `live !== known` fires constantly and trains the user to dismiss the
 * one alarm that matters. The decision is therefore isolated here, as a pure function over
 * the state that distinguishes the two — and tested directly, because it cannot be
 * exercised by the timer without a live project.
 */

import { mainLine, type LogView } from "../commit-log.js";
import type { LogCommit } from "../transport/history.js";
import { touchedSections, TRACK_OR_SEQUENCE } from "../episode/rollup-version.js";

export interface HeadPollState {
  /** The head just read from `sparse_graph`. `undefined` = the read failed. */
  liveHeadRef: string | undefined;
  /** The head FST believes the project is on (advanced by each landed persist). */
  knownHeadRef: string;
  /** Writes accepted but not yet answered. */
  inflightWrites: number;
  /** Applied revisions not yet durable in Descript — each will move the head to a ref
   *  `knownHeadRef` does not have yet. */
  pendingPersists: number;
  /** Divergence already announced; re-broadcasting turns a blocking modal into a loop. */
  alreadyReported: boolean;
  /** The head FST believed in when the live read was SENT. The read is async: a persist
   *  can land and advance `knownHeadRef` while it is in the air, so the answer describes
   *  the head as of the send, and must be compared against that too. Observed 2026-10-23
   *  on a real episode: two "project changed in Descript" modals with no other committer — both
   *  during 10–30s spread persists. Omitted = same as knownHeadRef. */
  knownHeadRefAtSend?: string;
  /** Persists pending when the read was sent — the same race, one layer down. Omitted = 0. */
  pendingPersistsAtSend?: number;
}

/**
 * Does this poll show a FOREIGN commit — one FST did not make?
 *
 * Anything in flight makes the question unanswerable rather than false: a persist that has
 * POSTed but not yet returned has already moved the server's head to a ref we have not
 * recorded, and is indistinguishable at this vantage point from someone else's commit.
 * Waiting for quiet costs one poll interval and removes the entire false-positive class.
 */
export function shouldReportForeignHead(s: HeadPollState): boolean {
  if (!s.liveHeadRef) return false; // read failed — don't guess
  if (s.alreadyReported) return false;
  if (s.inflightWrites > 0 || s.pendingPersists > 0) return false; // could be ours, in flight
  if ((s.pendingPersistsAtSend ?? 0) > 0) return false; // a persist was landing while we read
  if (s.liveHeadRef === s.knownHeadRef) return false;
  // The read answered for the head as of its send; if it matches THAT, our own persist
  // simply landed while the read was in flight — not a foreign commit.
  if (s.liveHeadRef === (s.knownHeadRefAtSend ?? s.knownHeadRef)) return false;
  return true;
}

/** What the commits after ours changed: the tracks or the sequence (the app re-rolls the
 *  sequence text from the tracks, and the return gate will have something to say on reload),
 *  only compositions, or cannot tell. */
export type ForeignChange = "tracks-or-sequence" | "compositions-only" | "unknown";

/** The main-line commits after `sinceIndex` (the server index of our own head), by section. A
 *  partial log may be missing the commit on the tracks: it never says "compositions-only".
 *  (The bare array is what cli/fst-serve.ts still passes, dropping the flag; pass the log.) */
export function foreignChange(given: LogView<LogCommit> | LogCommit[], sinceIndex: number): ForeignChange {
  const log = Array.isArray(given) ? { commits: given, partial: false } : given;
  const after = mainLine(log.commits).filter((c) => (c.server?.index ?? -1) > sinceIndex);
  if (after.length === 0) return "unknown";
  const secs = after.map(touchedSections);
  if (secs.some((s) => s?.some((x) => TRACK_OR_SEQUENCE.includes(x)))) return "tracks-or-sequence";
  if (log.partial || secs.some((s) => s === undefined)) return "unknown";
  return "compositions-only";
}
