/**
 * page-sync.test.ts — the laws of docs/editor-sync.md, over pages and a small server that are driven in every
 * order the network allows: requests and answers overtake each other, events arrive in order or are lost
 * until the stream reconnects.
 *
 * A failure prints the shortest run of moves that still fails; keep that run below as a named case.
 */
import { describe, expect, it } from "vitest";
import { answered, lintIsCurrent, planFor, shown, start, step, whyNotNow, type Effect, type PageSync, type SyncEvent } from "../lib/fst/page-sync.js";
import type { HeadRef } from "../lib/fst/routes.js";
import type { WriteName } from "../lib/fst/write-request.js";

/** A document here is the list of the writes in it, each on the document it was made on: `p:a.b`. */
type Doc = string;
const op: WriteName = "trim";
/** `expect` at every step of thousands of runs is most of their time. */
function same(got: unknown, want: unknown, law: string): void {
  if (got !== want) throw new Error(`${law}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
}

interface Frame { head: HeadRef; from: number; descript?: boolean }
type Job = { id: number; base: number | null; ref: string } | { fetch: number };
const isWrite = (j: Job): j is Exclude<Job, { fetch: number }> => "id" in j;

/** One project open at a time, one head, a number that only grows. */
class Server {
  project = "p";
  docs: Record<string, Doc> = { p: "p:", q: "q:" };
  seqs: Record<string, number> = { p: 1, q: 1 };
  /** which document each number was */
  had = new Map<string, Doc>([["p1", "p:"], ["q1", "q:"]]);
  get doc(): Doc { return this.docs[this.project]; }
  head(): HeadRef { return { projectId: this.project, seq: this.seqs[this.project], hash: this.doc }; }
  move(doc: Doc, project = this.project): void { this.project = project; this.docs[project] = doc; this.had.set(`${project}${++this.seqs[project]}`, doc); }
}

const MOVES = ["edit", "edit", "ask", "request", "request", "answer", "answer", "answer", "event", "event", "drop-stream", "reconnect", "foreign", "lost-save", "lose-answer", "refuse", "refetch", "switch", "no-doc", "descript"] as const;
type Move = (typeof MOVES)[number];
/** What happens, to which page, and which of the things waiting (counted from the oldest, round and round). */
type Turn = readonly [Move, number, number];

class Page {
  s: PageSync<Doc>;
  /** requests on their way to the server, and answers on their way back */
  out: Job[] = [];
  back: SyncEvent<Doc>[] = [];
  events: Frame[] = [];
  connected = true;
  screen: Doc | null = null;
  /** each write of this page: when it was made, and what it was told became of it */
  fate = new Map<number, string>();
  sent: number[] = [];
  alarms = 0;
  constructor(readonly n: number, readonly world: World) { this.s = start("p"); this.hear({ ev: "opened", project: "p" }); }

  hear(e: SyncEvent<Doc>): void {
    const before = this.s;
    const { state, effects } = step(before, e);
    this.s = state;
    for (const f of effects) this.act(f);
    // the screen is what the state says it is
    const now = shown(state);
    if (now !== null) same(this.screen, now, `the screen is what the state says, after ${e.ev}`);
    if ("base" in state && state.base) same(state.base.doc, this.world.server.had.get(state.project + state.base.seq), "what it holds under a number is what the server had under it");
    if (state.at === "level") {
      same(lintIsCurrent(state, state.base.seq), !state.asks.length, "findings of this head are current");
      same(lintIsCurrent(state, state.base.seq - 1), false, "findings of an older head are not");
    }
    if (state.at === "forked" || state.at === "elsewhere") same(effects.some((f) => f.do === "send"), false, "something is sent from a page that is off");
  }
  private act(f: Effect<Doc>): void {
    if (f.do === "draw") this.screen = f.doc;
    if (f.do === "send") {
      same(this.fate.get(f.id), "waiting", "a write is sent while it waits");
      same(this.sent.includes(f.id), false, "a write is sent twice");
      if (f.base !== null) same(this.out.some((j) => isWrite(j) && j.base !== null && this.fate.get(j.id) === "waiting"), false, "two edits made here are out at a time");
      this.sent.push(f.id);
      this.out.push({ id: f.id, base: f.base, ref: this.world.ref(f.id) });
    }
    if (f.do === "fetch") this.out.push({ fetch: f.n });
    if (f.do === "confirmed") this.tell(f.write.id, "made");
    if (f.do === "dropped") { for (const id of f.ids) this.tell(id, "dropped"); if (f.moved) this.alarms++; }
  }
  tell(id: number, what: string): void {
    same(this.fate.get(id), "waiting", `write ${id} is told of once`);
    this.fate.set(id, what);
  }
}

class World {
  server = new Server();
  pages: Page[];
  ids = 0;
  /** what the server did about each write */
  did = new Map<number, "made" | "refused">();
  /** did anyone but one page do anything, or was an answer lost? */
  alone = true;
  constructor(pages: number) { this.pages = Array.from({ length: pages }, (_, i) => new Page(i, this)); }
  ref = (id: number): string => `w${id}`;

  tell(f: Omit<Frame, "head">): void { for (const p of this.pages) if (p.connected) p.events.push({ ...f, head: this.server.head() }); }

  play([move, who, which]: Turn): void {
    const p = this.pages[who % this.pages.length], { server } = this;
    const pick = <T>(xs: T[]): T | undefined => (xs.length ? xs.splice(which % xs.length, 1)[0] : undefined);
    switch (move) {
      case "edit": {
        const on = shown(p.s);
        if (whyNotNow(p.s) !== null || on === null) return;
        const id = ++this.ids;
        p.fate.set(id, "waiting");
        p.hear({ ev: "edit", write: { id, op, touched: null, doc: `${on}.${this.ref(id)}` } });
        return;
      }
      case "ask": {
        if (p.s.at === "opening") return;
        const id = ++this.ids;
        p.fate.set(id, "waiting");
        p.hear({ ev: "ask", ask: { id, op, audio: false } });
        return;
      }
      case "request": {
        const j = pick(p.out);
        if (!j) return;
        const head = server.head(), { seq } = head;
        if (!isWrite(j)) { p.back.push({ ev: "doc", n: j.fetch, project: head.projectId, held: { seq, hash: head.hash, doc: server.doc } }); return; }
        const refused = (why: "moved" | "failed"): void => { this.did.set(j.id, "refused"); p.back.push({ ev: "refused", id: j.id, why, text: why, head }); };
        if (server.project !== p.s.project) return refused("failed");
        if (j.base !== null && j.base !== seq) return refused("moved");
        server.move(`${server.doc}.${j.ref}`);
        this.did.set(j.id, "made");
        this.tell({ from: p.n });
        const h = server.head();
        p.back.push(j.base === null ? { ev: "done", id: j.id, head: h } : { ev: "made", id: j.id, seq: h.seq, hash: h.hash, ours: h.hash });
        return;
      }
      case "answer": {
        const a = pick(p.back);
        if (!a) return;
        if (a.ev === "done" && p.fate.get(a.id) === "waiting") p.tell(a.id, "made");
        p.hear(a);
        return;
      }
      case "event": {
        const f = p.events.shift();
        if (f) p.hear({ ev: "head", head: f.head, origin: f.descript ? "descript" : "server", audio: false });
        return;
      }
      case "drop-stream": p.connected = false; p.events = []; return;
      case "reconnect":
        if (p.connected) return;
        p.connected = true;
        p.events.push({ head: server.head(), from: -1 });
        return;
      case "foreign": this.alone = false; server.move(`${server.doc}.x${++this.ids}`); this.tell({ from: -1 }); return;
      case "lost-save": this.alone = false; server.move(server.doc.split(".").slice(0, -1).join(".") || server.doc); this.tell({ from: -1 }); return;
      case "lose-answer": {
        this.alone = false;
        const i = p.back.findIndex((a) => a.ev === "made" || a.ev === "done");
        const [a] = i < 0 ? [] : p.back.splice(i, 1);
        if (a?.ev === "made" || a?.ev === "done") p.back.push({ ev: "refused", id: a.id, why: "failed", text: "no answer" });
        return;
      }
      case "refuse": {
        const i = p.out.findIndex(isWrite);
        const [j] = i < 0 ? [] : p.out.splice(i, 1);
        if (j && isWrite(j)) { this.did.set(j.id, "refused"); p.back.push({ ev: "refused", id: j.id, why: "cannot", text: "cannot", head: server.head() }); }
        return;
      }
      case "no-doc": {
        const i = p.back.findIndex((a) => a.ev === "doc");
        const [a] = i < 0 ? [] : p.back.splice(i, 1);
        if (a?.ev === "doc") p.hear({ ev: "no-doc", n: a.n, error: "offline" });
        return;
      }
      case "refetch": p.hear({ ev: "refetch" }); return;
      case "switch": {
        this.alone = false;
        const to = server.project === "p" ? "q" : "p";
        p.hear({ ev: "opening", project: to });
        server.move(server.docs[to], to);
        this.tell({ from: -1 });
        p.hear({ ev: "opened", project: to });
        return;
      }
      case "descript": if (which % 4 === 0) { this.alone = false; this.tell({ from: -1, descript: true }); } return;
    }
  }

  /** Everything on its way arrives, and every stream is up. */
  rest(): void {
    for (const p of this.pages) if (!p.connected) this.play(["reconnect", p.n, 0]);
    for (let i = 0; this.pages.some((p) => p.out.length || p.back.length || p.events.length); i++) {
      if (i > 500) throw new Error("never comes to rest");
      for (const p of this.pages) for (const m of ["request", "event", "answer"] as const) this.play([m, p.n, 0]);
    }
  }

  laws(): void {
    this.rest();
    for (const p of this.pages) {
      const { server } = this;
      if (p.s.at === "behind") p.hear({ ev: "refetch" }); // its last fetch failed, and it said so
      this.rest();
      const here = p.s.at !== "forked" && server.project === p.s.project;
      if (here) same(`${p.s.at} ${p.screen}`, `level ${server.doc}`, "it shows the server's document");
      else same(p.s.at === "forked" || p.s.at === "elsewhere", true, "it says that it does not");
      same(answered(p.s) && ![...p.fate.values()].includes("waiting"), true, "every write is answered");
      for (const [id, fate] of p.fate) if (fate === "made") same(this.did.get(id), "made", `write ${id} said to be made`);
      same(String(p.sent), String([...p.sent].sort((a, b) => a - b)), "writes go out in the order they were made");
      if (this.alone && this.pages.length === 1) same(p.alarms, 0, "an alarm though nobody else moved it");
    }
  }
}

function run(turns: readonly Turn[], pages: number): Error | null {
  try {
    const w = new World(pages);
    for (const t of turns) w.play(t);
    w.laws();
    return null;
  } catch (e) {
    return e as Error;
  }
}
/** mulberry32: the same runs every time */
const dice = (seed: number) => (n: number): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) % n;
};
function shortest(turns: Turn[], pages: number): Turn[] {
  for (let i = 0; i < turns.length; ) {
    const less = turns.filter((_, j) => j !== i);
    if (run(less, pages)) { turns = less; i = 0; } else i++;
  }
  return turns;
}
function holds(pages: number, moves: readonly Move[], runs: number): void {
  for (let seed = 1; seed <= runs; seed++) {
    const roll = dice(seed);
    const turns = Array.from({ length: 4 + roll(36) }, (): Turn => [moves[roll(moves.length)], roll(pages), roll(5)]);
    if (!run(turns, pages)) continue;
    const least = shortest(turns, pages);
    throw new Error(`seed ${seed}: ${JSON.stringify(least)}\n${run(least, pages)?.message}`);
  }
}

describe("in any order things can happen", () => {
  it("one page alone: every edit is answered, in order, with no alarm, and it ends on the server's document", () => {
    holds(1, ["edit", "edit", "edit", "ask", "request", "request", "answer", "answer", "event", "drop-stream", "reconnect", "refetch", "no-doc"], 3000);
  });
  it("two pages, a server that loses saves, answers that get lost, projects switched under them", () => holds(2, MOVES, 6000));
});

it("the server's plan for an undo is used on the head it was made for, with nothing out", () => {
  const level: PageSync<Doc> = { at: "level", project: "p", asked: 1, base: { seq: 4, hash: "h", doc: "p:" }, asks: [] };
  const { state: ahead } = step(level, { ev: "edit", write: { id: 1, op, touched: null, doc: "p:.w1" } });
  expect([planFor(level, "plan", 4), planFor(level, "plan", 3), planFor(level, null, 4), planFor(ahead, "plan", 4)].map((a) => "plan" in a)).toEqual([true, false, false, false]);
});

describe("runs that once went wrong", () => {
  const boot: Turn[] = [["request", 0, 0], ["answer", 0, 0]];
  const ends = (turns: Turn[], pages = 1): Page[] => {
    const w = new World(pages);
    for (const t of [...boot, ...turns]) w.play(t);
    w.laws();
    return w.pages;
  };
  it("undo pressed right after an edit is sent after it, not before", () => {
    const [p] = ends([["edit", 0, 0], ["ask", 0, 0]]);
    expect([p.sent, [...p.fate.values()]]).toEqual([[1, 2], ["made", "made"]]);
  });
  it("a document asked for before an edit does not land on top of it", () => {
    const w = new World(1);
    for (const t of [...boot, ["foreign", 0, 0], ["event", 0, 0], ["edit", 0, 0]] satisfies Turn[]) w.play(t);
    expect(w.pages[0].fate.size, "no edit is made while one is on its way").toBe(0);
    expect(whyNotNow(w.pages[0].s)).toMatch(/brought up to date/);
  });
  it("another tab's write heard before our own answer does not get our document's name", () => {
    const [p] = ends([["edit", 0, 0], ["request", 0, 0], ["foreign", 0, 0], ["event", 0, 0], ["event", 0, 0], ["answer", 0, 0]]);
    expect(p.screen).toBe("p:.w1.x2");
  });
  it("an edit waiting behind one that is refused goes with it, and never reaches the server", () => {
    const [p] = ends([["edit", 0, 0], ["edit", 0, 0], ["foreign", 0, 0]]);
    expect([p.sent, [...p.fate.values()], p.alarms]).toEqual([[1], ["dropped", "dropped"], 1]);
  });
  it("a refusal that carries another project's number is not waited for", () => {
    ends([["answer", 0, 0], ["switch", 1, 0], ["edit", 0, 0], ["lost-save", 0, 0], ["drop-stream", 0, 0], ["request", 0, 0], ["switch", 1, 0]], 2);
  });
  it("an answer from before the server came back to our project does not take the page off", () => {
    ends([["switch", 0, 0], ["ask", 1, 0], ["request", 1, 0], ["switch", 0, 0], ["drop-stream", 1, 0]], 2);
  });
});

describe("an edit the server mended so that it could be saved", () => {
  const held = (seq: number, doc: Doc) => ({ seq, hash: doc, doc });
  const edit = (id: number, doc: Doc): SyncEvent<Doc> => ({ ev: "edit", write: { id, op, touched: null, doc } });
  const run = (...events: SyncEvent<Doc>[]) => events.reduce((at: { state: PageSync<Doc>; effects: Effect<Doc>[] }, e) => step(at.state, e), { state: start<Doc>("p"), effects: [] });
  const level: SyncEvent<Doc>[] = [{ ev: "opened", project: "p" }, { ev: "doc", n: 1, project: "p", held: held(1, "p:") }];
  const made: SyncEvent<Doc> = { ev: "made", id: 1, seq: 2, hash: "p:1+", ours: "p:1", mended: true };

  it("is made, its kind stays with the page, and the server's document is fetched", () => {
    const { state, effects } = run(...level, edit(1, "p:1"), made);
    expect(effects.map((e) => e.do)).toEqual(["confirmed", "fetch"]);
    expect(shown(state), "the edit stays on the screen").toBe("p:1");
    const failed = step(state, { ev: "no-doc", n: 2, error: "" }).state;
    expect(shown(step(failed, { ev: "refetch" }).state), "also when its document is slow to come").toBe("p:1");
    expect(state).toMatchObject({ at: "behind", base: held(1, "p:"), heard: 2 });
    expect(step(state, { ev: "doc", n: 2, project: "p", held: held(2, "p:1+") }).state).toMatchObject({ at: "level", base: held(2, "p:1+") });
  });
  it("takes with it the edits made on the page's version of it", () => {
    expect(run(...level, edit(1, "p:1"), edit(2, "p:1.2"), made).effects).toMatchObject([{ do: "confirmed" }, { do: "dropped", ids: [2] }, { do: "draw", doc: "p:1" }, { do: "fetch" }]);
  });
});
