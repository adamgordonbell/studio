/**
 * write-pipeline.ts — every change to the open document: the edits, their saves, their undoing when a save
 * fails, and the loading of another document.
 *
 * In: a write and the composition it was made in, or a document to open. Out: when it is applied, whether
 * it was made, whether it was saved. Owns the open session, the line the writes stand in, the edits not
 * yet saved, where the backend stands, what became of each write, and how many there were; nothing else
 * moves the head. Must not know HTTP, how a save is made (`Saver`) or how a finding is found (`Findings`).
 *
 * A write is applied in its turn, in memory, and answered; its save goes out behind it, with whatever else
 * waits by then. A save that fails undoes every edit not saved: they were made on top of each other.
 *
 * An edit with an id (`Command`) may come late, twice, or from before the server was started: it is made once,
 * on the document it was made on or where its tape is now, and what became of it is kept (command-ledger.ts).
 */
import { createHash } from "node:crypto";
import { Ledger, type Fate, type Refused } from "./command-ledger.js";
import type { Broadcast } from "./tabs.js";
import { SaveFailed, type Cursor, type Said, type Saver, type ToSave } from "./saver.js";
import type { LintPlane } from "./lint-plane.js";
import { contentHash, hashDoc, type Place, type Session, type View } from "./session.js";
import type { Watcher } from "./shadow.js";
import { availOf } from "../../lib/fst/avail.js";
import { didOf, together } from "../../lib/fst/did.js";
import { addIgnore, readIgnores, type IgnoreEntry } from "../../lib/fst/ignores.js";
import { addResolved, newActionId, readResolved, removeActions, reversalOf as reversedBy, staleHeadRefusal, type ActionEntry } from "../../lib/fst/resolved.js";
import { noWayBack, notHeld, type AppliedWrite } from "../../lib/fst/recorded-row.js";
import type { RefusedReply } from "../../lib/fst/refusal.js";
import { UNDONE } from "../../lib/receipt.js";
import type { ApiErrorBody, EditAvail, EditCommon, LastWrite, Refusal } from "../../lib/fst/routes.js";
import { place } from "../../lib/fst/commands/place.js";
import { describeSelfCheck, selfCheckRun } from "../../lib/fst/run-check.js";
import { WriteChain } from "../../lib/fst/write-chain.js";
import { NotPlanned, planWrite, slowInputOf, type PlanInputs, type SlowInputs, type WritePlan } from "../../lib/fst/write-plan.js";
import { rowsForWrite, rowsOfGaps, rowsOfList, rowsOfSpans, type RecordedWrite } from "../../lib/fst/write-record.js";
import type { Issue } from "../../lib/lint/types.js";
import { opLabel, reversalOf, type OpLabel, type WriteRequest } from "../../lib/fst/write-request.js";
import { applyEdits } from "../../lib/store/apply-edits.js";
import type { Edit } from "../../lib/store/types.js";
import { mendEdit, type Mended } from "../../lib/mend.js";
import type { DescriptDocument, ResolvedProject } from "../../lib/types.js";
import { dropOldest } from "../../lib/maps.js";

/** What the pipeline asks of the lint (cli/fst/lint-plane.ts). */
export type Findings = Pick<LintPlane, "found" | "cached" | "mix" | "tracks" | "tiles">;

export interface WriteOrder {
  request: WriteRequest;
  place: Place;
  /** the composition the body named; its rows are listed under it */
  comp?: string;
  /** the head the client applied the edit to itself: made on another, it is refused */
  baseSeq?: number;
  /** one of a batch: no finding diff and no relint after it */
  defer?: boolean;
  command?: Command;
  /** who asked for it (`EditCommon.maker`) */
  maker?: EditCommon["maker"];
}

/** What an edit that may be sent again carries (`EditCommon` says what each is). */
export type Command = { id: string } & Pick<EditCommon, "base" | "left" | "does" | "needs" | "after" | "undoes">;

/** What became of a write once its turn came. `hash`: the document's, for a write that named the head it was
 *  made on; working it out takes a while, and nobody else compares it. */
export type Outcome =
  | { did: true; op: OpLabel; seq: number; hash?: string; undo: number; mended?: string[]; moved?: true; saved?: true }
  /** nothing changed: another write got in first (`conflict`), or it could not be made. `fate`: nor will it be */
  | { did: false; conflict: boolean; error: string; seq: number; hash?: string; fate?: Refusal };

/** A write in the line. */
export interface Ticket {
  ticket: string;
  op: OpLabel;
  applied: Promise<Outcome>;
}

