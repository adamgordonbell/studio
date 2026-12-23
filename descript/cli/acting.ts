/**
 * acting.ts — one edit of the project open in the editor, from the look before it to its receipt.
 *
 *   in      the composition worked in, and the edit
 *   out     the receipt (lib/receipt.ts), printed as lines, or with --json as one value on stdout with
 *           everything else on stderr; and the exit code
 *   owns    what is looked at before and after: the head and the Problems rows. What the edit did is the
 *           server's record of its writes, whatever others wrote in between
 *   not     the edit itself (cli/fst-ops.ts, cli/problems.ts, cli/revert.ts)
 *
 * The reads after a write that a caller would make next (is the row fixed, did it make another, what is
 * to be carried into the episode, how is it undone) are made here, once.
 */
import type { StatusResponse } from "../lib/fst/routes.js";
import { clipName } from "../lib/clip-name.js";
import { probKey } from "../lib/fst/row-list.js";
import { isKnown, knownOf, saidOf, seenOf, stateOf, type IdRow } from "../lib/problem-loop.js";
import { together, type Did as Heard, type PlaceChange } from "../lib/fst/did.js";
import { carrySteps, receiptOf, type RowSaid, type RowsAfter, type Step } from "../lib/receipt.js";
import { EXIT, exitFor } from "./exit.js";
import { asJson } from "./flags.js";
import { anyHead, editState, forgetClips, get, onlyIfHead, outcome, projectRead, takeTickets, UNKNOWN } from "./fst-client.js";
import { episodeOf } from "./open-episode.js";
import { keepingStdout, sayReceipt } from "./say-receipt.js";
import { listRows, rowAt, spotNow } from "./problem-rows.js";

/** What the edit came to, where it was several: parts done, those not with the reason, and the rows it was
 *  asked for. */
export interface Did {
  rows?: readonly IdRow[];
  done?: number;
  notDone?: string[];
  /** the command that takes back what is no edit */
  undo?: string;
}

/** The flags every command here takes. */
export const RECEIPT_FLAGS = { values: ["if-head"], booleans: ["json"] } as const;
export interface ReceiptFlags { "if-head"?: string; json?: string }

const saidRow = (r: IdRow): RowSaid => ({ id: r.id, at: rowAt(r), tier: r.tier ?? "check", rule: r.rule, said: saidOf(r), about: probKey(r), ...(r.tauId ? { clip: clipName(r.tauId) } : {}), ...(r.cutEdge ? { edge: r.cutEdge } : {}) });
const isOpen = (r: IdRow): boolean => !r.resolved && !r.ignored;

async function rowsAfter(comp: string, before: readonly IdRow[], after: readonly IdRow[], asked: readonly IdRow[]): Promise<RowsAfter> {
  const known = knownOf(before.map((r) => [r.id, seenOf(r, undefined, 0)]));
  const open = after.filter(isOpen);
  const states: RowsAfter["asked"] = [];
  const still = new Set(open.map((r) => r.id));
  const meant = new Set(asked.map((r) => r.id));
  // a row nobody named that is gone by its id may be the same problem at a moved edge: that is not cleared
  const gone = before.filter((r) => isOpen(r) && r.tier !== "info" && !meant.has(r.id) && !still.has(r.id));
  for (const r of [...asked, ...gone]) {
    const { state, now } = stateOf(r.id, await spotNow(comp, seenOf(r, undefined, 0)), after, r.rule, probKey(r));
    if (meant.has(r.id) || state === "not fixed") states.push({ id: r.id, state: r.ignored && now?.id === r.id ? "open again" : state, ...(now ? { now: saidRow(now) } : {}) });
  }
  const told = new Set([...states.map((s) => s.id), ...states.flatMap((s) => (s.now ? [s.now.id] : []))]);
  return {
    asked: states,
    new: open.filter((r) => !told.has(r.id) && !isKnown(known, r)).map(saidRow),
    cleared: before.filter((r) => isOpen(r) && !told.has(r.id) && !still.has(r.id)).map((r) => ({ id: r.id, tier: r.tier ?? "check" })),
    open: open.length,
  };
}

