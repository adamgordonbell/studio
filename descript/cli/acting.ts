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
import { advice, commandLine } from "../lib/command-line.js";
import { sayProject } from "../lib/editor-project.js";
import { clipName } from "../lib/clip-name.js";
import { probKey } from "../lib/fst/row-list.js";
import { rowsAfter, saidOf, seenOf, type IdRow } from "../lib/problem-loop.js";
import { together, type Did as Heard, type PlaceChange } from "../lib/fst/did.js";
import { carrySteps, receiptOf, type RowSaid, type Step } from "../lib/receipt.js";
import { EXIT, exitFor } from "./exit.js";
import { asJson } from "./flags.js";
import { anyHead, editorLine, editState, forgetClips, onlyIfHead, OtherProject, outcome, takeTickets, theProject, UNKNOWN, whyLost } from "./fst-client.js";
import { Refused } from "../lib/refused.js";
import { episodeOf } from "./open-episode.js";
import { keepingStdout, sayReceipt } from "./say-receipt.js";
import { listRows, rowAt, spotNow } from "./problem-rows.js";

/** What the edit came to, where it was several: parts done, those not with the reason, and the rows it was
 *  asked for. */
export interface Did {
  rows?: readonly IdRow[];
  done?: number;
  notDone?: string[];
  /** the History row of each, by its id, where one write did several */
  rowOf?: ReadonlyMap<string, string>;
  /** the command that takes back what is no edit */
  undo?: string;
  /** said by a command that could have saved it itself */
  way?: "editor";
}

/** The flags every command here takes. */
export const RECEIPT_FLAGS = { values: ["if-head"], booleans: ["json"] } as const;
export interface ReceiptFlags { "if-head"?: string; json?: string }

const saidRow = (r: IdRow): RowSaid => ({ id: r.id, at: rowAt(r), tier: r.tier ?? "check", rule: r.rule, said: saidOf(r), about: probKey(r), ...(r.tauId ? { clip: clipName(r.tauId) } : {}), ...(r.cutEdge ? { edge: r.cutEdge } : {}) });

const rowsOf = async (comp: string): Promise<IdRow[] | Error> => {
  try {
    return (await listRows(comp)).every;
  } catch (e) {
    return e as Error;
  }
};

/** The other compositions that play what was changed: their rows were not looked at. */
const unchecked = (heard: readonly PlaceChange[], comp: string): Step[] =>
  heard.flatMap((h) => (h.composition !== undefined && h.composition !== comp && h.clips?.length ? [{ run: editorLine("problems", { more: ["list"], flags: { tier: "fix", comp: h.composition } }), why: "it plays what changed too, and its rows were not rechecked" }] : []));

/** Make an edit in `comp` and say what it did. What `edit` throws after it has written something is said
 *  with the receipt of what it wrote. */
export const acting = (comp: string, flags: ReceiptFlags, edit: () => Promise<Did | void>): Promise<void> => keepingStdout(async () => {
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

  // and all of it is saved, or undone; null: the editor has loaded another project since
  const now = await editState().catch((e: unknown) => { if (e instanceof OtherProject) return null; throw e; });
  const runs: string[] = [], wrote: Heard[] = [], left: string[] = [];
  let known = true, lost: string | undefined, noUndo: string | undefined, kept = 0;
  for (const t of takeTickets()) {
    const last = await outcome(t, true);
    if (last === null) known = false;
    else if (!last.ok) lost ??= whyLost(last);
    else {
      kept++;
      if (last.run && !runs.includes(last.run)) runs.push(last.run);
      if (last.receipt) wrote.push(last.receipt.did);
      left.push(...(last.receipt?.left ?? []));
      noUndo ??= last.receipt ? last.receipt.noUndo : "its History row could not be written";
    }
  }
  if (kept === 0 && known) {
    if (lost !== undefined) throw new Refused(`${failed?.message ?? lost}\nNothing was done.`);
    if (failed) throw failed;
  }

  forgetClips();
  const project = theProject(), { id } = project;
  if (now === null) {
    // what it wrote is saved (a load waits for that), and what became of the rows cannot be asked any more
    const undo = runs.length ? commandLine("revert", id, { flags: { run: runs.join(",") } }) : undefined;
    console.error(`the edit was made in ${sayProject(project)}, and the editor has loaded another project since, so there is no receipt${undo ? `. To take it back: ${undo}` : ""}`);
    if (failed) console.error(`the rest was NOT done: ${failed.message}`);
    process.exitCode = EXIT.partial;
    return;
  }
  const { saved: after } = now;
  const all = together(wrote);
  const rowsNow = await rowsOf(comp);
  // the write is made by now: a recheck that fails is said, and the receipt still comes
  const unread = rowsBefore instanceof Error ? rowsBefore : rowsNow instanceof Error ? rowsNow : undefined;
  const rows = rowsBefore instanceof Error || rowsNow instanceof Error ? undefined : await rowsAfter(rowsBefore, rowsNow, did.rows ?? [], (r) => spotNow(comp, seenOf(r, undefined, 0)));
  sayReceipt(receiptOf({
    project,
    head: { before, after }, saved: known, runs, did: all, open: true, left: [...new Set(left)], way: did.way, undo: did.undo, notDone: did.notDone,
    noUndo: known ? noUndo : `${UNKNOWN}; ${advice("revert", id, { preview: true })} lists what was recorded`,
    ...(rows ? { rows: {
      asked: rows.asked.map(({ row, state, now }) => ({ id: row.id, state, ...(now ? { now: saidRow(now) } : {}), ...(did.rowOf?.has(row.id) ? { row: did.rowOf.get(row.id)?.slice(0, 8) } : {}) })),
      new: rows.made.map(saidRow),
      cleared: rows.cleared.map((r) => ({ id: r.id, tier: r.tier ?? "check" })),
      open: rows.open,
    } } : {}),
    ...(unread ? { rowsUnread: unread.message.split("\n")[0] } : {}),
    then: [...unchecked(all.heard, comp), ...carrySteps(all.heard, episodeOf(id))],
  }));
  if (lost !== undefined) console.error(`NOT saved: ${lost}`);
  if (failed) console.error(`the rest was NOT done: ${failed.message}`);
  // `failed` here is after something was written, or may have been
  process.exitCode = failed || !known || lost !== undefined ? EXIT.partial : exitFor({ done: did.done ?? 1, not: did.notDone?.length ?? 0 });
});

/** What a command would do, each step as the command that does it, for a caller that reads JSON. */
export async function planned(then: Step[]): Promise<void> {
  if (!asJson()) return;
  const { saved } = await editState();
  sayReceipt({ applied: false, project: theProject(), head: { before: saved, after: saved }, saved: false, runs: [], heard: [], also: [], then });
}
