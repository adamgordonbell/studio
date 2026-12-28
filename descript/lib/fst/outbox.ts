/**
 * outbox.ts — the edits made in a page that Descript does not have yet: kept in the browser, sent one after the
 * other, and gone from here only when they are saved.
 *
 * In: edits as they are made, what the server answers, and what the page hears of saves and of the line. Out:
 * posts, events for the page's sync state (page-sync.ts), and what the badge says. Owns the list of kept edits,
 * which of them the server has made, and when to try again. Must not know the DOM, the network, IndexedDB, or
 * what a document is (`D`) or an edit does (`E`): client/kept-edits.ts gives it those, and a node test others.
 *
 * There is no other way for an edit when there is no connection: each is applied, kept, sent and confirmed
 * alike, and a line that is down is a long wait. An edit goes out under its id with the name of the document it
 * was made on; whether it was made before, and where it goes when somebody else has been there, is for the
 * server to say (cli/fst/command-ledger.ts, lib/fst/commands/place.ts). So sending it again is always safe, and
 * is how the page asks what became of it.
 */
import type { Command, Deed } from "./commands/command.js";
import { shown, whyNotNow, type PageSync, type SyncEvent, type Touched } from "./page-sync.js";
import type { ApiErrorBody, EditConfirmed, Refusal } from "./routes.js";
import type { WriteName } from "./write-request.js";

/** For the person: what the edit was and where, in the words of the page. */
export interface Says { what: string; comp: string; at?: number }

/** An edit as it is stored: plain data. */
export interface Kept<E> {
  id: string;
  page: string;
  n: number;
  /** the tab that sends it */
  tab: string;
  /** its place among those of this browser */
  order: number;
  project: string;
  op: WriteName;
  /** how it is made again on the document it was made on */
  edit: E;
  body: Record<string, unknown>;
  touched: Touched;
  /** the hash of the document it was made on, and of what it left */
  base: string;
  left: string;
  does?: Deed;
  needs: string[];
  undoes?: string;
  says: Says;
  when: number;
  /** it has gone out at least once: the server may have made it */
  sent: boolean;
  /** it cannot be made, and waits for somebody to look */
  held?: { how: Exclude<Refusal, "again">; error: string; why?: string };
}

/** A post that failed: `status` and the server's own words when it answered at all. */
export interface PostFailed { status?: number; payload?: Partial<ApiErrorBody>; message: string }

export interface OutboxDeps<D extends object, E> {
  page: () => PageSync<D>;
  dispatch: (e: SyncEvent<D>) => void;
  /** The edit made on a document. `left`: a document by its hash, when the page still has it. Throws. */
  make: (doc: D, edit: E, left: (hash: string) => D | undefined) => D;
  hash: (doc: D) => Promise<string>;
  /** the edit by its tape, when it has one */
  capture: (doc: D, edit: E, made: { page: string; n: number }, before: readonly Command[]) => Command | null;
  keep: { put: (e: Kept<E>) => Promise<void>; drop: (ids: string[]) => Promise<void> };
  /** Rejects with a `PostFailed`. */
  post: (e: Kept<E>, body: Record<string, unknown>) => Promise<EditConfirmed>;
  /** run it later; call what comes back to not */
  later: (ms: number, run: () => void) => () => void;
  now: () => number;
  /** Does the server answer? Asked when nothing waits to be sent, which would show it. */
  probe?: () => Promise<boolean>;
  /** something the badge shows is another now */
  changed: () => void;
  /** a number for the sync state, which no other write of the page has */
  newId: () => number;
  pageId: string;
  tab: string;
}

/** What came between the page and Descript, null when nothing did: the server does not answer, or it does and
 *  cannot save. */
export interface Line { up: boolean; why: string | null }

export interface NewEdit<D, E> { id: number; project: string; op: WriteName; edit: E; body: Record<string, unknown>; touched: Touched; doc: D; on: D; says: Says; undoes?: string }