/** An edit applied and not yet saved. */
interface Revision {
  op: OpLabel;
  seq: number;
  doc: DescriptDocument;
  view: View;
  ticket: string;
  /** its History rows, which go when it goes */
  rows: string[];
  /** findings it was decided to leave as they are: put on record once it is saved */
  dismissed: IgnoreEntry[];
  /** as `ToSave` */
  oldFindingsOk: boolean;
  lost: boolean;
  /** the edits that may be sent again and stand or fall with it: its own, and any that found their work done */
  ids: string[];
}

/** One opening of a project, with everything that is about it alone. A load starts another. */
interface Opening {
  session: Session;
  /** as it was opened: what the save gate holds a save to (cli/fst-save-check.ts) */
  opened: DescriptDocument;
  /** what the backend holds of it */
  saved: Cursor;
  /** how many writes it has had, for whoever looks into it; what can be undone, the log says */
  depth: number;
  ledger: Ledger<Ticket>;
  /** Other hashes a page has for a document of this opening. One loaded afresh can have its keys in another order
   *  than the page's, and so has every document made from it on either side. */
  names: WeakMap<DescriptDocument, Set<string>>;
}

/** How many writes back `outcomeOf` can tell. */
const KEPT_OUTCOMES = 500;

export class WritePipeline {
  private open: Opening;
  private readonly line = new WriteChain();
  /** oldest first; the last holds all the others */
  private unsaved: Revision[] = [];
  private saving: Promise<void> | null = null;
  private front: Promise<unknown> = Promise.resolve();
  private held = 0;
  private failures = 0;
  private tickets = 0;
  private latest: LastWrite | null = null;
  private readonly outcomes = new Map<string, { applied: Promise<unknown>; last: LastWrite | null }>();

  constructor(
    first: { session: Session; headRef: string; serverIndex: number },
    private readonly o: {
      saver: Saver;
      findings: Findings;
      labelsFor: (view: View) => PlanInputs["labelsFor"];
      tell: Broadcast;
      /** is any page connected: what is only for them costs a hash of the document */
      watched: () => boolean;
      /** someone else has changed the project in Descript (cli/fst/head-watch.ts) */
      diverged: () => boolean;
      onStaleBase: () => void;
      /** told of each edit once it is made, answered and recorded (cli/fst/shadow.ts) */
      watcher?: Pick<Watcher, "saw"> | null;
      /** where what became of the edits with an id is kept, for a project; null: nowhere */
      ledgerFile?: (projectId: string) => string | null;
    },
  ) {
    this.open = this.opening(first);
  }

  // ── what others may read ──

  /** The open project. Ask each time: a load replaces it. */
  get session(): Session {
    return this.open.session;
  }

  /** Where the backend was left. */
  get saved(): Readonly<Cursor> {
    return this.open.saved;
  }

  /** Edits applied and not saved yet. */
  get pending(): number {
    return this.unsaved.length;
  }

  /** Is a save on its way to the backend? */
  get isSaving(): boolean {
    return this.saving !== null;
  }

  /** Writes taken in and not answered yet (`hold`). */
  get inflight(): number {
    return this.held;
  }

  /** The open project's dismissed findings, with those that wait for a save. */
  ignores(): IgnoreEntry[] {
    return [...readIgnores(this.session.projectId), ...this.unsaved.flatMap((r) => r.dismissed)];
  }

  /** Saves lost since the server started. */
  get saveFailures(): number {
    return this.failures;
  }

  /** How many writes this opening has had. */
  get undoDepth(): number {
    return this.open.depth;
  }

  /** What became of the last write, whoever made it. */
  get last(): LastWrite | null {
    return this.latest;
  }

  /** What became of one write; undefined for a ticket not given out, or long ago. */
  outcomeOf(ticket: string): { applied: Promise<unknown>; last: LastWrite | null } | undefined {
    return this.outcomes.get(ticket);
  }

  /** What ⌘Z and ⌘⇧Z reach in a view. */
  avail(view: View = this.session.shown.view): EditAvail {
    try {
      return availOf(view.project, view.log(), view.session.seq);
    } catch {
      return { undo: false, redo: false }; // a log that cannot be read: offer nothing rather than guess
    }
  }

  // ── waiting ──

  /** The last write taken in is applied. */
  async applied(): Promise<void> {
    await this.front;
  }

  /** Every write so far is recorded, linted, and saved or undone. */
  async settled(): Promise<void> {
    await this.line.tail;
    while (this.saving) await this.saving;
  }

