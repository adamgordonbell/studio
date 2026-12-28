/**
 * page-sync.ts — how a page stays in step with the server's document: what it holds, what it has sent and
 * not been answered, and what it does about each thing it hears. docs/editor-sync.md has the table and laws.
 *
 * In: the state and one event. Out: the state after, and what is to be done, in order. client/page-sync.ts
 * keeps the state and does it. Must not know the DOM, the network, a clock, or what a document is (`D`).
 *
 * It rests on one fact of the server: the number of a project's head only grows (cli/fst/session.ts). A page
 * need not ask whose move it was: heard of a higher number than it holds, and with nothing of its own out,
 * it is behind.
 */
import type { HeadRef } from "./routes.js";
import type { WriteName } from "./write-request.js";

/** What of the sequence's audio a change touched: nothing, all of it, or one stretch of it (seconds). */
export type Touched = null | "all" | { s0: number; s1: number };

/** A document that is, or was, the server's. */
export interface Held<D> { seq: number; hash: string; doc: D }
/** An edit made here and shown at once: `doc` is what it left. */
export interface Local<D> {
  id: number; op: WriteName; touched: Touched; doc: D;
  /** Kept in this browser until Descript has it (lib/fst/outbox.ts): it can be made on any document the page
   *  holds, and wait for the server as long as it takes. */
  kept?: boolean;
  /** made on another document than the one on the screen, and not in it: `doc` is the screen as it was */
  apart?: boolean;
}
/** A write the server works out; the page sees it when the head has moved. */
export interface Ask { id: number; op: WriteName; audio: boolean }

interface Common {
  /** the project this page is on */
  project: string;
  /** how many times the document was asked for: only the last answer counts */
  asked: number;
}
/** What is known of the head beyond the document held. */
interface News { heard: number; audio: boolean }

export type PageSync<D> = Common &
  (
    | { at: "opening" }
    /** holds the head, as far as it knows */
    | { at: "level"; base: Held<D>; asks: readonly Ask[] }
    /** its own edits on top of the head. Only the first is with the server: the next names the head that one
     *  makes. `asks` wait for them all. `again`: the document is to be asked for once they are answered.
     *  `apart`: what the server has with them is not what is on the screen; its document is asked for at the end. */
    | ({ at: "ahead"; base: Held<D>; writes: readonly [Local<D>, ...Local<D>[]]; asks: readonly Ask[]; again: boolean; apart?: boolean } & News)
    /** the head is another document. `base` null: it has shown none of this project yet. `fetch`: the document is
     *  on its way, asked for before (`old`) or after the last news of the head; or it did not come. `over`: an edit of ours that the server has made more of, on the screen until its
     *  document is here. */
    | ({ at: "behind"; base: Held<D> | null; asks: readonly Ask[]; fetch: "out" | "old" | "failed"; over?: D } & News)
    /** Descript has commits the server does not: only loading the project again gets out of it */
    | { at: "forked"; changed?: string }
    /** the server has another project open */
    | { at: "elsewhere" }
  );

/** Who moved the head: this page, by opening or reloading a project; a write, a save undone or a load on this
 *  server, whoever's; or someone in Descript. */
export type Origin = "me" | "server" | "descript";

export type SyncEvent<D> =
  | { ev: "opening"; project: string }
  /** the server has it open; also said when opening another failed */
  | { ev: "opened"; project: string }
  | { ev: "edit"; write: Local<D> }
  | { ev: "ask"; ask: Ask }
  /** the server made an edit of ours; `ours`: the hash of what we made; `mended`: it says that it made more of
   *  it, so that it could be saved. `moved`: it was made on another document than ours, by its tape */
  | { ev: "made"; id: number; seq: number; hash: string; ours: string; mended?: boolean; moved?: boolean }
  /** the server worked a write out, and stands at `head`; null: it did not say */
  | { ev: "done"; id: number; head: HeadRef | null }
  /** `moved`: the head was not the one the edit named. `cannot`: the server could not make an edit we could.
   *  Of a kept one. `wait`: not now, and nothing else is known. `held`: never; the ones after it go on */
  | { ev: "refused"; id: number; why: "moved" | "cannot" | "failed" | "wait" | "held"; text: string; head?: HeadRef }
  /** the edit in front is to be sent again */
  | { ev: "resend" }
  /** the last edit made here never left, and is taken off again */
  | { ev: "take-off"; id: number }
  /** nothing the server makes itself can be had now: what waits for it is given up */
  | { ev: "cut-off"; text: string }
  /** the edits made here are no longer the server's, or may not be: they are laid on its document afresh */
  | { ev: "start-over" }
  | { ev: "head"; head: HeadRef; origin: Origin; audio: boolean; changed?: string }
  | { ev: "doc"; n: number; project: string; held: Held<D> }
  /** `held`: a copy the browser had, of a page that has shown nothing yet */
  | { ev: "no-doc"; n: number; error: string; held?: Held<D> }
  /** the document is wanted again: another composition needs other files, or somebody pressed refresh */
  | { ev: "refetch" };

