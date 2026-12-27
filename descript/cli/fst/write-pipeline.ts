/**
 * write-pipeline.ts — every change to the open document: the edits, their saves, their undoing when a save
 * fails, and the loading of another document.
 *
 * In: a write and the composition it was made in, or a document to open. Out: when it is applied, whether
 * it was made, whether it was saved. Owns the open session, the line the writes stand in, the edits not
 * yet saved, where the backend stands, what became of each write, and the undo snapshots; nothing else
 * moves the head. Must not know HTTP, how a save is made (`Saver`) or how a finding is found (`Findings`).
 *
 * A write is applied in its turn, in memory, and answered; its save goes out behind it, with whatever else
 * waits by then. A save that fails undoes every edit not saved: they were made on top of each other.
 */
import type { Broadcast } from "./tabs.js";
import { SaveFailed, type Cursor, type Said, type Saver, type ToSave } from "./saver.js";
import type { LintPlane } from "./lint-plane.js";
import type { Place, Session, View } from "./session.js";
import type { Watcher } from "./shadow.js";
import { availOf } from "../../lib/fst/avail.js";
import { didOf } from "../../lib/fst/did.js";
import { addIgnore, readIgnores, type IgnoreEntry } from "../../lib/fst/ignores.js";
import { addResolved, newActionId, readResolved, removeActions, reversalOf as reversedBy, staleHeadRefusal, type ActionEntry } from "../../lib/fst/resolved.js";
import { noWayBack, notHeld } from "../../lib/fst/recorded-row.js";
import type { RefusedReply } from "../../lib/fst/refusal.js";
import { UNDONE } from "../../lib/receipt.js";
import type { EditAvail, LastWrite } from "../../lib/fst/routes.js";
import { describeSelfCheck, selfCheckRun } from "../../lib/fst/run-check.js";
import { WriteChain } from "../../lib/fst/write-chain.js";
import { NotPlanned, planWrite, slowInputOf, type PlanInputs, type SlowInputs, type WritePlan } from "../../lib/fst/write-plan.js";
import { rowsForWrite, rowsOfSpans, type RecordedWrite } from "../../lib/fst/write-record.js";
import type { Issue } from "../../lib/lint/types.js";
import { opLabel, reversalOf, type OpLabel, type WriteRequest } from "../../lib/fst/write-request.js";
import { applyEdits } from "../../lib/store/apply-edits.js";
import type { Edit } from "../../lib/store/types.js";
import { mendEdit, type Mended } from "../../lib/mend.js";
import type { DescriptDocument, ResolvedProject } from "../../lib/types.js";
import { dropOldest } from "../../lib/maps.js";

/** What the pipeline asks of the lint (cli/fst/lint-plane.ts). */
export type Findings = Pick<LintPlane, "found" | "cached" | "mix" | "tiles">;

export interface WriteOrder {
  request: WriteRequest;
  place: Place;
  /** the composition the body named; its rows are listed under it */
  comp?: string;
  /** the head the client applied the edit to itself: made on another, it is refused */
  baseSeq?: number;
  /** one of a batch: no finding diff and no relint after it */
  defer?: boolean;
}

/** What became of a write once its turn came. `hash`: the document's, for a write that named the head it was
 *  made on; working it out takes a while, and nobody else compares it. */
export type Outcome =
  | { did: true; op: OpLabel; seq: number; hash?: string; undo: number; mended?: string[] }
  /** nothing changed: another write got in first (`conflict`), or it could not be made */
  | { did: false; conflict: boolean; error: string; seq: number; hash?: string };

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
}