  /** Nothing is applying, waiting to be saved or waiting for its answer. */
  async quiet(): Promise<void> {
    for (;;) {
      const tail = this.line.tail;
      await this.settled();
      if (this.line.tail === tail && !this.saving && this.held === 0) return;
      if (this.held > 0) await new Promise((r) => setTimeout(r, 50)); // one is still being read
    }
  }

  /** A write is at the door, its body perhaps not read yet. Call what comes back once it is answered. */
  hold(): () => void {
    this.held++;
    let holding = true;
    return () => {
      if (holding) this.held--;
      holding = false;
    };
  }

  // ── writes ──

  /** Take a write in: its place in the line is taken before this returns. Refused, nothing is queued. */
  submit(w: WriteOrder): Ticket | { refused: RefusedReply } {
    const s = this.session;
    const refuse = (error: string, more: Partial<ApiErrorBody> = {}) => ({ refused: { status: 409, body: { error, ...more } } });
    const c = w.command, what = c && nameOf(w, c);
    const had = c && this.open.ledger.fate(c.id);
    if (had) {
      if (what !== undefined && this.open.ledger.clashes(c.id, what)) return refuse(`another edit came under the name ${c.id} before`, { fate: "conflict", ...s.head() });
      if (had.is === "in hand") return had.as;
      if (had.is === "refused") return refuse(had.error, { fate: had.how, ...(had.why === undefined ? {} : { why: had.why }), ...s.head() });
      if (had.is === "saved") return { ticket: "", op: had.op, applied: Promise.resolve({ did: true, op: had.op, seq: s.seq, hash: s.hash(), undo: this.undoDepth, moved: true, saved: true }) };
    }
    const { block } = w.place.view.gate;
    if (block) return refuse(`${block.message.split("\n")[0]} Edits are refused until the project is reloaded with the stored text explained (or the server started with --no-return-gate).`);
    if (w.place.problem) return refuse(w.place.problem);
    // An undo picks its row from the log, which has the other writer's rows, and reverses it in our document,
    // which has not their edits. A forward edit reads no log.
    const reversal = reversalOf(w.request);
    const stale = reversal && staleHeadRefusal(reversal, this.o.diverged());
    if (stale) return refuse(stale, s.head());
    if (c?.base === undefined && w.baseSeq !== undefined && w.baseSeq !== s.seq) return refuse(MOVED, { ...s.head(), baseSeq: w.baseSeq });

    const ticket = `w${++this.tickets}`;
    const op = opLabel(w.request);
    const turn = this.line.enter();
    const applied = this.take(w, { ticket, op, session: s, failures: this.failures, unsure: had?.is === "unsure", turn, queued: Date.now() });
    this.front = applied;
    this.outcomes.set(ticket, { applied, last: null });
    dropOldest(this.outcomes, KEPT_OUTCOMES);
    const taken = { ticket, op, applied };
    if (c && what !== undefined) this.open.ledger.taken(c.id, what, taken);
    return taken;
  }

  /** The server's own edits, when it has the line to itself: at boot, or within `swap`. */
  writeNow = (view: View, op: OpLabel, steps: Edit[][], rows: ActionEntry[]): void => {
    for (const edits of steps) this.apply(view, applyEdits(view.project, edits, { share: true }));
    const rev = this.queueSave(view, op, "", true); // the gate's reset names no clip by its id
    try {
      addResolved(view.session.projectId, rows);
      rev.rows = rows.flatMap((r) => r.id ?? []);
    } catch (err) {
      console.error(`[record-failed] ${op}: applied, but NO History row was written —`, err);
    }
  };

  /** Open another document, or the same one afresh, with every write ahead of it applied and saved and every
   *  later one held until `then` is done. */
  async swap(load: (now: Session) => Promise<{ session: Session; headRef: string; serverIndex: number }>, then: (s: Session) => Promise<void> = async () => {}): Promise<Session> {
    const turn = this.line.enter();
    try {
      await turn.ready;
      while (this.saving) await this.saving;
      const { ledger } = this.open;
      await ledger.settled(); // the next one reads what this one wrote
      this.open = this.opening(await load(this.session));
      this.open.ledger.carry(ledger);
      await then(this.session);
      return this.session;
    } finally {
      turn.leave();
    }
  }

  /** Forget what became of the writes so far (a test's fresh start). */
  forget(): void {
    this.latest = null;
    this.outcomes.clear();
  }

