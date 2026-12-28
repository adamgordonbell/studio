/**
 * outbox-harness.ts — a page that keeps its edits (lib/fst/outbox.ts) and the editor's own server
 * (cli/fst/write-pipeline.ts behind its routes), with a line between them that loses, doubles and delays
 * whatever it likes, a Descript that fails to save, and either end started again at any time.
 *
 * Nothing goes by a clock: each thing that waits is let on by a move, so a run is its seed.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { SaveFailed, type Cursor, type Saver } from "../cli/fst/saver.js";
import { headNumbers, hashDoc, Session } from "../cli/fst/session.js";
import { ledgerFile } from "../cli/fst/command-ledger.js";
import { WritePipeline } from "../cli/fst/write-pipeline.js";
import { writeRoutes } from "../cli/fst/write-routes.js";
import type { Exchange } from "../cli/fst/router.js";
import { applyEdits } from "../lib/store/apply-edits.js";
import type { Edit } from "../lib/store/types.js";
import { makeHere, tapeOf, type MadeHere } from "../lib/fst/made-here.js";
import { Outbox, type Kept, type PostFailed } from "../lib/fst/outbox.js";
import { shown, start, step, whyNotNow, type Effect, type PageSync, type SyncEvent } from "../lib/fst/page-sync.js";
import type { ApiErrorBody, EditConfirmed, EditPath, HeadRef } from "../lib/fst/routes.js";
import { WRITES } from "../lib/fst/write-path.js";
import type { WriteName, WriteRequest } from "../lib/fst/write-request.js";
import { resolveProject } from "../lib/doc-helpers.js";
import type { DescriptDocument, ResolvedProject } from "../lib/types.js";

export const PROJECT = "p";
type Doc = ResolvedProject;
type Page = PageSync<Doc>;

/** The next turn of the event loop. */
const turn = () => new Promise<void>((r) => void setImmediate(r));

/** Descript: one document, and a head that moves with each save. */
export class Remote {
  index = 0;
  constructor(public doc: DescriptDocument) {}
  get headRef(): string { return `r${this.index}`; }
  land(doc: DescriptDocument): void { this.doc = JSON.parse(JSON.stringify(doc)) as DescriptDocument; this.index++; }
}

/** What the next save comes to. `half`: it lands, and the answer is lost. */
export type SaveEnds = "saved" | "fails" | "half" | "refused";

export class Server {
  readonly pipeline: WritePipeline;
  readonly id = Math.random();
  private readonly numbers = headNumbers();
  readonly told: { event: string; data: Record<string, unknown> }[] = [];
  /** a save that waits for a move to end it */
  gate: ((ends: SaveEnds) => void) | null = null;
  gone = false;
  health: { ok: boolean; reason?: string } = { ok: true };
  private readonly routes: ReturnType<typeof writeRoutes>;