/** One opening of a project, with everything that is about it alone. A load starts another. */
interface Opening {
  session: Session;
  /** as it was opened: what the save gate holds a save to (cli/fst-save-check.ts) */
  opened: DescriptDocument;
  /** what the backend holds of it */
  saved: Cursor;
  /** The documents before each write. Only for undoing a write from before the log recorded what a write
   *  did, and only in this opening: the durable record is the log. */
  snapshots: DescriptDocument[];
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
    },
  ) {
    this.open = opening(first);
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

  /** How many snapshots an undo has. */
  get undoDepth(): number {
    return this.open.snapshots.length;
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
    const refuse = (error: string, more = {}) => ({ refused: { status: 409, body: { error, ...more } } });
    const { block } = w.place.view.gate;
    if (block) return refuse(`${block.message.split("\n")[0]} Edits are refused until the project is reloaded with the stored text explained (or the server started with --no-return-gate).`);
    if (w.place.problem) return refuse(w.place.problem);
    // An undo picks its row from the log, which has the other writer's rows, and reverses it in our document,
    // which has not their edits. A forward edit reads no log.
    const reversal = reversalOf(w.request);
    const stale = reversal && staleHeadRefusal(reversal, this.o.diverged());
    if (stale) return refuse(stale, s.head());
    if (w.baseSeq !== undefined && w.baseSeq !== s.seq) return refuse(MOVED, { ...s.head(), baseSeq: w.baseSeq });

    const ticket = `w${++this.tickets}`;
    const op = opLabel(w.request);
    const turn = this.line.enter();
    const applied = this.take(w, { ticket, op, session: s, failures: this.failures, turn, queued: Date.now() });
    this.front = applied;
    this.outcomes.set(ticket, { applied, last: null });
    dropOldest(this.outcomes, KEPT_OUTCOMES);
    return { ticket, op, applied };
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
      this.open = opening(await load(this.session));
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

  // ── one write's turn ──

  private take(w: WriteOrder, at: { ticket: string; op: OpLabel; session: Session; failures: number; turn: ReturnType<WriteChain["enter"]>; queued: number }): Promise<Outcome> {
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
    if (!this.o.watcher || !write || !rev || rev.lost) return;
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
  private async make(w: WriteOrder, at: { ticket: string; op: OpLabel; session: Session; failures: number }): Promise<Made> {
    // Bound once: the document the write is made on, whatever is opened later.
    const s = this.session;
    const hash = () => (w.baseSeq === undefined ? undefined : s.hash());
    let view = w.place.view;
    let op = at.op;
    let last: LastWrite;
    let made: Pick<Made, "write" | "edits" | "rev" | "before"> = {};
    let did = false;
    let mended: string[] | undefined;
    if (w.baseSeq !== undefined && w.baseSeq !== s.seq) {
      this.noteOutcome(at.ticket, { ok: false, op, error: MOVED });
      return { op, view, outcome: { did: false, conflict: true, error: MOVED, seq: s.seq, hash: hash() } };
    }
    try {
      this.admit(s, at);
      if (s !== at.session) view = s.at(w.comp).view;
      const inputs = await this.slowInputs(w.request, view);
      this.admit(s, at); // a save can have failed while they were worked out
      const plan = planWrite(w.request, {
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
      did = "snapshot" in plan ? this.restoreSnapshot(view) : plan.did;
      if (!("snapshot" in plan)) {
        if (did) {
          const after = applyEdits(pre, plan.edits, { share: true });
          const mend = plan.mends ? null : this.mend(pre, after);
          this.apply(view, mend?.project ?? after);
          mended = mend?.mended ?? plan.stats.mended;
          made = { before, write: { ...recorded(plan, { pre, after: view.project, comp: w.comp }), ...(mended ? { mended } : {}) }, edits: [...plan.edits, ...(mend?.edits ?? [])] };
        }
      }
      if (did) made.rev = this.queueSave(view, op, at.ticket, "mends" in plan);
      if (!("snapshot" in plan)) this.dismiss(s.projectId, plan.dismiss);
      last = { ok: true, op, did, seq: s.seq, ...("snapshot" in plan ? {} : plan.stats), ...(mended ? { mended } : {}), undo: this.undoDepth };
    } catch (err) {
      did = false;
      if (err instanceof NotPlanned) op = err.op;
      last = { ok: false, op, error: String((err as Error).message) };
      console.error(`[edit] ${op}`, err);
    }
    this.report(at.ticket, last);
    if (did && this.o.watched()) this.o.tell("applied", { ...s.head(), op, stackDepths: { undo: this.undoDepth }, lastWrite: last });
    const outcome: Outcome = did
      ? { did, op, seq: s.seq, hash: hash(), undo: this.undoDepth, ...(mended ? { mended } : {}) }
      : { did: false, conflict: false, error: last.error ?? "edit did not apply", seq: s.seq, hash: hash() };
    return { op, view, outcome, ...made };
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
    if (slow === "mix") return { mix: await this.o.findings.mix(view) };
    return {};
  }

  /** What follows the answer, before the next write's turn: its rows, then the relint. The rows come first:
   *  they are the only record of the write, and a lint can be worked out again. */
  private async after(w: WriteOrder, made: Made): Promise<void> {
    const { op, view, write, edits = [], rev, before } = made;
    if (!rev) return;
    let relinted = false;
    try {
      // Only a forward write's rows read the findings after it. That lint failing is not the rows' failure:
      // the write is then one that resolved nothing.
      let after: Issue[] | undefined;
      if (write && before && !write.reversed) {
        try {
          after = (await this.o.findings.found(view)).issues;
          relinted = true;
        } catch (err) {
          console.error(`[relint] ${op}:`, err);
        }
      }
      if (write && !rev.lost) {
        const rows = rowsForWrite(write, before && after ? { before, after } : undefined);
        // One write can leave several rows. They are one run: neighbours in time are not, and an undo of
        // "the last run" took back the edit before it too.
        const run = write.reversed || rows.length === 0 ? undefined : newActionId();
        if (run) for (const r of rows) r.runStamp = { id: run };
        this.record(view, rev, rows, write.reversed);
        made.rows = rows;
        const last = this.outcomes.get(rev.ticket)?.last;
        if (last?.ok) {
          if (run) last.run = run;
          if (w.request.kind === "silence-fillers" && last.fillers) {
            const ids = rowsOfSpans(write.pre, w.request.spans, rows);
            last.fillers = last.fillers.map((f, i) => (f.left === undefined ? { row: ids[i] } : f));
          }
          const noUndo = write.reversed ? UNDONE : noWayBack(rows);
          const did = didOf({ ...write, edits });
          last.receipt = { did: { ...did, also: [...did.also, ...(write.mended ?? [])] }, left: notHeld(edits, { lanes: rows.flatMap((r) => r.applied ?? []), by: reversedBy(rows[0]) }), ...(noUndo ? { noUndo } : {}) };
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

  /** One undo step. `next` is made copy-on-write over the open document (`share`), so it shares every unchanged
   *  part with it and the save's diff passes over them (~2.6 s → ~0.1 ms). */
  private apply(view: View, next: ResolvedProject): void {
    const before = view.session.doc;
    view.session.move(next.doc, view);
    this.open.snapshots.push(before);
  }

  private restoreSnapshot(view: View): boolean {
    const before = this.open.snapshots.pop();
    if (before) view.session.move(before, view);
    return before !== undefined;
  }

  /** Findings to leave as they are: with the last unsaved edit, since they were judged on the timeline it
   *  made and go when it goes; at once when everything is saved. */
  private dismiss(projectId: string, found: IgnoreEntry[]): void {
    const rev = this.unsaved.at(-1);
    if (rev) rev.dismissed.push(...found);
    else for (const k of found) addIgnore(projectId, k);
  }

  // ── saves ──

  private queueSave(view: View, op: OpLabel, ticket: string, oldFindingsOk = false): Revision {
    const { doc, seq } = view.session;
    const rev: Revision = { op, seq, doc: this.o.saver.prepare(doc), view, ticket, rows: [], dismissed: [], oldFindingsOk, lost: false };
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
        const r = await this.o.saver.save(at.session.projectId, at.saved, batch);
        at.saved = r.cursor;
        const kept = this.unsaved.splice(0, r.saved);
        this.quietly("dismissals", () => { for (const k of kept.flatMap((e) => e.dismissed)) addIgnore(at.session.projectId, k); });
        if (r.saved > 0) this.o.tell("settled", { seq: batch[r.saved - 1].seq, ok: true });
        if (r.refused) this.undoUnsaved(at, r.refused.edit, r.refused.text(this.unsaved.length));
      } catch (err) {
        const said = err instanceof SaveFailed ? err.said : { error: `save to Descript failed (${String((err as Error).message)}) — timeline reverted to the last saved state` };
        this.undoUnsaved(at, batch[batch.length - 1], said);
        if (err instanceof SaveFailed && err.staleBase) this.o.onStaleBase();
      }
    }
  }

  /** Back to what the backend holds, and say so. Undoing is enough: that document was saved, and the next
   *  edit's is checked in its turn. */
  private undoUnsaved(at: Opening, culprit: Pick<ToSave, "op" | "seq">, said: Said): void {
    const lost = this.unsaved;
    this.unsaved = [];
    this.failures++;
    at.snapshots = []; // of a timeline that is no more
    at.session.move(at.saved.doc);
    this.quietly("the undone edits' History rows", () => removeActions(at.session.projectId, lost.flatMap((r) => r.rows)));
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
  /** all it did: a row is recorded from the part that is its own (`write.edits`) */
  edits?: Edit[];
  rev?: Revision;
  /** its History rows, once they are written */
  rows?: ActionEntry[];
  before?: ReturnType<Findings["cached"]>;
}

const opening = ({ session, headRef, serverIndex }: { session: Session; headRef: string; serverIndex: number }): Opening => ({
  session,
  opened: session.doc,
  saved: { doc: session.doc, headRef, serverIndex },
  snapshots: [],
});

const recorded = (p: WritePlan, w: Pick<RecordedWrite, "pre" | "after" | "comp">): RecordedWrite => ({
  ...w,
  op: p.op,
  at: new Date().toISOString(),
  edits: p.rowEdits,
  spread: p.spread,
  reversed: p.reversed,
  via: p.via,
  rows: p.rows,
});