  private opening({ session, headRef, serverIndex }: { session: Session; headRef: string; serverIndex: number }): Opening {
    const ledger = new Ledger<Ticket>(this.o.ledgerFile?.(session.projectId) ?? null, { headRef, hash: () => session.hash(), like: () => contentHash(session.doc) });
    this.quietly("History after a save that was not heard of", () => {
      if (ledger.history.remove.length > 0) removeActions(session.projectId, ledger.history.remove);
      if (ledger.history.add.length > 0) addResolved(session.projectId, ledger.history.add);
    });
    return { session, opened: session.doc, saved: { doc: session.doc, headRef, serverIndex }, depth: 0, ledger, names: new WeakMap(ledger.aka === null ? [] : [[session.doc, new Set([ledger.aka])]]) };
  }

  // ── one write's turn ──

  private take(w: WriteOrder, at: { ticket: string; op: OpLabel; session: Session; failures: number; unsure: boolean; turn: ReturnType<WriteChain["enter"]>; queued: number }): Promise<Outcome> {
    return new Promise((answer) => {
      void (async () => {
        await at.turn.ready;
        const t0 = Date.now();
        let made: Made | undefined;
        try {
          made = await this.make(w, at);
          const t1 = Date.now();
          answer(made.outcome);
          await this.after(w, made);
          console.log(`   ⏱ ${made.op}: wait ${t0 - at.queued}ms · apply ${t1 - t0}ms · tail ${Date.now() - t1}ms (record+relint; see the lint line above)`);
        } finally {
          at.turn.leave();
        }
        this.show(w, made);
      })();
    });
  }

  /** The edit is over, and the next one has its turn: nothing that goes wrong here is the edit's. */
  private show({ request }: WriteOrder, { op, view, write, rev, rows = [], outcome }: Made): void {
    if (!this.o.watcher || !write || !rev || rev.lost || (outcome.did && outcome.moved)) return; // moved: its request is for another document
    try {
      this.o.watcher.saw({
        request, op, projectId: view.session.projectId, seq: outcome.seq, at: write.at, rows: rows.map(({ id, applied }) => ({ id, applied })),
        pre: write.pre.doc, after: write.after.doc,
        ...(view.scope ? { scope: view.scope } : {}), ...(write.reversed?.id === undefined ? {} : { reverses: write.reversed.id }),
      });
    } catch (err) {
      console.error(`[shadow] ${op}:`, err);
    }
  }