  constructor(readonly remote: Remote, private readonly fresh: (doc: DescriptDocument) => DescriptDocument = (d) => d) {
    const saver: Saver = {
      prepare: (doc) => doc,
      save: (_id, from, batch) =>
        new Promise((done, failed) => {
          this.gate = (ends) => {
            this.gate = null;
            if (this.gone) return;
            const last = batch[batch.length - 1];
            if (from.headRef !== remote.headRef) return failed(new SaveFailed({ error: "somebody else has saved" }, true));
            if (ends === "fails") return failed(new SaveFailed({ error: "no network" }));
            if (ends === "refused") {
              const n = batch.length - 1;
              if (n > 0) remote.land(batch[n - 1].doc);
              const cursor: Cursor = n > 0 ? { doc: batch[n - 1].doc, headRef: remote.headRef, serverIndex: 0 } : from;
              return done({ cursor, saved: n, refused: { edit: last, text: () => ({ error: "the save gate refuses it" }) } });
            }
            remote.land(last.doc);
            if (ends === "half") return failed(new SaveFailed({ error: "no answer from Descript" }));
            done({ cursor: { doc: last.doc, headRef: remote.headRef, serverIndex: 0 }, saved: batch.length });
          };
        }),
    };
    this.pipeline = new WritePipeline(this.loaded(), {
      saver,
      findings: { found: async () => ({ issues: [], notRun: [] }), cached: () => null, mix: async () => new Map() as never, tracks: async () => [], tiles: async () => ({}) },
      labelsFor: () => () => null,
      tell: (event, data) => void (this.gone || this.told.push({ event, data: data as Record<string, unknown> })),
      watched: () => true,
      diverged: () => false,
      onStaleBase: () => void this.told.push({ event: "head-moved", data: { ...this.head, source: "external" } }),
      ledgerFile,
    });
    this.routes = writeRoutes({ pipeline: this.pipeline, allowWrite: true, health: { check: () => {}, now: () => this.health } as never, tryCheck: () => {}, stopping: () => false });
  }
  private loaded() {
    const { remote } = this, doc = this.fresh(remote.doc), project = resolveProject(doc);
    const names = project.compositions.map((c) => c.composition.name ?? "");
    const session = new Session(doc, this.numbers(PROJECT), { projectId: PROJECT, name: PROJECT, compNames: names, srcNames: [], pcmByTrack: new Map(), warnings: [], opening: { name: names[0], project } });
    return { session, headRef: remote.headRef, serverIndex: 0 };
  }
  get head(): HeadRef { return this.pipeline.session.head(); }
  get project(): ResolvedProject { return this.pipeline.session.shown.view.project; }
  /** the open project is read again (the Reload of the page) */
  async reload(): Promise<void> {
    await this.pipeline.swap(async () => this.loaded());
    this.told.push({ event: "head-moved", data: { ...this.head } });
  }
  /** somebody at another page or the command line */
  async foreign(edits: Edit[]): Promise<void> {
    const { view } = this.pipeline.session.shown;
    await this.pipeline.applied();
    this.pipeline.writeNow(view, "cut", [edits], []);
    this.told.push({ event: "applied", data: { ...this.head } });
  }
  async post(route: EditPath, body: unknown): Promise<{ ok: EditConfirmed } | { status: number; payload: ApiErrorBody }> {
    return new Promise((answer) => {
      const res = new EventEmitter();
      const x = {
        res, body: async () => JSON.parse(JSON.stringify(body)) as object,
        sendError: (status: number, payload: ApiErrorBody) => { res.emit("close"); answer({ status, payload }); },
        send: (_t: string, text: string) => { res.emit("close"); answer({ ok: JSON.parse(text) as EditConfirmed }); },
      };
      void Promise.resolve(this.routes[route](x as unknown as Exchange)).catch((e: Error) => answer({ status: 500, payload: { error: e.message } }));
    });
  }
  /** Until nothing moves by itself. */
  async rest(): Promise<void> {
    for (let i = 0; i < 4; ) {
      await turn();
      i = this.pipeline.inflight === 0 && (this.gate !== null || !this.pipeline.isSaving) ? i + 1 : 0;
    }
  }
}

interface Post { path: EditPath; body: Record<string, unknown>; done: (r: EditConfirmed) => void; failed: (e: PostFailed) => void; answer?: Awaited<ReturnType<Server["post"]>>; given: boolean }

/** One browser tab. What it stores outlives it. */
export class Tab {
  page: Page = start(PROJECT);
  screen: Doc | null = null;
  readonly box: Outbox<Doc, MadeHere>;
  private timers: { at: number; run: () => void }[] = [];
  private fetches: number[] = [];
  private ids = 0;
  heard = 0;
  streamOf: Server | null = null;
  readonly heldTexts: string[] = [];
  private readonly docs = new Map<string, Promise<string>>();