export type Effect<D> =
  | { do: "draw"; doc: D; touched: Touched }
  /** to be sent now; an edit made here names the head it was made on */
  | { do: "send"; id: number; base: number | null }
  | { do: "fetch"; n: number }
  | { do: "no-doc"; error: string }
  | { do: "confirmed"; write: Local<D> }
  /** a kept edit that cannot be made: somebody has to look at it */
  | { do: "held"; write: Local<D>; text: string }
  /** not made, or taken back, the first because of `text` and the others with it */
  | { do: "dropped"; ids: number[]; text: string; moved: boolean }
  /** the server makes something else of this kind of edit than the page does */
  | { do: "diverged"; op: WriteName };

export interface Step<D> { state: PageSync<D>; effects: Effect<D>[] }

export const start = <D>(project: string): PageSync<D> => ({ at: "opening", project, asked: 0 });

/** What is on the screen; null: nothing of this project, or no longer of any use. */
export function shown<D>(s: PageSync<D>): D | null {
  if (s.at === "ahead") return s.writes[s.writes.length - 1].doc;
  if (s.at === "behind" && s.over !== undefined) return s.over;
  return s.at === "level" || s.at === "behind" ? (s.base?.doc ?? null) : null;
}

/** Why an edit cannot be made here now; null when it can. The times of an edit are read off the screen, so it
 *  is made on the document they were read from or not at all. */
export function whyNotNow<D>(s: PageSync<D>, kept = false): string | null {
  if (kept && s.at === "behind" && s.fetch === "failed" && s.base && !s.asks.length) return null;
  if (s.at === "level" || s.at === "ahead") return s.asks.length ? `the server is still at the ${s.asks[0].op} before it` : null;
  if (s.at === "behind") return s.fetch !== "failed" ? "the timeline is being brought up to date" : "the timeline is not up to date: press ↻ refresh";
  return s.at === "opening" ? "the project is still opening" : "the project has to be loaded again";
}

/** ⌘Z is planned by the server for one head: usable while that is the one on the screen, with nothing out. */
export function planFor<T, D>(s: PageSync<D>, plan: T | null, planSeq: number): { plan: T } | { wait: string } {
  if (!plan) return { wait: "no plan advertised (refused, too big, or older server)" };
  if (s.at !== "level" || s.asks.length) return { wait: "writes before it are not answered" };
  return planSeq === s.base.seq ? { plan } : { wait: "plan is for an older head" };
}

/** Nothing this page did is waiting for the server. */
export const answered = <D>(s: PageSync<D>): boolean => s.at !== "ahead" && !("asks" in s && s.asks.length);

/** No document is on its way or about to be asked for: what is on the screen stays until something happens. */
export const atRest = <D>(s: PageSync<D>): boolean => s.at !== "ahead" && s.at !== "opening" && (s.at !== "behind" || s.fetch === "failed");

/** Are findings of head `seq` those of what is on the screen? A page ahead expects its edits to get the next
 *  numbers; one of them refused, the rows it hid come back on their own. */
export const lintIsCurrent = <D>(s: PageSync<D>, seq: number): boolean =>
  (s.at === "level" || s.at === "ahead") && !s.asks.length && seq >= s.base.seq + (s.at === "ahead" ? s.writes.length : 0);