interface Live<E> {
  kept: Kept<E>;
  /** hashed, captured and stored */
  ready: Promise<void>;
  /** its number in the sync state, while it is laid there */
  laid: number | null;
  flying: boolean;
  /** the server has made it, and it is not saved yet: since when */
  made: number | null;
  /** heard to be saved before its own answer came, which the sync state still waits for */
  saved: boolean;
}

/** Seconds until the next try, by how many have failed. */
const WAITS = [2, 4, 8, 15, 30];
/** An edit made and not heard of as saved for so long is asked after. */
const ASK_AFTER_MS = 60_000;

export class Outbox<D extends object, E> {
  private list: Live<E>[] = [];
  private tail: Promise<void> = Promise.resolve();
  private n = 0;
  private order = 0;
  private line: Line = { up: true, why: null };
  private failed = 0;
  private notBefore = 0;
  private timer: (() => void) | null = null;
  private asking: (() => void) | null = null;
  private loaded = false;
  /** the browser would not store them: they are gone with the tab */
  unstored = false;

  /** every number of ours the sync state was given */
  private readonly numbers = new Set<number>();

  /** the documents the kept edits were made on and left, by hash */
  private readonly docs = new Map<string, D>();

  constructor(private readonly o: OutboxDeps<D, E>) {}

  // ── what others may read ──

  get kept(): readonly Kept<E>[] {
    return this.list.map((l) => l.kept);
  }
  get state(): Line {
    return this.line;
  }
  get waiting(): Kept<E>[] {
    return this.kept.filter((k) => !k.held);
  }
  get heldBack(): Kept<E>[] {
    return this.kept.filter((k) => k.held);
  }
  /** Those that go with it when it is dropped: made on top of it, and held for that. */
  on(id: string): Kept<E>[] {
    const out = new Set([id]);
    for (const k of this.kept) if (k.needs.some((n) => out.has(n))) out.add(k.id);
    return this.kept.filter((k) => k.id !== id && out.has(k.id));
  }
  /** A document one of the kept edits was made on, or left. */
  docOf(hash: string): D | undefined {
    const { page } = this, held = "base" in page ? page.base : null;
    return held?.hash === hash ? held.doc : this.docs.get(hash);
  }
  private get page(): PageSync<D> {
    return this.o.page();
  }
  /** Every edit so far is hashed and stored. */
  async stored(): Promise<void> {
    await this.tail;
  }
  /** The newest edit of the page that is not saved and not taken back; `sent`: the server may have it. */
  last(project: string): { id: string; laid: number | null; sent: boolean; base: string } | null {
    const stack: Live<E>[] = [];
    for (const l of this.list) {
      if (l.kept.held || l.kept.project !== project) continue;
      if (l.kept.op !== "undo") stack.push(l);
      else if (l.kept.undoes !== undefined) stack.splice(stack.findIndex((s) => s.kept.id === l.kept.undoes) >>> 0, 1);
      else stack.length = 0; // it took back what was there before them all, or the newest: nothing here says which
    }
    const top = stack.at(-1);
    return top ? { id: top.kept.id, laid: top.laid, sent: top.kept.sent || top.flying, base: top.kept.base } : null;
  }

  // ── edits ──

  /** An edit is made: shown at once, kept, and sent in its turn. */
  add(e: NewEdit<D, E>): string {
    const made = { page: this.o.pageId, n: ++this.n }, id = `${made.page}:${made.n}`;
    const kept: Kept<E> = {
      id, ...made, tab: this.o.tab, order: ++this.order, project: e.project, op: e.op, edit: e.edit, body: e.body, touched: e.touched,
      base: "", left: "", needs: e.undoes === undefined ? [] : [e.undoes], ...(e.undoes === undefined ? {} : { undoes: e.undoes }), says: e.says, when: this.o.now(), sent: false,
    };
    const live: Live<E> = { kept, ready: Promise.resolve(), laid: e.id, flying: false, made: null, saved: false };
    this.list.push(live);
    this.numbers.add(e.id);
    this.tail = live.ready = this.tail.then(() => this.prepare(live, e.on, e.doc));
    this.o.dispatch({ ev: "edit", write: { id: e.id, op: e.op, touched: e.touched, doc: e.doc, kept: true } });
    this.o.changed();
    return id;
  }