  constructor(readonly world: World, pageId: string) {
    const later = (ms: number, run: () => void) => { const t = { at: world.now + ms, run }; this.timers.push(t); return () => { this.timers = this.timers.filter((x) => x !== t); }; };
    this.box = new Outbox<Doc, MadeHere>({
      page: () => this.page, dispatch: (e) => this.hear(e), make: makeHere, capture: tapeOf, later, now: () => world.now, changed: () => this.keepsCopy(), newId: () => ++this.ids, pageId, tab: "t",
      hash: async (d) => hashDoc(d.doc),
      keep: {
        put: async (e) => { if (!this.closed) world.store.set(e.id, JSON.stringify(e)); },
        drop: async (ids) => { if (!this.closed) for (const id of ids) world.store.delete(id); },
      },
      post: (e, body) => new Promise((done, failed) => {
        if (!world.up) return failed({ message: "no connection" });
        world.wire.push({ path: WRITES[e.op].path, body: JSON.parse(JSON.stringify({ ...body, maker: "editor" })) as Record<string, unknown>, done: (r) => this.closed || done(r), failed: (x) => this.closed || failed(x), given: false });
      }),
    });
  }
  closed = false;

  hear(e: SyncEvent<Doc>): void {
    if (this.closed) return;
    const { state, effects } = step(this.page, e);
    this.page = state;
    for (const f of effects) this.act(f);
    const now = shown(state);
    if (now !== null && this.screen !== now) throw new Error(`the screen is not what the state says, after ${e.ev}`);
    if (this.page.at === "level" || (this.page.at === "behind" && this.page.fetch === "failed")) this.box.replay();
  }
  private act(f: Effect<Doc>): void {
    if (f.do === "draw") this.screen = f.doc;
    else if (f.do === "send") this.box.send(f.id);
    else if (f.do === "fetch") this.fetches.push(f.n);
    else if (f.do === "dropped") this.box.letGo(f.ids);
    else if (f.do === "held") this.heldTexts.push(f.text);
    else if (f.do === "diverged") throw new Error(`the page and the server make something else of ${f.op}`);
  }
  /** an edit by the person at the page */
  edit(e: MadeHere, body: Record<string, unknown>, undoes?: string): string | null {
    const on = shown(this.page);
    if (!on || whyNotNow(this.page, true) !== null) return null;
    let doc: Doc;
    try { doc = makeHere(on, e, (h) => this.box.docOf(h)); } catch { return null; }
    const { op } = e as { op: WriteName };
    return this.box.add({ id: ++this.ids, project: PROJECT, op, edit: e, body, touched: null, doc, on, says: { what: op, comp: "" }, ...(undoes === undefined ? {} : { undoes }) });
  }
  /** ⌘Z with no plan from the server: the page's own last edit */
  undo(): "taken off" | "undone" | null {
    const last = this.box.last(PROJECT);
    if (!last) return null;
    if (!last.sent) return this.box.takeOff(last.id) ? "taken off" : null;
    return this.edit({ op: "undo", to: last.base }, {}, last.id) ? "undone" : null;
  }
  /** With no line, the browser keeps the document its first waiting edit was made on, or the one it shows. */
  private keepsCopy(): void {
    const first = this.box.waiting[0]?.base, { page } = this;
    if (this.box.state.up || this.closed) return;
    if (first) { const doc = this.box.docOf(first); if (doc) this.world.copy = { hash: first, doc: JSON.stringify(doc.doc) }; }
    else if (first === undefined && "base" in page && page.base) this.world.copy = { hash: page.base.hash, doc: JSON.stringify(page.base.doc.doc) };
  }
  fetchArrives(): boolean {
    const n = this.fetches.shift(), { server, up } = this.world;
    if (n === undefined) return false;
    if (!up || !server) {
      const { copy } = this.world;
      this.hear({ ev: "no-doc", n, error: "offline", ...(copy ? { held: { seq: -1, hash: copy.hash, doc: resolveProject(JSON.parse(copy.doc) as DescriptDocument) } } : {}) });
      this.box.cut();
    }
    else this.hear({ ev: "doc", n, project: PROJECT, held: { seq: server.head.seq, hash: server.head.hash, doc: server.project } });
    return true;
  }
  connect(server: Server): void {
    this.streamOf = server;
    this.heard = server.told.length;
    this.hear({ ev: "head", head: server.head, origin: "server", audio: true });
    this.box.connected(server.health);
  }
  event(): boolean {
    const s = this.streamOf, e = s?.told[this.heard];
    if (!e) return false;
    this.heard++;
    if (e.event === "settled") this.box.saved((e.data.ids ?? []) as string[]);
    if (["applied", "persist-failed", "head-moved"].includes(e.event)) this.hear({ ev: "head", head: e.data as unknown as HeadRef, origin: e.data.source === "external" ? "descript" : "server", audio: false });
    if (e.event === "persist-failed") this.box.notSaved(String(e.data.error));
    return true;
  }
  /** The timers due now, or the next one. */
  tick(wait: boolean): boolean {
    const next = this.timers.sort((a, b) => a.at - b.at)[0];
    if (!next || (!wait && next.at > this.world.now)) return false;
    this.timers.shift();
    this.world.now = Math.max(this.world.now, next.at);
    next.run();
    return true;
  }
  async rest(): Promise<void> {
    for (let i = 0; i < 3; i++) { await turn(); while (this.tick(false)) i = 0; }
  }
}