  /** Plan it, apply it, and queue its save. Everything that takes a wait is waited for first; from there to
   *  the queued save nothing can get in between. */
  private async make(w: WriteOrder, at: { ticket: string; op: OpLabel; session: Session; failures: number; unsure: boolean }): Promise<Made> {
    // Bound once: the document the write is made on, whatever is opened later.
    const s = this.session;
    const c = w.command;
    const hash = () => (w.baseSeq === undefined && c === undefined ? undefined : s.hash());
    let view = w.place.view;
    let op = at.op;
    let last: LastWrite;
    let made: Pick<Made, "write" | "steps" | "rev" | "before"> = {};
    let did = false;
    let mended: string[] | undefined;
    if (c?.base !== undefined) {
      const refused = this.refusalOf(c, s, at);
      if (refused) {
        this.report(at.ticket, { ok: false, op, error: refused.error });
        return { op, view, outcome: { did: false, conflict: true, error: refused.error, fate: refused.how, seq: s.seq, hash: hash() } };
      }
    } else if (w.baseSeq !== undefined && w.baseSeq !== s.seq) {
      if (c) this.open.ledger.undone([c.id], { landed: "no" });
      this.noteOutcome(at.ticket, { ok: false, op, error: MOVED });
      return { op, view, outcome: { did: false, conflict: true, error: MOVED, seq: s.seq, hash: hash() } };
    }
    const headWas = c && s.hash();
    // its own document is the one there is: anything else is another's, and its tape says where it goes
    const moved = c?.base !== undefined && !this.isHead(c.base);
    try {
      if (c?.base === undefined) this.admit(s, at);
      if (s !== at.session) view = s.at(w.comp).view;
      const inputs = await this.slowInputs(w.request, view);
      if (c?.base === undefined) this.admit(s, at); // a save can have failed while they were worked out
      const planned = moved && c.undoes === undefined ? this.placed(w, c, view, at.unsure) : null;
      if (planned === "already so") {
        if (at.unsure && c) this.quietly("the History rows of an edit that was saved", () => addResolved(s.projectId, this.open.ledger.rowsOut(c.id)));
        // it stands or falls with what made it so
        const by = this.unsaved.at(-1);
        if (by) by.ids.push(c?.id ?? "");
        else if (c) this.open.ledger.saved([{ id: c.id, op }], this.open.saved.headRef, s.hash());
        last = { ok: true, op, did: false, seq: s.seq, undo: this.undoDepth };
        this.report(at.ticket, last);
        return { op, view, outcome: { did: true, op, seq: s.seq, hash: hash(), undo: this.undoDepth, moved: true, ...(by ? {} : { saved: true as const }) } };
      }
      const plan = planned ?? planWrite(moved ? this.undoOf(c, op) : w.request, {
        ...inputs,
        projectId: s.projectId,
        project: view.project,
        comp: w.comp,
        log: () => readResolved(s.projectId),
        ignores: () => this.ignores(),
        labelsFor: this.o.labelsFor(view),
      });
      op = plan.op;
      const before = w.defer ? null : this.o.findings.cached(view);
      const pre = view.project;
      did = plan.did;
      if (did) {
        const after = plan.steps?.at(-1)?.after ?? applyEdits(pre, plan.edits, { share: true });
        const mend = plan.mends || plan.asAsked ? null : this.mend(pre, after);
        this.apply(view, mend?.project ?? after);
        mended = mend?.mended ?? plan.stats.mended;
        made = { before, write: { ...recorded(plan, { pre, after: view.project, comp: w.comp }), ...(w.maker ? { maker: typeof w.maker === "object" ? { command: w.maker.command } : w.maker } : {}), ...(mended ? { mended } : {}) }, steps: [...(plan.steps ?? [{ pre, edits: plan.edits, after }]), ...(mend ? [{ pre: after, edits: mend.edits, after: mend.project }] : [])] };
      }
      // Made from the same content as in the page, if by another name, it is again the same. A page that makes
      // something else of it on the very same document is not to be believed.
      if (did && c?.left !== undefined && !moved && !mended && headWas !== c.base) this.name(s.doc, c.left);
      if (did) made.rev = this.queueSave(view, op, at.ticket, "mends" in plan, c ? [c.id] : []);
      this.dismiss(s.projectId, plan.dismiss);
      last = { ok: true, op, did, seq: s.seq, ...plan.stats, ...(mended ? { mended } : {}), undo: this.undoDepth };
    } catch (err) {
      did = false;
      if (err instanceof NotPlanned) op = err.op;
      last = { ok: false, op, error: String((err as Error).message) };
      console.error(`[edit] ${op}`, err);
    }
    this.report(at.ticket, last);
    // Nothing was made of it, and nothing would be the next time.
    const fate = at.unsure ? "unsure" : "conflict";
    if (c && !did) this.open.ledger.refused(c.id, { how: fate, error: last.error ?? NOTHING });
    if (did && this.o.watched()) this.o.tell("applied", { ...s.head(), op, stackDepths: { undo: this.undoDepth }, lastWrite: last });
    const outcome: Outcome = did
      ? { did, op, seq: s.seq, hash: hash(), undo: this.undoDepth, ...(mended ? { mended } : {}), ...(c?.base !== undefined && c.base !== headWas ? { moved: true as const } : {}) }
      : { did: false, conflict: false, error: last.error ?? NOTHING, seq: s.seq, hash: hash(), ...(c ? { fate } : {}) };
    return { op, view, outcome, ...made };
  }

  /** Is the head the document of that name? One loaded afresh can have another for the same content. */
  private isHead(hash: string): boolean {
    const { session, names } = this.open;
    return session.hash() === hash || names.get(session.doc)?.has(hash) === true;
  }
  private name(doc: DescriptDocument, hash: string): void {
    const { names } = this.open, had = names.get(doc);
    if (had) had.add(hash);
    else names.set(doc, new Set([hash]));
  }

  /** Why an edit that may come late is not made. */
  private refusalOf(c: Command, s: Session, at: { session: Session }): Pick<Refused, "error" | "why"> & { how: Refusal } | null {
    const { ledger } = this.open;
    if (s.projectId !== at.session.projectId) {
      ledger.undone([c.id], { landed: "no" });
      return { how: "again", error: "another project was opened before this edit's turn" };
    }
    const before = (id: string): Fate<Ticket>["is"] | undefined => ledger.fate(id)?.is;
    if (c.needs?.some((id) => before(id) === "refused")) {
      const r: Refused = { how: "conflict", error: "it was made on top of an edit that could not be made" };
      ledger.refused(c.id, r);
      return r;
    }
    const come = [...(c.needs ?? []), ...(c.after === undefined ? [] : [c.after])].every((id) => before(id) !== undefined && before(id) !== "unsure");
    if (come) return null;
    ledger.undone([c.id], { landed: "no" });
    return { how: "again", error: "an edit made before it has not come yet" };
  }

