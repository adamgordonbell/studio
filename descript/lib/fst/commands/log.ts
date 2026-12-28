/**
 * commands/log.ts — commands in whatever order they come, made one at a time on one document.
 *
 *   in      a replica (a document and what was made on it) and a command that came
 *   out     the next replica; `standing` says what waits, for what, and which numbers never came
 *   owns    the rules of order: a command that came twice is made once; one whose `needs` have not come waits,
 *           and is made as soon as they have; the others go on without it; one that builds on a command that
 *           was not made is not made either; nor is one that conflict-rule.ts says conflicts with another,
 *           when neither was made knowing of the other
 *   not     where commands are kept or sent, or finding a command's place (locate.ts)
 *
 * Pure: a replica is never changed. A lost LAST command leaves no gap in the numbers, so only its sender can
 * know of it: it must keep each command until it is told the command came.
 */
import { applyEdits } from "../../store/apply-edits.js";
import type { ResolvedProject } from "../../types.js";
import { rowsForWrite } from "../write-record.js";
import { commandId, type Command, type CommandId, type Deed, type Made } from "./command.js";
import { whenUnaware } from "./conflict-rule.js";
import { locate, type Rows } from "./locate.js";
import { tapesOf, undoing } from "./take-back.js";

export type Outcome =
  | { is: "made" }
  /** the document was already so: nothing was changed */
  | { is: "done" }
  | { is: "conflict"; why: string };

export interface Replica {
  project: ResolvedProject;
  /** what became of each command that had its turn, in that order */
  outcomes: ReadonlyMap<CommandId, Outcome>;
  rows: Rows;
  waiting: readonly Command[];
  /** every command that came */
  came: ReadonlyMap<CommandId, Command>;
  /** ids that came again saying something else: the first one stands */
  clashes: readonly CommandId[];
}

export const replica = (project: ResolvedProject): Replica =>
  ({ project, outcomes: new Map(), rows: new Map(), waiting: [], came: new Map(), clashes: [] });

const OP = { cut: "cut", "delete-range": "delete-range", trim: "trim", silence: "silence-range", restore: "restore" } as const satisfies Record<Exclude<Deed["kind"], "revert">, string>;

/** The commands the document is as they want it: made, or found already so, and not taken back since. */
function inForce(r: Replica): Command[] {
  const back = new Set([...r.came.values()].flatMap((c) => (c.does.kind === "revert" && r.outcomes.get(c.id)?.is === "made" ? [c.does.undoes] : [])));
  return [...r.outcomes].flatMap(([id, o]) => { const c = r.came.get(id); return c && o.is !== "conflict" && !back.has(id) ? [c] : []; });
}

/** Make one command, whose needs are met. */
function make(r: Replica, c: Command, at: string): Replica {
  const settle = (o: Outcome, more: Partial<Replica> = {}): Replica => ({ ...r, ...more, outcomes: new Map([...r.outcomes, [c.id, o]]) });
  const lame = c.needs.find((id) => r.outcomes.get(id)?.is === "conflict");
  if (lame !== undefined) return settle({ is: "conflict", why: `it builds on ${lame}, which could not be made` });
  const against = inForce(r).find((d) => !c.needs.includes(d.id) && whenUnaware(c.does, d.does) === "conflict");
  if (against) return settle({ is: "conflict", why: `${against.id}, which it was made without knowing of, wants the opposite for the same audio` });
  const found = locate(r.project, c.does, r.rows, undoing);
  if (found.is !== "once") return settle(found);
  const after = applyEdits(r.project, found.edits, { share: true });
  const op = c.does.kind === "revert" ? (`revert:${found.reverses?.op ?? ""}` as const) : OP[c.does.kind];
  const [row] = rowsForWrite({ op, at, pre: r.project, edits: found.rowEdits, after, reversed: found.reverses });
  return settle({ is: "made" }, { project: after, rows: new Map([...r.rows, [c.id, { row, tapes: tapesOf(r.project, row) }]]) });
}

const inOrder = (a: Made, b: Made): number => (a.page < b.page ? -1 : a.page > b.page ? 1 : a.n - b.n);
const ready = (r: Replica, c: Command): boolean => c.needs.every((id) => r.outcomes.has(id));

/** A command came. */
export function receive(r: Replica, c: Command, at = ""): Replica {
  const had = r.came.get(c.id);
  if (had) return JSON.stringify(had) === JSON.stringify(c) ? r : { ...r, clashes: [...r.clashes, c.id] };
  let next: Replica = { ...r, came: new Map([...r.came, [c.id, c]]), waiting: [...r.waiting, c].sort(inOrder) };
  for (let turn = next.waiting.find((w) => ready(next, w)); turn; turn = next.waiting.find((w) => ready(next, w))) {
    const its = turn;
    next = make({ ...next, waiting: next.waiting.filter((w) => w !== its) }, its, at);
  }
  return next;
}

export interface Standing {
  /** each command that waits, and the needs of it that are not settled */
  waiting: { id: CommandId; for: CommandId[] }[];
  /** the numbers below the highest known of each page that never came */
  missing: CommandId[];
}

export function standing(r: Replica): Standing {
  const highest = new Map<string, number>();
  for (const { page, n } of r.came.values()) highest.set(page, Math.max(n, highest.get(page) ?? 0));
  const missing = [...highest].flatMap(([page, top]) => Array.from({ length: top }, (_, i) => commandId({ page, n: i + 1 })).filter((id) => !r.came.has(id)));
  return { waiting: r.waiting.map((w) => ({ id: w.id, for: w.needs.filter((id) => !r.outcomes.has(id)) })), missing };
}
