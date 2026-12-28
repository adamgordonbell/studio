/**
 * command-ledger.ts — what became of each edit that a page may send again, by its id.
 *
 * A page that hears no answer cannot know whether its edit was made, and sends it again. This is what keeps it
 * from being made twice, also when the server was started again in between.
 *
 * In: an edit taken in, saved, refused or undone. Out: what is known of an id. Owns one file a project
 * (`commands/<project>.jsonl`, one fact a line, the last one stands). Must not know the edits or the document:
 * `hash` and `headRef` are names to it.
 *
 * What a save was to come to is written down BEFORE it goes out. A server that ends in the middle of one then
 * finds, when it opens the project again, the head it went out from (not saved), a document it was to leave
 * (saved up to there), or neither: `unsure`, and the edit's own tape has to tell (write-pipeline.ts).
 */
import fs from "node:fs";
import path from "node:path";
import { fstStateDir } from "../../lib/fst/state-dir.js";
import type { ActionEntry } from "../../lib/fst/resolved.js";
import type { Refusal } from "../../lib/fst/routes.js";
import type { OpLabel } from "../../lib/fst/write-request.js";

/** A refusal for good, in the words the page shows. */
export interface Refused { how: Exclude<Refusal, "again">; error: string; why?: string }
export type Fate<T> =
  /** in the line, or made and not saved yet */
  | { is: "in hand"; as: T }
  | { is: "saved"; op: OpLabel }
  | ({ is: "refused" } & Refused)
  /** the server ended while it was being saved, and the head has moved since */
  | { is: "unsure" };

/** An edit on its way to the backend, and the document it was to leave. */
export interface Going { id: string; op: OpLabel; hash: string }

type Line =
  | { saving: Going[]; from: string }
  | { saved: string[]; headRef: string; hash: string }
  | { unmade: string[] }
  | { unsure: string[] }
  | ({ refused: string } & Refused)
  /** its History rows */
  | { rows: string[]; of: string }
  /** the same, whole, taken out of History with a save that may have landed; `like`: `contentHash` of what the
   *  edit was to leave */
  | { out: ActionEntry[]; of: string; like: string };

interface Known<T> { what?: string; fate: Fate<T>; rows?: string[] }

/** How many ids are kept over an opening. */
const KEPT = 2000;

export class Ledger<T> {
  private readonly known = new Map<string, Known<T>>();
  private writing: Promise<void> = Promise.resolve();
  /** The document the backend was left at, by the name the pages have for it: loaded afresh it can come with
   *  another hash, for the same content. */
  readonly aka: string | null = null;
  /** What History has wrong, now that it is known what became of the edits that were being saved when the server
   *  last let go of the project: the rows of those that landed, and of those that did not. */
  readonly history: { add: ActionEntry[]; remove: string[] } = { add: [], remove: [] };
  /** rows written down before their edit was saved */
  private readonly early = new Map<string, string[]>();
  private readonly out = new Map<string, ActionEntry[]>();

  /** `file`: null for a run that keeps nothing. */
  constructor(private readonly file: string | null, head: { headRef: string; hash: () => string; like: () => string }) {
    const { lines, long, torn } = read(file);
    if (torn) this.writing = append(file, "\n"); // or the next line would be one with it
    let last: { headRef: string; hash: string } | null = null;
    const going = new Map<string, { from: string; all: Going[] }>();
    const settle = (ids: string[], fate: Fate<T> | null): void => {
      for (const id of ids) {
        going.delete(id);
        if (fate) this.put(id, fate);
        else this.known.delete(id);
      }
    };
    const ops = new Map<string, OpLabel>(), likes = new Map<string, string>();
    for (const l of lines) {
      if ("saving" in l) for (const g of l.saving) { ops.set(g.id, g.op); going.set(g.id, { from: l.from, all: l.saving }); }
      else if ("saved" in l) { for (const id of l.saved) settle([id], { is: "saved", op: ops.get(id) ?? "cut" }); last = l; }
      else if ("unmade" in l) settle(l.unmade, null);
      else if ("unsure" in l) settle(l.unsure, { is: "unsure" });
      else if ("refused" in l) settle([l.refused], { is: "refused", how: l.how, error: l.error, ...(l.why === undefined ? {} : { why: l.why }) });
      else if ("out" in l) { this.out.set(l.of, l.out); likes.set(l.of, l.like); }
      else { const k = this.known.get(l.of); if (k) k.rows = l.rows; else this.early.set(l.of, l.rows); }
    }
    if (last?.headRef === head.headRef) this.aka = last.hash;
    // sent out, and never heard of again
    const news: Line[] = [];
    const landed = (id: string): void => void this.history.add.push(...this.rowsOut(id));
    const lost = (id: string): void => void this.history.remove.push(...(this.early.get(id) ?? []));
    for (const [id, { from, all }] of [...going]) {
      if (from === head.headRef) { lost(id); settle([id], null); news.push({ unmade: [id] }); continue; }
      const at = all.map((g) => g.hash === head.hash() || (likes.has(g.id) && likes.get(g.id) === head.like())).lastIndexOf(true);
      const its = all.findIndex((g) => g.id === id);
      if (at < 0) { settle([id], { is: "unsure" }); news.push({ unsure: [id] }); }
      else if (its <= at) { settle([id], { is: "saved", op: all[its].op }); news.push({ saved: [id], headRef: head.headRef, hash: head.hash() }); landed(id); }
      else { lost(id); settle([id], null); news.push({ unmade: [id] }); }
    }
    if (long) this.shorten(last);
    else for (const l of news) void this.write(l);
  }
  fate(id: string): Fate<T> | undefined {
    return this.known.get(id)?.fate;
  }