  private async prepare(l: Live<E>, on: D, doc: D): Promise<void> {
    const { kept } = l;
    await new Promise<void>((go) => void this.o.later(0, go)); // it is painted first
    [kept.base, kept.left] = await Promise.all([this.o.hash(on), this.o.hash(doc)]);
    this.docs.set(kept.base, on).set(kept.left, doc);
    if (kept.undoes === undefined) {
      const before = this.list.flatMap((x): Command[] => (x !== l && x.kept.order < kept.order && x.kept.does && !x.kept.held && x.kept.project === kept.project ? [{ id: x.kept.id, page: x.kept.page, n: x.kept.n, needs: x.kept.needs, does: x.kept.does }] : []));
      const c = this.o.capture(on, kept.edit, kept, before);
      if (c) { kept.does = c.does; kept.needs = c.needs; }
    }
    if (this.list.includes(l)) await this.store(l);
  }
  private async store(l: Live<E>): Promise<void> {
    try {
      await this.o.keep.put(l.kept);
    } catch {
      this.unstored = true;
      this.o.changed();
    }
  }

  /** The newest edit, never sent, is taken off again. */
  takeOff(id: string): Kept<E> | null {
    const l = this.list.find((x) => x.kept.id === id);
    if (!l || l.kept.sent || l.flying || l.laid === null) return null;
    this.remove([id]);
    this.o.dispatch({ ev: "take-off", id: l.laid });
    return l.kept;
  }

  /** The person gives an edit up, and those made on top of it. */
  drop(id: string): void {
    const ids = [id, ...this.on(id).map((k) => k.id)], laid = this.list.some((l) => l.laid !== null && ids.includes(l.kept.id));
    this.remove(ids);
    if (laid) this.startOver();
  }

  private remove(ids: string[]): void {
    this.list = this.list.filter((l) => !ids.includes(l.kept.id));
    const named = new Set(this.list.flatMap((l) => [l.kept.base, l.kept.left]));
    for (const h of this.docs.keys()) if (!named.has(h)) this.docs.delete(h);
    const after = this.tail; // one that is still being stored is dropped after that
    void after.then(() => this.o.keep.drop(ids)).catch(() => {});
    this.o.changed();
  }

  // ── the line ──

  /** The sync state wants this write sent. False: it is none of ours. */
  send(laid: number): boolean {
    const l = this.list.find((x) => x.laid === laid);
    if (l) void this.go(l);
    // answered while it stood behind another, or dropped: there is nothing left to send
    else if (this.numbers.has(laid)) this.o.later(0, () => this.o.dispatch({ ev: "made", id: laid, seq: -1, hash: "", ours: "", moved: true }));
    return l !== undefined || this.numbers.has(laid);
  }

  private async go(l: Live<E>): Promise<void> {
    if (l.flying) return;
    if (!this.line.up && this.o.now() < this.notBefore) return this.wake();
    l.flying = true;
    await l.ready;
    if (!l.kept.sent) {
      l.kept.sent = true; // on record before it goes: an edit that may be there is never taken off as if it were not
      await this.store(l);
    }
    if (!this.list.includes(l) || l.laid === null) { l.flying = false; return; }
    const { kept } = l, { laid } = l;
    const earlier = this.list.filter((x) => x.kept.order < kept.order && x.kept.project === kept.project && !x.kept.held).at(-1);
    const known = new Set(this.list.map((x) => x.kept.id));
    try {
      const r = await this.o.post(kept, {
        ...kept.body, projectId: kept.project, id: kept.id, base: kept.base, left: kept.left, needs: kept.needs.filter((id) => known.has(id)),
        ...(kept.does ? { does: kept.does } : {}), ...(kept.undoes === undefined ? {} : { undoes: kept.undoes }), ...(earlier ? { after: earlier.kept.id } : {}),
      });
      l.flying = false;
      this.up();
      // laid afresh meanwhile: the sync state waits for it under the new number, and it is asked after again
      if (l.laid !== null && l.laid !== laid) return void this.go(l);
      if (r.saved || l.saved) this.remove([kept.id]);
      else { l.made = this.o.now(); this.askLater(); }
      if (l.laid === laid) { l.laid = null; this.o.dispatch({ ev: "made", id: laid, seq: r.seq, hash: r.hash, ours: kept.left, mended: !!r.mended, moved: !!r.moved || (kept.undoes !== undefined && r.hash !== kept.left) }); }
    } catch (err) {
      l.flying = false;
      this.refused(l, laid, err as PostFailed);
    }
    this.o.changed();
  }

