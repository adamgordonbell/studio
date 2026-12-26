/**
 * commands/shadow.ts — each edit that was really made, made again as a command on a copy, and whether that
 * came to the same.
 *
 *   in      an edit as it was asked for, the document before and after it, and the History rows it left
 *   out     a verdict: the same, or how it was not
 *   owns    the copy, which command left which row (an undo names a row), and when the copy starts again from
 *           the real document: after an edit that has no command, or did not come out the same
 *   not     what is heard (heard.ts), how a command is made (log.ts), or where the edits come from
 *           (cli/fst/shadow.ts)
 */
import type { ResolvedProject } from "../../types.js";
import type { ActionEntry } from "../resolved.js";
import type { WriteRequest } from "../write-request.js";
import { capture, takeBack, type Captured } from "./capture.js";
import type { Command } from "./command.js";
import { NEAR, heardApart, heardIn, saidApart } from "./heard.js";
import { receive, replica, type Replica } from "./log.js";

export interface RealEdit {
  request: WriteRequest;
  at: string;
  /** the History rows it left: one for each finding it cleared */
  rows: readonly Pick<ActionEntry, "id" | "applied">[];
  /** the row it takes back */
  reverses?: string;
}

export type Verdict =
  | { is: "same"; command: Command }
  /** it was made, and something else is heard, or said */
  | { is: "different"; where: string; command: Command }
  /** the edit was made, and its command would not have been */
  | { is: "conflict"; why: string; command: Command }
  | { is: "no command"; why: string };

/** What the worker asks of it. */
export type Shadowing = Pick<Shadow, "lost" | "see">;

/** What a row says was changed: which clip or track of what, from when to when. */
type Taken = [what: string, from: number, to: number][];
const tookIn = (r: Pick<ActionEntry, "applied"> | undefined): Taken =>
  (r?.applied ?? []).flatMap((l) => l.bands.map(([a, b]): Taken[number] => [[l.kind, l.refId, l.track, l.comp].join(" "), a, b]));
const sameTaken = (a: Taken, b: Taken): boolean =>
  a.length === b.length && a.every(([what, from, to], i) => what === b[i][0] && Math.abs(from - b[i][1]) < NEAR && Math.abs(to - b[i][2]) < NEAR);

export class Shadow {
  private copy: Replica | null = null;
  /** the commands the copy was made with, oldest first */
  private made: Command[] = [];
  private readonly byRow = new Map<string, Command>();
  private n = 0;

  /** The document was changed by something that was not seen. */
  lost(): void {
    this.copy = null;
    this.made = [];
    this.byRow.clear();
  }

  see(pre: ResolvedProject, after: ResolvedProject, edit: RealEdit): Verdict {
    const was = (this.copy ??= replica(pre));
    // What was made before stays known: an undo of it on a document other edits changed since is what most
    // needs a look.
    const again = (v: Verdict): Verdict => {
      this.copy = { ...was, project: after };
      return v;
    };
    const found = this.commandOf(pre, edit);
    if (found.is === "none") return again({ is: "no command", why: found.why });
    const { command } = found;
    const next = receive(was, command, edit.at), outcome = next.outcomes.get(command.id);
    if (outcome?.is === "conflict") return again({ is: "conflict", why: outcome.why, command });
    const where = heardApart(heardIn(after), heardIn(next.project)) ?? saidApart(after, next.project);
    if (where !== null) return again({ is: "different", where: `the edit / its command: ${where}`, command });
    this.copy = next;
    this.made.push(command);
    const all = tookIn(next.rows.get(command.id)?.row);
    for (const r of edit.rows) {
      // one row of several can hold a part of the edit: its undo is not the whole command taken back
      if (r.id !== undefined && (edit.rows.length === 1 || sameTaken(tookIn(r), all))) this.byRow.set(r.id, command);
    }
    return { is: "same", command };
  }

  private commandOf(pre: ResolvedProject, { request, reverses }: RealEdit): Captured {
    const made = { page: "shadow", n: this.n + 1 };
    if (reverses === undefined) {
      const c = capture(pre, request, made, this.made);
      if (c.is === "command") this.n++;
      return c;
    }
    const taken = this.byRow.get(reverses);
    if (!taken) return { is: "none", why: "it takes back an edit that has no command, or that was made before this began" };
    this.n++;
    return { is: "command", command: takeBack(taken, made, this.made) };
  }
}