  /** Where the edit's tape is on a head it was not made on. Throws when it has no place there. */
  private placed({ request, comp }: WriteOrder, c: Command, view: View, unsure: boolean): WritePlan | "already so" {
    const op = opLabel(request), maybe = "the server stopped while it was being saved, and the project has been changed since: it may have been made already. Look at the timeline";
    if (!c.does || c.does.kind === "revert") throw new NotPlanned(unsure ? maybe : "the project has changed since, and this kind of edit can only be made on the timeline it was made on", op);
    const at = place(view.project, c.does, comp);
    if (at.is === "conflict") throw new NotPlanned(at.why, op);
    if (at.is === "done") return "already so";
    if (unsure) throw new NotPlanned(maybe, op);
    return { op, did: true, edits: at.edits, rowEdits: at.rowEdits, stats: {}, dismiss: [] };
  }

  /** The undo of one edit by its row, where it is no longer the newest thing done. */
  private undoOf(c: Command, op: OpLabel): WriteRequest {
    const [id, ...more] = this.open.ledger.rows(c.undoes ?? "");
    if (id === undefined) throw new NotPlanned("the project has changed since, and the edit it takes back is not in History", op);
    return { kind: "revert", id, ...(more.length > 0 ? { with: more } : {}) };
  }

  /** Is the document still the one the write was made on? Throws why not. */
  private admit(s: Session, at: { session: Session; failures: number }): void {
    if (this.failures !== at.failures)
      throw new Error("not made: an edit before this one was undone, because it could not be saved, and this one was made on the timeline with it. Look at the timeline and make it again");
    if (s !== at.session && (s.projectId !== at.session.projectId || s.hash() !== at.session.hash()))
      throw new Error("the project was loaded again before this edit's turn, and it is not the document the edit was made on: check it and make the edit again");
  }

  private async slowInputs(r: WriteRequest, view: View): Promise<SlowInputs> {
    const slow = slowInputOf(r);
    if (slow === "tiles") return { tiles: await this.o.findings.tiles(view) };
    if (slow === "tracks") return { tracks: await this.o.findings.tracks(view) };
    if (slow === "mix") return { mix: await this.o.findings.mix(view) };
    return {};
  }

  /** What follows the answer, before the next write's turn: its rows, then the relint. The rows come first:
   *  they are the only record of the write, and a lint can be worked out again. */
  private async after(w: WriteOrder, made: Made): Promise<void> {
    const { op, view, write, steps = [], rev, before } = made;
    if (!rev) return;
    let relinted = false;
    try {
      // Only a forward write's rows read the findings after it. That lint failing is not the rows' failure:
      // the write is then one that resolved nothing.
      let after: Issue[] | undefined;
      if (write && before && !write.reversed && !write.parts) {
        try {
          after = (await this.o.findings.found(view)).issues;
          relinted = true;
        } catch (err) {
          console.error(`[relint] ${op}:`, err);
        }
      }
      if (write && !rev.lost) {
        const list = write.parts && rowsOfList(write, write.parts, (typeof w.maker === "object" && w.maker.run) || newActionId());
        const rows = list?.rows ?? rowsForWrite(write, before && after ? { before, after } : undefined);
        // One write can leave several rows, and one command makes several writes. They are one run: neighbours in time are not, and an undo of
        // "the last run" took back the edit before it too.
        const run = rows.length === 0 ? undefined : list ? rows[0].runStamp?.id : (typeof w.maker === "object" && w.maker.run) || (write.reversed && rows.length === 1 ? undefined : newActionId());
        if (run && !list) for (const r of rows) r.runStamp = { id: run };
        this.record(view, rev, rows, write.reversed);
        made.rows = rows;
        const last = this.outcomes.get(rev.ticket)?.last;
        if (last?.ok) {
          if (run && !write.reversed) last.run = run;
          if (w.request.kind === "silence-fillers" && last.fillers) {
            const ids = rowsOfSpans(write.pre, w.request.spans, rows);
            last.fillers = last.fillers.map((f, i) => (f.left === undefined ? { row: ids[i] } : f));
          }
          if (w.request.kind === "trim-silence" && w.request.gaps.scope === "list" && last.gaps) {
            const ids = rowsOfGaps(w.request.gaps.gaps, rows);
            last.gaps = last.gaps.map((g, i) => (g.left === undefined && ids[i] !== undefined ? { row: ids[i] } : g));
          }
          const noUndo = write.reversed ? UNDONE : noWayBack(rows);
          const did = together(steps.map(didOf)), edits = steps.flatMap((s) => s.edits);
          last.receipt = { did: { ...did, also: [...did.also, ...(write.mended ?? [])] }, left: list?.left ?? notHeld(edits, { lanes: rows.flatMap((r) => r.applied ?? []), by: reversedBy(rows[0]) }), ...(noUndo ? { noUndo } : {}) };
        }
      }
    } catch (err) {
      // The document changed and the log does not know: the one failure here nothing can make good.
      console.error(`[record-failed] ${op}: document changed but NO History row was written —`, err);
      if (this.o.watched()) this.o.tell("record-failed", { op, seq: view.session.seq, error: String((err as Error).message) });
    }
    if (this.o.watched()) this.o.tell("avail", this.avail(view)); // once the row is there, and before the relint: ⌘⇧Z lights up with the ⌘Z
    if (relinted || w.defer) return;
    try {
      await this.o.findings.found(view);
    } catch (err) {
      console.error(`[relint] ${op}:`, err);
    }
  }