  private refused(l: Live<E>, was: number, err: PostFailed): void {
    const laid = l.laid ?? was;
    const { kept } = l, { status, payload = {} } = err, { error } = payload;
    const said = status !== undefined && error !== undefined;
    // it waits for one the server never took down, because it could not read it: that one will not come
    const inVain = payload.fate === "again" && this.list.some((x) => kept.needs.includes(x.kept.id) && x.kept.held);
    const final = payload.fate !== undefined && payload.fate !== "again" ? payload.fate : inVain || (said && (status === 400 || status === 404)) ? "conflict" : null;
    if (final) {
      this.up();
      const target = kept.undoes === undefined ? undefined : this.list.find((x) => x.kept.id === kept.undoes);
      if (target?.kept.held && target.kept.held.how !== "unsure") this.remove([kept.id, target.kept.id]); // an edit that could not be made, taken back: nothing is left to ask
      else {
        kept.held = { how: final, error: error ?? "", ...(payload.why === undefined ? {} : { why: payload.why }) };
        void this.store(l);
      }
      l.laid = null;
      this.o.dispatch({ ev: "refused", id: laid, why: "held", text: error ?? "", ...headOf(payload) });
    } else if (payload.fate === "again" || status === 421) {
      this.up();
      this.startOver();
    } else {
      this.down(said ? error : NO_ANSWER);
      this.o.dispatch({ ev: "refused", id: laid, why: "wait", text: err.message });
    }
  }

  /** Lay every edit that is not saved on the server's document afresh, and send each again. */
  startOver(): void {
    for (const l of this.list) { l.laid = null; l.made = null; }
    this.o.dispatch({ ev: "start-over" });
  }

  /** The page holds the server's document, or as much of it as it can have: the edits that are not in the sync
   *  state go there, in order. One made on this document is shown; any other the server has to place. */
  replay(): void {
    const page = this.o.page();
    if (!this.loaded || (page.at !== "level" && page.at !== "behind") || !page.base || page.asks.length > 0 || whyNotNow(page, true) !== null) return;
    if (this.list.some((l) => l.laid === null && l.kept.left === "")) { // made a moment ago, and not hashed yet
      void this.tail.then(() => this.replay());
      return;
    }
    const all = this.list.filter((l) => l.laid === null && l.made === null && !l.kept.held && l.kept.project === page.project);
    if (all.length === 0) return;
    this.docs.set(page.base.hash, page.base.doc);
    const inIt = all.map((l) => l.kept.left).lastIndexOf(page.base.hash);
    let at: { doc: D; hash: string } | null = page.base;
    for (const [i, l] of all.entries()) {
      const { kept } = l;
      let doc: D | null = null;
      if (i > inIt && at?.hash === kept.base) {
        try {
          doc = this.o.make(at.doc, kept.edit, (h) => this.docs.get(h));
        } catch { /* made by an older page, perhaps: the server places it */ }
      }
      if (i > inIt) at = doc && { doc, hash: kept.left };
      if (doc) this.docs.set(kept.left, doc);
      const now = shown(this.o.page());
      if (!now) return;
      l.laid = this.o.newId();
      this.numbers.add(l.laid);
      this.o.dispatch({ ev: "edit", write: { id: l.laid, op: kept.op, touched: kept.touched, doc: doc ?? now, kept: true, ...(doc ? {} : { apart: true }) } });
    }
    this.o.changed();
  }

