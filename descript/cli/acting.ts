/**
 * acting.ts — one edit of the project open in the editor, from the look before it to its receipt.
 *
 *   in      the composition worked in, and the edit
 *   out     the receipt (lib/receipt.ts), printed as lines, or with --json as one value on stdout with
 *           everything else on stderr; and the exit code
 *   owns    what is looked at before and after: the head, what plays, the Problems rows
 *   not     the edit itself (cli/fst-ops.ts, cli/problems.ts, cli/revert.ts)
 *
 * The reads after a write that a caller would make next (is the row fixed, did it make another, what is
 * to be carried into the episode, how is it undone) are made here, once.
 */
import { dataTomlForProject, loadEpisodePointers } from "../lib/episode/pointers.js";
import type { StatusResponse } from "../lib/fst/routes.js";
import { rowKey } from "../lib/lint/finding-time.js";
import { knownOf, saidOf, seenOf, stateOf, type IdRow } from "../lib/problem-loop.js";
import { carrySteps, heardChanges, receiptLines, type PlaceChange, type Receipt, type RowSaid, type RowsAfter, type Step } from "../lib/receipt.js";
import { EXIT, exitFor } from "./exit.js";
import { compClips, editState, forgetClips, get, headName, onlyIfHead, outcome, projectRead, takeTickets, UNKNOWN } from "./fst-client.js";
import { listRows, rowAt, spotNow } from "./problem-rows.js";

/** What the edit came to, where it was several: parts done and not, and the rows it was asked for. */
export interface Did {
  rows?: readonly IdRow[];
  done?: number;
  not?: number;
  /** why no command takes it back, where that is so though it was saved */
  noUndo?: string;
}

/** The flags every command here takes. */
export const RECEIPT_FLAGS = { values: ["if-head"], booleans: ["json"] } as const;
export interface ReceiptFlags { "if-head"?: string; json?: string }

const saidRow = (r: IdRow): RowSaid => ({ id: r.id, at: rowAt(r), tier: r.tier ?? "check", rule: r.rule, said: saidOf(r) });
const isOpen = (r: IdRow): boolean => !r.resolved && !r.ignored;

async function rowsAfter(comp: string, before: readonly IdRow[], after: readonly IdRow[], asked: readonly IdRow[]): Promise<RowsAfter> {
  const known = knownOf(before.map((r) => [r.id, seenOf(r, undefined, 0)]));
  const open = after.filter(isOpen);
  const states: RowsAfter["asked"] = [];
  for (const r of asked) {
    const { state, now } = stateOf(r.id, await spotNow(comp, seenOf(r, undefined, 0)), after, r.rule);
    states.push({ id: r.id, state, ...(now ? { now: saidRow(now) } : {}) });
  }
  const told = new Set([...asked.map((r) => r.id), ...states.flatMap((s) => (s.now ? [s.now.id] : []))]);
  const still = new Set(open.map((r) => r.id));
  return {
    asked: states,
    new: open.filter((r) => !told.has(r.id) && !known.has(r.id) && !known.has(rowKey(r))).map(saidRow),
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

/** The episode the project is cut in: its data.toml, and the compositions with a draft. */
export function episodeOf(projectId: string): { dataToml: string; compositions: string[] } | undefined {
  try {
    const dataToml = dataTomlForProject(projectId);
    return dataToml ? { dataToml, compositions: loadEpisodePointers(dataToml).compositions.map((c) => c.name) } : undefined;
  } catch (e) {
    console.warn(`  (${(e as Error).message})`);
    return undefined;
  }
}

/** The other compositions that play what was changed: their rows were not looked at. */
const unchecked = (heard: readonly PlaceChange[], comp: string): Step[] =>
  heard.flatMap((h) => (h.composition !== undefined && h.composition !== comp && h.clips?.length ? [{ run: `descript problems list --tier fix --comp "${h.composition}"`, why: "it plays what changed too, and its rows were not rechecked" }] : []));

/** Make an edit in `comp` and say what it did. What `edit` throws after it has written something is said
 *  with the receipt of what it wrote. */
export async function acting(comp: string, flags: ReceiptFlags, edit: () => Promise<Did | void>): Promise<void> {
  const { log } = console;
  if ("json" in flags) console.log = console.error;
  try {
    const status = await get<Partial<StatusResponse>>("/status");
    const { head } = await editState();
    if (flags["if-head"]) onlyIfHead(flags["if-head"], head);
    const pre = (await compClips(comp)).project;
    const before = await rowsOf(comp);
    takeTickets();

    let did: Did = {}, failed: Error | undefined;
    try {
      did = (await edit()) ?? {};
    } catch (e) {
      failed = e as Error;
    }

    const { head: now } = await editState(); // and all of it is saved, or undone
    const runs: string[] = [];
    let known = true, lost: string | undefined, kept = 0;
    for (const t of takeTickets()) {
      const last = await outcome(t, true);
      if (last?.ok) kept++;
      if (last?.run) runs.push(last.run);
      if (last === null) known = false;
      else if (!last.ok) lost ??= last.error ?? "no reason given";
    }
    if (failed && kept === 0 && known) throw failed;

    forgetClips();
    const after = (await compClips(comp)).project;
    const heard = head.hash === now.hash ? [] : heardChanges(pre, after);
    const every = await rowsOf(comp);
    const id = projectRead() ?? "";
    // the write is made by now: a recheck that fails is said, and the receipt still comes
    const unread = before instanceof Error ? before : every instanceof Error ? every : undefined;
    const rows = before instanceof Error || every instanceof Error ? undefined : await rowsAfter(comp, before, every, did.rows ?? []);
    const receipt: Receipt = {
      project: { id, ...(status.project ? { name: status.project } : {}) },
      head: { before: headName(head), after: headName(now) },
      saved: known,
      runs,
      heard,
      ...(rows ? { rows } : {}),
      ...(unread ? { rowsUnread: unread.message.split("\n")[0] } : {}),
      then: heard.length ? [...unchecked(heard, comp), ...carrySteps(heard, episodeOf(id))] : [],
      ...(runs.length ? { undo: `descript revert ${id} --open --run ${runs.map((r) => r.slice(0, 8)).join(",")} --apply` }
        : !known ? { noUndo: `${UNKNOWN}; \`descript revert ${id}\` lists what was recorded` }
        : did.noUndo ? { noUndo: did.noUndo }
        : rows?.asked.some((a) => a.state === "ignored") ? { noUndo: "an ignore is no edit: take it back in the Problems panel" }
        : {}),
    };
    if ("json" in flags) log(JSON.stringify(receipt));
    else for (const l of receiptLines(receipt)) log(l);
    if (lost !== undefined) console.error(`NOT saved: ${lost}`);
    if (failed) console.error(`the rest was NOT done: ${failed.message}`);
    // `failed` here is after something was written, or may have been
    process.exitCode = failed || !known || (lost !== undefined && kept > 0) ? EXIT.partial : lost !== undefined ? EXIT.refused : exitFor({ done: did.done ?? 1, not: did.not ?? 0 });
  } finally {
    console.log = log;
  }
}