  /** Is this another edit than the one that came under the id first? Two edits under one name are a fault of the
   *  page, and one of them would be answered for the other. */
  clashes(id: string, what: string): boolean {
    const had = this.known.get(id)?.what;
    return had !== undefined && had !== what;
  }

  /** The edit's History rows: what an undo of it takes back when it is no longer the newest. */
  rows(id: string): readonly string[] {
    return this.known.get(id)?.rows ?? [];
  }

  /** The rows that went out of History with it. Each is told once. */
  rowsOut(id: string): ActionEntry[] {
    const rows = this.out.get(id) ?? [];
    this.out.delete(id);
    return rows;
  }

  taken(id: string, what: string, as: T): void {
    this.put(id, { is: "in hand", as }, what);
  }

  recorded(id: string, rows: string[]): void {
    const k = this.known.get(id);
    if (!k || rows.length === 0) return;
    k.rows = rows;
    void this.write({ rows, of: id });
  }

  refused(id: string, r: Refused): void {
    this.put(id, { is: "refused", ...r });
    void this.write({ refused: id, ...r });
  }

  /** They go out in one save. Resolves once that is on the disk. */
  saving(edits: Going[], from: string): Promise<void> {
    return this.write({ saving: edits, from });
  }

  saved(edits: { id: string; op: OpLabel }[], headRef: string, hash: string): void {
    for (const { id, op } of edits) this.put(id, { is: "saved", op });
    void this.write({ saved: edits.map((e) => e.id), headRef, hash });
  }

  /** Undone, and may be sent again. `landed`: it is not known whether the save did, and only the next opening of
   *  the project can tell: it stays written down as going out. */
  undone(ids: string[], o: { landed: "no" } | { landed: "unknown"; was: (id: string) => { rows: ActionEntry[]; like: string } }): void {
    for (const id of ids) {
      this.known.delete(id);
      if (o.landed === "no") continue;
      const { rows, like } = o.was(id);
      void this.write({ out: rows, of: id, like });
    }
    if (o.landed === "no" && ids.length > 0) void this.write({ unmade: ids });
  }

  /** The project was opened again while edits stood in the line: they come after it, and are known to this one. */
  carry(from: Ledger<T>): void {
    for (const [id, { what, fate }] of from.known) if (fate.is === "in hand" && !this.known.has(id)) this.put(id, fate, what);
  }

  /** What was written is on the disk. */
  async settled(): Promise<void> {
    await this.writing;
  }

  private put(id: string, fate: Fate<T>, what?: string): void {
    const had = this.known.get(id);
    this.known.set(id, { what: what ?? had?.what, fate, rows: had?.rows ?? this.early?.get(id) });
  }

  private write(l: Line): Promise<void> {
    const { file } = this;
    if (file === null) return Promise.resolve();
    // A disk that refuses it must not stop an edit: what is lost is the answer to a page that asks after the
    // server was started again, and then the edit's tape has to tell.
    return (this.writing = this.writing.then(() => append(file, `${JSON.stringify(l)}\n`)));
  }

  /** Write the file afresh, with the newest ids only. */
  private shorten(last: { headRef: string; hash: string } | null): void {
    const { file } = this;
    if (file === null) return;
    for (const id of [...this.known.keys()].slice(0, -KEPT)) this.known.delete(id);
    const lines = [...this.known].flatMap(([id, { fate, rows }]): Line[] => [
      ...(fate.is === "saved" ? [{ saving: [{ id, op: fate.op, hash: "" }], from: "" }, { saved: [id], headRef: "", hash: "" }] : fate.is === "unsure" ? [{ unsure: [id] }] : fate.is === "refused" ? [{ refused: id, how: fate.how, error: fate.error, ...(fate.why === undefined ? {} : { why: fate.why }) }] : []),
      ...(rows ? [{ rows, of: id }] : []),
    ]);
    if (last) lines.push({ saved: [], headRef: last.headRef, hash: last.hash });
    try {
      fs.writeFileSync(`${file}.tmp`, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
      fs.renameSync(`${file}.tmp`, file);
    } catch (e) {
      console.error(`[commands] ${file} could not be shortened: ${(e as Error).message}`);
    }
  }
}

export const ledgerFile = (projectId: string): string => path.join(fstStateDir("commands"), `${projectId}.jsonl`);

async function append(file: string | null, text: string): Promise<void> {
  if (file === null) return;
  try {
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.appendFile(file, text);
  } catch (e) {
    console.error(`[commands] ${file} could not be written: ${(e as Error).message}`);
  }
}

/** `torn`: the server ended while it wrote the last line. */
function read(file: string | null): { lines: Line[]; long: boolean; torn: boolean } {
  let text = "";
  try {
    if (file !== null) text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error(`[commands] ${file} could not be read: ${(e as Error).message}`);
  }
  const lines = text.split("\n").flatMap((l): Line[] => {
    if (l === "") return [];
    try {
      return [JSON.parse(l) as Line];
    } catch {
      return [];
    }
  });
  return { lines, long: lines.length > KEPT * 5, torn: text !== "" && !text.endsWith("\n") };
}