const rowsOf = async (comp: string): Promise<IdRow[] | Error> => {
  try {
    return (await listRows(comp)).every;
  } catch (e) {
    return e as Error;
  }
};

/** The other compositions that play what was changed: their rows were not looked at. */
const unchecked = (heard: readonly PlaceChange[], comp: string): Step[] =>
  heard.flatMap((h) => (h.composition !== undefined && h.composition !== comp && h.clips?.length ? [{ run: `descript problems list --tier fix --comp "${h.composition}"`, why: "it plays what changed too, and its rows were not rechecked" }] : []));

/** Make an edit in `comp` and say what it did. What `edit` throws after it has written something is said
 *  with the receipt of what it wrote. */
export const acting = (comp: string, flags: ReceiptFlags, edit: () => Promise<Did | void>): Promise<void> => keepingStdout(async () => {
  const { project: name } = await get<Partial<StatusResponse>>("/status");
  const { head, saved: before } = await editState();
  if (flags["if-head"]) onlyIfHead(flags["if-head"], { seq: head.seq, saved: before });
  const rowsBefore = await rowsOf(comp);
  takeTickets();

  let did: Did = {}, failed: Error | undefined;
  try {
    did = (await edit()) ?? {};
  } catch (e) {
    failed = e as Error;
  } finally {
    anyHead();
  }

  const { saved: after } = await editState(); // and all of it is saved, or undone
  const runs: string[] = [], wrote: Heard[] = [], left: string[] = [];
  let known = true, lost: string | undefined, noUndo: string | undefined, kept = 0;
  for (const t of takeTickets()) {
    const last = await outcome(t, true);
    if (last === null) known = false;
    else if (!last.ok) lost ??= last.error ?? "no reason given";
    else {
      kept++;
      if (last.run) runs.push(last.run);
      if (last.receipt) wrote.push(last.receipt.did);
      left.push(...(last.receipt?.left ?? []));
      noUndo ??= last.receipt ? last.receipt.noUndo : "its History row could not be written";
    }
  }
  if (failed && kept === 0 && known) throw failed;

  forgetClips();
  const all = together(wrote);
  const rowsNow = await rowsOf(comp);
  const id = projectRead() ?? "";
  // the write is made by now: a recheck that fails is said, and the receipt still comes
  const unread = rowsBefore instanceof Error ? rowsBefore : rowsNow instanceof Error ? rowsNow : undefined;
  const rows = rowsBefore instanceof Error || rowsNow instanceof Error ? undefined : await rowsAfter(comp, rowsBefore, rowsNow, did.rows ?? []);
  sayReceipt(receiptOf({
    project: { id, ...(name ? { name } : {}) },
    head: { before, after }, saved: known, runs, did: all, open: true, left: [...new Set(left)], undo: did.undo, notDone: did.notDone,
    noUndo: known ? noUndo : `${UNKNOWN}; \`descript revert ${id}\` lists what was recorded`,
    ...(rows ? { rows } : {}),
    ...(unread ? { rowsUnread: unread.message.split("\n")[0] } : {}),
    then: [...unchecked(all.heard, comp), ...carrySteps(all.heard, episodeOf(id))],
  }));
  if (lost !== undefined) console.error(`NOT saved: ${lost}`);
  if (failed) console.error(`the rest was NOT done: ${failed.message}`);
  // `failed` here is after something was written, or may have been
  process.exitCode = failed || !known || (lost !== undefined && kept > 0) ? EXIT.partial : lost !== undefined ? EXIT.refused : exitFor({ done: did.done ?? 1, not: did.notDone?.length ?? 0 });
});

/** What a command would do, each step as the command that does it, for a caller that reads JSON. */
export async function planned(then: Step[]): Promise<void> {
  if (!asJson()) return;
  const { project: name } = await get<Partial<StatusResponse>>("/status");
  const { head, saved } = await editState();
  sayReceipt({ applied: false, project: { id: head.projectId, ...(name ? { name } : {}) }, head: { before: saved, after: saved }, saved: false, runs: [], heard: [], also: [], then });
}