  private record(view: View, rev: Revision, rows: ActionEntry[], reversed: ActionEntry | undefined): void {
    const log = addResolved(view.session.projectId, rows);
    rev.rows = rows.flatMap((r) => r.id ?? []);
    if (rev.ids.length > 0) this.open.ledger.recorded(rev.ids[0], rev.rows);
    // An undo that leaves a whole command-line run undone: is the text back as it was (lib/fst/run-check.ts)?
    const runId = reversed && log.find((e) => e.id === reversed.id)?.runStamp?.id;
    if (!runId) return;
    const check = selfCheckRun(view.project, log, runId);
    if (check.status === "mismatch") console.error(`[self-check-failed] ${rev.op}: ${describeSelfCheck(check)} (expected if the sequence text was rewritten since the run)`);
    else if (check.status === "ok") console.log(`[self-check] ${rev.op}: ${describeSelfCheck(check)}`);
  }

  // ── the head ──

  /** The edit with the mend it needs, when a rule's repair clears what it made. A mend that fails is no reason
   *  to lose the edit: the save gate says what is wrong with it. */
  private mend(pre: ResolvedProject, after: ResolvedProject): Mended | null {
    try {
      return mendEdit(pre, after, this.open.opened);
    } catch (err) {
      console.error("[mend]", err);
      return null;
    }
  }

  /** `next` is made copy-on-write over the open document (`share`), so it shares every unchanged
   *  part with it and the save's diff passes over them (~2.6 s → ~0.1 ms). */
  private apply(view: View, next: ResolvedProject): void {
    view.session.move(next.doc, view);
    this.open.depth++;
  }

  /** Findings to leave as they are: with the last unsaved edit, since they were judged on the timeline it
   *  made and go when it goes; at once when everything is saved. */
  private dismiss(projectId: string, found: IgnoreEntry[]): void {
    const rev = this.unsaved.at(-1);
    if (rev) rev.dismissed.push(...found);
    else for (const k of found) addIgnore(projectId, k);
  }

  // ── saves ──

  private queueSave(view: View, op: OpLabel, ticket: string, oldFindingsOk = false, ids: string[] = []): Revision {
    const { doc, seq } = view.session;
    const rev: Revision = { op, seq, doc: this.o.saver.prepare(doc), view, ticket, rows: [], dismissed: [], oldFindingsOk, lost: false, ids };
    this.unsaved.push(rev);
    this.saving ??= this.saveAll().finally(() => {
      this.saving = null;
    });
    return rev;
  }