export class World {
  now = 0;
  up = true;
  server: Server | null;
  tab: Tab;
  /** posts that are out, and those given up that may still arrive */
  wire: Post[] = [];
  readonly store = new Map<string, string>();
  copy: { hash: string; doc: string } | null = null;
  private pages = 0;
  /** what a load makes of a document: another order of its keys, say */
  constructor(readonly remote: Remote, private readonly fresh?: (doc: DescriptDocument) => DescriptDocument) {
    process.env.FST_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "fst-outbox-"));
    this.server = new Server(remote, fresh);
    this.tab = this.openTab();
    this.lastServer = this.server;
  }
  private openTab(): Tab {
    const t = new Tab(this, `page${++this.pages}`);
    t.hear({ ev: "opened", project: PROJECT });
    t.box.load([...this.store.values()].map((s) => JSON.parse(s) as Kept<MadeHere>).sort((a, b) => a.order - b.order));
    if (this.up && this.server) t.connect(this.server);
    return t;
  }
  async rest(): Promise<void> {
    await this.tab.rest();
    if (this.server) await this.server.rest();
    await this.tab.rest();
  }

  // ── what can happen ──

  /** The oldest post reaches the server, and is answered when that has. */
  trace: string[] = [];
  async arrives(i = 0): Promise<boolean> {
    const p = this.wire.filter((x) => !x.answer)[i];
    if (!p || !this.server || !this.up) return false;
    const { server } = this;
    void server.post(p.path, p.body).then((a) => { p.answer = a; this.trace.push(`${String(p.body.id)} ${p.path} base ${String(p.body.base).slice(0, 5)} -> ${"ok" in a ? `ok ${a.ok.hash.slice(0, 5)}${a.ok.saved ? " saved" : ""}${a.ok.moved ? " moved" : ""}` : `${a.status} ${a.payload.fate ?? ""} ${a.payload.error}`}`); if (server.gone) this.wire = this.wire.filter((x) => x !== p); });
    await this.rest();
    return true;
  }
  async answers(): Promise<boolean> {
    const p = this.wire.find((x) => x.answer && !x.given);
    if (!p?.answer) return false;
    this.wire = this.wire.filter((x) => x !== p);
    if ("ok" in p.answer) p.done(p.answer.ok);
    else p.failed({ ...p.answer, message: p.answer.payload.error });
    await this.rest();
    return true;
  }
  /** The page stops waiting; the post may be there all the same, or get there yet. */
  async timesOut(lost: boolean): Promise<void> {
    for (const p of this.wire) if (!p.given) { p.given = true; p.failed({ message: "TimeoutError" }); }
    this.wire = lost ? [] : this.wire.filter((p) => !p.answer);
    await this.rest();
  }
  async twice(): Promise<void> {
    const p = this.wire.find((x) => !x.answer);
    if (p && this.server) await this.server.post(p.path, p.body);
    await this.rest();
  }
  async cut(): Promise<void> {
    this.up = false;
    this.tab.streamOf = null;
    this.tab.box.cut();
    await this.timesOut(false); // what is on its way may still arrive
  }
  async back(): Promise<void> {
    this.up = true;
    if (this.server && this.tab.streamOf !== this.server) await this.meet();
    await this.rest();
  }
  /** A page that finds another server than before loads itself again. */
  private async meet(): Promise<void> {
    const { server, tab } = this;
    if (!server) return;
    if (tab.streamOf === null && this.lastServer === server) tab.connect(server);
    else await this.reloadTab();
    this.lastServer = server;
  }
  private lastServer: Server | null = null;
  async reloadTab(): Promise<void> {
    await this.tab.rest(); // main.ts waits for what is being stored
    this.tab.closed = true;
    for (const p of this.wire) p.given = true;
    this.tab = this.openTab();
    this.lastServer = this.server;
    await this.rest();
  }
  async saves(ends: SaveEnds): Promise<boolean> {
    const gate = this.server?.gate;
    if (!gate) return false;
    gate(ends);
    await this.rest();
    return true;
  }
  /** The server ends as it stands, and is started again. */
  async restarts(): Promise<void> {
    const { server } = this;
    if (server) {
      server.gone = true;
      server.gate?.("fails");
    }
    for (const p of this.wire) if (!p.given) { p.given = true; p.failed({ message: "the connection was cut" }); }
    this.wire = [];
    await turn();
    this.server = new Server(this.remote, this.fresh);
    this.tab.streamOf = null;
    if (this.up) await this.meet();
    await this.rest();
  }

  /** Everything works from here on, until nothing is left to do. */
  async settles(): Promise<void> {
    this.up = true;
    if (this.server) this.server.health = { ok: true };
    this.tab.box.health({ ok: true });
    await this.back();
    for (let quiet = 0, i = 0; quiet < 2; i++) {
      if (i > 3000) throw new Error(`never settles: ${JSON.stringify({ at: this.tab.page.at, state: this.tab.box.state, kept: this.tab.box.kept.map((k) => [k.id, k.op, k.sent, k.held?.error]) })}`);
      const did = [await this.arrives(), await this.answers(), this.tab.event(), this.tab.fetchArrives(), await this.saves("saved")].some(Boolean);
      await this.rest();
      if (did) { quiet = 0; continue; }
      // the look for a foreign head finds one, and the person presses Reload
      if (this.tab.page.at === "forked" || (this.server && this.server.pipeline.saved.headRef !== this.remote.headRef)) {
        await this.server?.reload();
        await this.reloadTab();
        continue;
      }
      if (this.tab.box.waiting.length > 0 || this.tab.page.at !== "level") { quiet = 0; if (!this.tab.tick(true)) throw new Error(`edits wait and nothing will send them: ${JSON.stringify({ at: this.tab.page.at, kept: this.tab.box.waiting.map((k) => [k.id, k.op, k.sent]) })}`); await this.rest(); }
      else quiet++;
    }
  }
}