  /** The sync state let go of these writes: they are laid again when there is a document to lay them on. */
  letGo(ids: readonly number[]): number[] {
    return ids.filter((id) => {
      const l = this.list.find((x) => x.laid === id);
      if (l) l.laid = null;
      return !l;
    });
  }

  // ── what the page hears ──

  /** What the browser had kept from before. */
  load(from: readonly Kept<E>[]): void {
    this.list = [...from.map((kept): Live<E> => ({ kept, ready: Promise.resolve(), laid: null, flying: false, made: null, saved: false })), ...this.list].sort((a, b) => a.kept.order - b.kept.order);
    this.order = Math.max(this.order, ...from.map((k) => k.order));
    this.loaded = true;
    this.o.changed();
    this.replay();
  }

  /** The stream is up, perhaps after news was missed. */
  connected(health: { ok?: boolean; reason?: string } | null | undefined): void {
    if (health?.ok === false) { this.down(health.reason ?? "Descript cannot be reached"); return; }
    this.up();
    if (this.list.some((l) => l.made !== null)) this.startOver();
    else this.poke();
  }
  /** The stream broke, or the document did not come. */
  cut(): void {
    if (this.line.up || this.timer === null) this.down(this.line.why ?? NO_ANSWER);
  }
  health(h: { ok?: boolean; reason?: string }): void {
    if (h.ok === false) this.down(h.reason ?? "Descript cannot be reached");
    else this.up();
  }
  saved(ids: readonly string[]): void {
    this.up();
    const ours = this.list.flatMap((l) => {
      if (!ids.includes(l.kept.id)) return [];
      if (l.laid === null) return [l.kept.id];
      l.saved = true;
      return [];
    });
    if (ours.length > 0) this.remove(ours);
  }
  /** A save failed, and the server took back everything not saved: ours come again. */
  notSaved(why: string): void {
    if (this.list.length === 0) return;
    this.down(why);
    this.startOver();
  }

  /** The server answered something else. */
  alive(): void {
    if (this.line.why === NO_ANSWER) this.up();
  }

  private up(): void {
    const was = this.line.up;
    this.line = { up: true, why: null };
    this.failed = 0;
    this.timer?.();
    this.timer = null;
    if (was) return;
    this.o.later(0, () => this.poke()); // what waited for the line has nobody else to send it
    this.o.changed();
  }
  private down(why: string): void {
    this.line = { up: false, why };
    const wait = WAITS[Math.min(this.failed++, WAITS.length - 1)] * 1000;
    this.notBefore = this.o.now() + wait;
    this.o.dispatch({ ev: "cut-off", text: `not made: ${why}. This one needs the server, and nothing was changed` });
    this.timer?.();
    this.timer = null;
    this.wake();
    this.o.changed();
  }
  private wake(): void {
    this.timer ??= this.o.later(Math.max(0, this.notBefore - this.o.now()), () => {
      this.timer = null;
      this.poke();
    });
  }
  /** Try again now. */
  poke(): void {
    const page = this.o.page();
    this.notBefore = 0;
    if (page.at === "behind" && page.fetch === "failed") this.o.dispatch({ ev: "refetch" });
    else if (page.at === "ahead") this.o.dispatch({ ev: "resend" });
    else this.replay();
    if (this.line.why === NO_ANSWER && this.page.at !== "ahead") void this.o.probe?.().then((ok) => (ok ? this.alive() : this.cut()));
  }
  /** `settled` can be missed: an edit made long ago is asked after. */
  private askLater(): void {
    this.asking ??= this.o.later(ASK_AFTER_MS, () => {
      this.asking = null;
      const oldest = Math.min(...this.list.flatMap((l) => l.made ?? []));
      if (oldest === Infinity) return;
      if (this.o.now() - oldest >= ASK_AFTER_MS && this.line.up) this.startOver();
      else this.askLater();
    });
  }
}

const NO_ANSWER = "the server does not answer";

function headOf({ projectId, seq, hash }: Partial<ApiErrorBody>): { head?: { projectId: string; seq: number; hash: string } } {
  return projectId !== undefined && seq !== undefined && hash !== undefined ? { head: { projectId, seq, hash } } : {};
}