export function step<D>(s: PageSync<D>, e: SyncEvent<D>): Step<D> {
  const same: Step<D> = { state: s, effects: [] };
  const common: Common = { project: s.project, asked: s.asked };
  /** Everything not answered is given up. */
  const giveUp = (text: string, moved = false): Effect<D>[] => {
    const ids = [...(s.at === "ahead" ? s.writes : []), ...("asks" in s ? s.asks : [])].map((w) => w.id);
    return ids.length ? [{ do: "dropped", ids, text, moved }] : [];
  };
  const fetch = (b: { base: Held<D> | null; asks: readonly Ask[]; over?: D } & News, first: Effect<D>[] = [], project = s.project): Step<D> => ({
    state: { at: "behind", project, asked: s.asked + 1, fetch: "out", base: b.base, asks: b.asks, heard: b.heard, audio: b.audio, ...(b.over === undefined ? {} : { over: b.over }) },
    effects: [...first, { do: "fetch", n: s.asked + 1 }],
  });
  const elsewhere = (): Step<D> => ({ state: { ...common, at: "elsewhere" }, effects: giveUp("the server has another project open") });

  switch (e.ev) {
    case "opening":
      return { state: { ...common, at: "opening", project: e.project }, effects: giveUp("another project was opened") };
    case "opened":
      return fetch({ base: null, asks: [], heard: -1, audio: true }, giveUp("the project was opened again"), e.project);

    case "edit": {
      const { write } = e, why = whyNotNow(s, write.kept);
      if (why !== null || s.at === "opening" || s.at === "forked" || s.at === "elsewhere" || !s.base) return { state: s, effects: [{ do: "dropped", ids: [e.write.id], text: `not made: ${why}`, moved: false }] };
      const draw: Effect<D> = { do: "draw", doc: e.write.doc, touched: null };
      const apart = write.apart === true || s.at === "behind";
      if (s.at === "ahead") return { state: { ...s, writes: [...s.writes, write], ...(apart ? { apart } : {}) }, effects: write.apart ? [] : [draw] };
      return {
        state: { ...common, at: "ahead", base: s.base, writes: [write], asks: [], again: false, heard: s.at === "behind" ? s.heard : s.base.seq, audio: s.at === "behind", ...(apart ? { apart } : {}) },
        effects: [...(write.apart ? [] : [draw]), { do: "send", id: e.write.id, base: s.base.seq }],
      };
    }
    case "ask":
      if (s.at === "ahead") return { state: { ...s, asks: [...s.asks, e.ask] }, effects: [] };
      if (s.at === "level" || s.at === "behind") return { state: { ...s, asks: [...s.asks, e.ask] }, effects: [{ do: "send", id: e.ask.id, base: null }] };
      return { state: s, effects: [{ do: "dropped", ids: [e.ask.id], text: `not made: ${whyNotNow(s)}`, moved: false }] };

    case "made": {
      if (s.at !== "ahead" || s.writes[0].id !== e.id) return same;
      const [mine, ...rest] = s.writes;
      if (e.moved || s.apart) return goOn(s, [{ do: "confirmed", write: mine }], mine.apart ? undefined : mine.doc, e.seq);
      if (e.mended && e.ours !== e.hash) {
        // As asked for, and a little more: ours stays on the screen until the server's is here, and is held
        // under no number, for the server never had it. What came after was made on ours.
        const ids = rest.length ? [...rest, ...s.asks].map((w) => w.id) : [], asks = rest.length ? [] : s.asks;
        return fetch({ base: s.base, asks, over: mine.doc, heard: Math.max(s.heard, e.seq), audio: true }, [
          { do: "confirmed", write: mine },
          ...(ids.length ? [{ do: "dropped", ids, text: "not made: the edit before it was mended, and the timeline with it. Make it again", moved: false } as const, { do: "draw", doc: mine.doc, touched: null } as const] : []),
          ...asks.map((a): Effect<D> => ({ do: "send", id: a.id, base: null })),
        ]);
      }
      if (e.ours !== e.hash) return tookBack(s, { projectId: s.project, seq: e.seq, hash: e.hash }, "the server made something else of the edit; its version is shown", false, [{ do: "diverged", op: mine.op }]);
      const base: Held<D> = { seq: e.seq, hash: e.hash, doc: mine.doc };
      const done: Effect<D> = { do: "confirmed", write: mine };
      const [next, ...later] = rest;
      if (next) return { state: { ...s, base, writes: [next, ...later] }, effects: [done, { do: "send", id: next.id, base: e.seq }] };
      const sends = [done, ...s.asks.map((a): Effect<D> => ({ do: "send", id: a.id, base: null }))];
      if (s.again || s.heard > e.seq) return fetch({ base, asks: s.asks, heard: Math.max(s.heard, e.seq), audio: s.audio }, sends);
      return { state: { ...common, at: "level", base, asks: s.asks }, effects: sends };
    }
    case "done": {
      if (s.at !== "level" && s.at !== "behind") return same;
      const ask = s.asks.find((a) => a.id === e.id);
      if (!ask) return same;
      return hear({ ...s, asks: s.asks.filter((a) => a !== ask) }, e.head, ask.audio);
    }
    case "resend":
      return s.at === "ahead" ? { state: s, effects: [{ do: "send", id: s.writes[0].id, base: s.base.seq }] } : same;
    case "take-off": {
      if (s.at !== "ahead" || s.writes[s.writes.length - 1].id !== e.id) return same;
      const [first, ...left] = s.writes.slice(0, -1);
      const now: PageSync<D> = first ? { ...s, writes: [first, ...left] } : { ...common, at: "level", base: s.base, asks: s.asks };
      const draw: Effect<D>[] = [{ do: "draw", doc: shown(now) ?? s.base.doc, touched: s.writes[s.writes.length - 1].touched }];
      if (first) return { state: now, effects: draw };
      draw.push(...s.asks.map((a): Effect<D> => ({ do: "send", id: a.id, base: null })));
      return s.again || s.apart || s.heard > s.base.seq ? fetch({ base: s.base, asks: s.asks, heard: s.heard, audio: true }, draw) : { state: now, effects: draw };
    }
    case "cut-off":
      return s.at === "ahead" && s.asks.length ? { state: { ...s, asks: [] }, effects: [{ do: "dropped", ids: s.asks.map((a) => a.id), text: e.text, moved: false }] } : same;
    case "start-over":
      if (s.at === "ahead") return fetch({ base: s.base, asks: s.asks, heard: s.heard, audio: true, over: shown(s) ?? undefined }, [{ do: "dropped", ids: s.writes.map((w) => w.id), text: "", moved: false }, ...s.asks.map((a): Effect<D> => ({ do: "send", id: a.id, base: null }))]);
      return s.at === "level" ? fetch({ ...s, heard: s.base.seq, audio: true }) : s.at === "behind" ? fetch(s) : same;
    case "refused": {
      if (s.at === "ahead" && s.writes[0].id === e.id && e.why === "wait") return same;
      if (s.at === "ahead" && s.writes[0].id === e.id && e.why === "held") return goOn(s, [{ do: "held", write: s.writes[0], text: e.text }], undefined, e.head?.projectId === s.project ? e.head.seq : s.heard);
      if (s.at === "ahead" && s.writes[0].id === e.id) return tookBack(s, e.head, e.text, e.why === "moved", e.why === "cannot" ? [{ do: "diverged", op: s.writes[0].op }] : []);
      if ((s.at !== "level" && s.at !== "behind") || !s.asks.some((a) => a.id === e.id)) return same;
      const rest = { ...s, asks: s.asks.filter((a) => a.id !== e.id) };
      const after = e.head ? hear(rest, e.head, true) : { state: rest, effects: [] };
      return { ...after, effects: [{ do: "dropped", ids: [e.id], text: e.text, moved: false }, ...after.effects] };
    }

    case "head":
      if (e.origin === "me" || s.at === "opening" || s.at === "forked") return same;
      if (e.head.projectId !== s.project) return s.at === "elsewhere" ? same : elsewhere();
      if (s.at === "elsewhere") return fetch({ base: null, asks: [], heard: e.head.seq, audio: true }); // it is back
      if (e.origin === "descript") return { state: { ...common, at: "forked", changed: e.changed }, effects: giveUp("the project changed in Descript") };
      if (s.at === "ahead") return { state: { ...s, heard: Math.max(s.heard, e.head.seq), audio: s.audio || e.audio }, effects: [] };
      return hear(s, e.head, e.audio);

    case "doc": {
      if (s.at !== "behind" || e.n !== s.asked) return same;
      if (e.project !== s.project) return s.fetch === "old" ? fetch(s) : elsewhere(); // heard of ours since: it may be back
      const draw: Effect<D> = { do: "draw", doc: e.held.doc, touched: s.audio ? "all" : null };
      // Moved again while it was on its way: shown all the same, or a run of writes from the command line would keep the page from ever drawing.
      if (e.held.seq < s.heard) return fetch({ ...s, base: e.held, over: undefined }, [draw]);
      return { state: { ...common, at: "level", base: e.held, asks: s.asks }, effects: [draw] };
    }
    case "no-doc":
      if (s.at === "behind" && e.n === s.asked && e.held && !s.base) return { state: { ...s, fetch: "failed", base: e.held }, effects: [{ do: "draw", doc: e.held.doc, touched: "all" }, { do: "no-doc", error: e.error }] };
      return s.at === "behind" && e.n === s.asked ? { state: { ...s, fetch: "failed" }, effects: [{ do: "no-doc", error: e.error }] } : same;
    case "refetch":
      if (s.at === "ahead") return { state: { ...s, again: true }, effects: [] };
      if (s.at === "level") return fetch({ ...s, heard: s.base.seq, audio: false });
      return s.at === "behind" ? fetch(s) : same;
  }

  /** The server is at `head` (null: unknown), with no edit of ours out. Answers overtake the news: one that
   *  names another project may be from before the server came back to ours, and its number would be waited
   *  for without end. Only the document asked for now can tell. */
  function hear(on: Extract<PageSync<D>, { at: "level" | "behind" }>, head: HeadRef | null, audio: boolean): Step<D> {
    const seq = head?.projectId === s.project ? head.seq : null;
    if (on.at === "level") return seq !== null && seq <= on.base.seq ? { state: on, effects: [] } : fetch({ base: on.base, asks: on.asks, heard: seq ?? on.base.seq, audio });
    if (seq !== null && seq <= on.heard) return { state: on, effects: [] };
    const news = { ...on, heard: seq ?? on.heard, audio: on.audio || audio };
    return seq === null || on.fetch === "failed" ? fetch(news) : { state: { ...news, fetch: "old" }, effects: [] };
  }

  /** The edit in front is dealt with, and what the server has with it is not what is on the screen. The ones after
   *  it still go out, each to its own place; then the server's document is asked for. `over`: what the screen
   *  shows till then. */
  function goOn(on: Extract<PageSync<D>, { at: "ahead" }>, first: Effect<D>[], over: D | undefined, seq: number): Step<D> {
    const [, next, ...later] = on.writes, heard = Math.max(on.heard, seq);
    if (next) return { state: { ...on, apart: true, audio: true, heard, writes: [next, ...later] }, effects: [...first, { do: "send", id: next.id, base: on.base.seq }] };
    const back: Effect<D>[] = over === undefined ? [{ do: "draw", doc: on.base.doc, touched: null }] : [];
    return fetch({ base: on.base, asks: on.asks, heard, audio: true, ...(over === undefined ? {} : { over }) }, [...first, ...back, ...on.asks.map((a): Effect<D> => ({ do: "send", id: a.id, base: null }))]);
  }

  /** The edit in front was not taken as made. The ones after it were made on top of it, and what was asked for
   *  was asked for on the sight of it: all go, back to the document that was the server's, and it is asked for
   *  again, since an answer that got lost does not say whether the edit was made. */
  function tookBack(on: Extract<PageSync<D>, { at: "ahead" }>, head: HeadRef | undefined, text: string, moved: boolean, also: Effect<D>[]): Step<D> {
    const back: Effect<D>[] = [...also, ...giveUp(text, moved), { do: "draw", doc: on.base.doc, touched: null }];
    return fetch({ base: on.base, asks: [], heard: head?.projectId === s.project ? Math.max(on.heard, head.seq) : on.heard, audio: true }, back);
  }
}