/** An edit as the page makes it and posts it, from a write of commands-harness.ts. */
export function asMade(w: WriteRequest): { edit: MadeHere; body: Record<string, unknown> } {
  if (w.kind === "delete-range") return { edit: { op: "delete-range", ...w.range }, body: { kind: "comp", ...w.range } };
  if (w.kind === "silence-range") return { edit: { op: "silence-range", ...w.range }, body: { kind: "track", ...w.range } };
  if (w.kind !== "edit" || w.edit.op === "merge" || w.edit.op === "absorb") throw new Error(`no page makes this itself: ${w.kind}`);
  return { edit: w.edit, body: w.edit.op === "space" ? { comp: w.edit.comp, seconds: w.edit.seconds, ...w.edit.at } : { ...w.edit } };
}

/** The document's keys in another order, all through: as another writer of the same content may leave them. */
export function reordered<T>(v: T): T {
  if (Array.isArray(v)) return v.map(reordered) as T;
  if (typeof v !== "object" || v === null) return v;
  return Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reordered(x)])) as T;
}
export const digest = (d: DescriptDocument): string => createHash("sha1").update(JSON.stringify(sorted(d))).digest("hex");
function sorted(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sorted);
  if (typeof v !== "object" || v === null) return v;
  return Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)]));
}
export const settledDoc = (p: ResolvedProject): ResolvedProject => applyEdits(p, [], { share: true });
