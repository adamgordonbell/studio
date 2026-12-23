// client/page-sync.ts — keeps the page's sync state (lib/fst/page-sync.ts) and has its effects done.
//
// In: what happened, as a SyncEvent. Out: the document plane of the store (`store.doc` is what the state
// shows and nothing else writes it), the effects, and promises for "once it is so". Must not know the DOM,
// the routes or what an effect takes: edits-controller.ts does them.
import { store } from "./store.js";
import { shown, step, type Effect, type PageSync, type SyncEvent } from "../lib/fst/page-sync.js";
import type { ResolvedProject } from "../lib/types.js";

export type Page = PageSync<ResolvedProject>;
export interface Hands {
  carryOut(e: Effect<ResolvedProject>): void;
  /** what is painted from the state itself; after the effects of every event */
  repaint(now: Page): void;
}
let hands: Hands | null = null;
const waiting = new Set<{ so: (p: Page) => boolean; go: () => void }>();

export function carriedOutBy(h: Hands): void { hands = h; }

export function dispatch(e: SyncEvent<ResolvedProject>): void {
  const { state, effects } = step(store.state.sync.page, e);
  store.update("sync", (s) => { s.page = state; });
  const doc = shown(state);
  if (doc && "base" in state && state.base) {
    const { seq, hash } = state.base;
    store.update("doc", (s) => { s.raw = doc.doc; s.resolved = doc; s.seq = seq; s.hash = hash; });
  }
  for (const f of effects) hands?.carryOut(f);
  const now = store.state.sync.page; // an effect can have been the next event
  hands?.repaint(now);
  for (const w of [...waiting]) if (w.so(now)) { waiting.delete(w); w.go(); }
}

/** Resolves once the state is so: at once when it is. */
export function once(so: (p: Page) => boolean): Promise<void> {
  return so(store.state.sync.page) ? Promise.resolve() : new Promise((go) => { waiting.add({ so, go }); });
}