  /** Save what waits until nothing does, each time all there is. */
  private async saveAll(): Promise<void> {
    await Promise.resolve(); // not within the edit that queued it
    while (this.unsaved.length > 0) {
      const batch = [...this.unsaved];
      const at = this.open; // stands for as long as anything is unsaved: `swap` waits
      try {
        const going = batch.flatMap((e) => e.ids.map((id) => ({ id, op: e.op, hash: hashDoc(e.doc) })));
        if (going.length > 0) await at.ledger.saving(going, at.saved.headRef);
        const r = await this.o.saver.save(at.session.projectId, at.saved, batch);
        at.saved = r.cursor;
        const kept = this.unsaved.splice(0, r.saved), ids = kept.flatMap((e) => e.ids);
        if (r.saved > 0) at.ledger.saved(kept.flatMap((e) => e.ids.map((id) => ({ id, op: e.op }))), r.cursor.headRef, hashDoc(r.cursor.doc));
        this.quietly("dismissals", () => { for (const k of kept.flatMap((e) => e.dismissed)) addIgnore(at.session.projectId, k); });
        if (r.saved > 0) this.o.tell("settled", { seq: batch[r.saved - 1].seq, ok: true, ...(ids.length > 0 ? { ids } : {}) });
        if (r.refused) {
          const { edit } = r.refused, said = r.refused.text(this.unsaved.length);
          this.undoUnsaved(at, edit, said, "no");
          for (const id of batch.find((e) => e === edit)?.ids ?? []) at.ledger.refused(id, { how: "lost", ...said });
        }
      } catch (err) {
        const said = err instanceof SaveFailed ? err.said : { error: `save to Descript failed (${String((err as Error).message)}) — timeline reverted to the last saved state` };
        this.undoUnsaved(at, batch[batch.length - 1], said, "unknown");
        if (err instanceof SaveFailed && err.staleBase) this.o.onStaleBase();
      }
    }
  }

  /** Back to what the backend holds, and say so. Undoing is enough: that document was saved, and the next
   *  edit's is checked in its turn. */
  private undoUnsaved(at: Opening, culprit: Pick<ToSave, "op" | "seq">, said: Said, landed: "no" | "unknown"): void {
    const lost = this.unsaved;
    this.unsaved = [];
    this.failures++;
    at.depth = 0; // of a timeline that is no more
    at.session.move(at.saved.doc);
    const rows = lost.some((r) => r.ids.length > 0) ? readResolved(at.session.projectId) : [];
    this.quietly("the undone edits' History rows", () => removeActions(at.session.projectId, lost.flatMap((r) => r.rows)));
    at.ledger.undone(lost.flatMap((r) => r.ids), landed === "no" ? { landed } : { landed, was: (id) => {
      const rev = lost.find((r) => r.ids.includes(id));
      return { rows: rows.filter((e) => e.id && rev?.ids[0] === id && rev.rows.includes(e.id)), like: rev ? contentHash(rev.doc) : "" };
    } });
    for (const r of lost) {
      r.lost = true;
      this.report(r.ticket, { ok: false, op: r.op, ...said });
    }
    this.latest = { ok: false, op: culprit.op, ...said };
    this.o.tell("persist-failed", { ...at.session.head(), failedSeq: culprit.seq, ...said, avail: this.avail() });
  }

  /** Write a state file beside a save: a disk that refuses it must not stop the save, or the undoing. */
  private quietly(what: string, write: () => void): void {
    try {
      write();
    } catch (err) {
      console.error(`[state] ${what} could not be written:`, err);
    }
  }

  private report(ticket: string, last: LastWrite): void {
    this.latest = last;
    this.noteOutcome(ticket, last);
  }

  /** Nothing is noted of a write too long ago to be kept (KEPT_OUTCOMES), or forgotten: its caller is answered all the same. */
  private noteOutcome(ticket: string, last: LastWrite): void {
    const o = this.outcomes.get(ticket);
    if (o) o.last = last;
  }
}

export const MOVED = "head moved";

/** A write after its turn. `rev` only when it changed the document, `write` only when that leaves a row. */
interface Made {
  op: OpLabel;
  view: View;
  outcome: Outcome;
  write?: RecordedWrite;
  /** all it did, one on another: a row is recorded from the part that is its own (`write.edits`) */
  steps?: AppliedWrite[];
  rev?: Revision;
  /** its History rows, once they are written */
  rows?: ActionEntry[];
  before?: ReturnType<Findings["cached"]>;
}

const NOTHING = "edit did not apply";
/** What an edit asks for, so that another under the same id is told apart. */
const nameOf = (w: WriteOrder, c: Command): string => createHash("sha1").update(JSON.stringify([w.request, c.base, c.does, c.undoes])).digest("hex");

const recorded = (p: WritePlan, w: Pick<RecordedWrite, "pre" | "after" | "comp">): RecordedWrite => ({
  ...w,
  op: p.op,
  at: new Date().toISOString(),
  edits: p.rowEdits,
  spread: p.spread,
  reversed: p.reversed,
  via: p.via,
  rows: p.rows,
  parts: p.parts,
});
