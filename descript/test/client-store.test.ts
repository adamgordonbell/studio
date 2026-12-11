/**
 * client-store.test.ts — the hand-rolled store's coalescing contract (migration/12 A1, A8-2).
 *
 * The store is the client's only mutable module state; its one non-obvious guarantee is
 * that N synchronous `update`s produce exactly ONE change notification per microtask,
 * carrying the union of dirtied slices, and only to subscribers of those slices.
 */
import { describe, it, expect, vi } from "vitest";
import { store, type Slice } from "../client/store.js";

const tick = () => Promise.resolve(); // one microtask boundary

describe("store — microtask-coalesced notify", () => {
  it("collapses N updates in one turn into a single change with the dirty-slice union", async () => {
    const seen: ReadonlySet<Slice>[] = [];
    const off = store.subscribe(["doc", "sync", "session"], (d) => seen.push(d));

    store.update("doc", (d) => (d.seq = 1));
    store.update("doc", (d) => (d.seq = 2));
    store.update("sync", (s) => (s.frozen = true));

    expect(seen).toHaveLength(0); // nothing fired synchronously
    await tick();
    expect(seen).toHaveLength(1); // one coalesced notify
    expect([...seen[0]].sort()).toEqual(["doc", "sync"]); // union of dirtied slices, not session
    expect(store.state.doc.seq).toBe(2); // last writer wins on the field

    off();
  });

  it("only wakes subscribers of a dirtied slice", async () => {
    const docCb = vi.fn();
    const sessionCb = vi.fn();
    const offDoc = store.subscribe(["doc"], docCb);
    const offSession = store.subscribe(["session"], sessionCb);

    store.update("doc", (d) => (d.hash = "abc"));
    await tick();

    expect(docCb).toHaveBeenCalledTimes(1);
    expect(sessionCb).not.toHaveBeenCalled();

    offDoc();
    offSession();
  });

  it("fires again on a later microtask (the schedule flag resets)", async () => {
    const cb = vi.fn();
    const off = store.subscribe(["session"], cb);

    store.update("session", (s) => (s.comp = "draft4"));
    await tick();
    store.update("session", (s) => (s.comp = "adam and don"));
    await tick();

    expect(cb).toHaveBeenCalledTimes(2);
    off();
  });

  it("stops notifying after unsubscribe", async () => {
    const cb = vi.fn();
    const off = store.subscribe(["doc"], cb);
    off();

    store.update("doc", (d) => (d.seq = 99));
    await tick();

    expect(cb).not.toHaveBeenCalled();
  });

  it("exposes the __state debug snapshot detached from the live state", async () => {
    const dump = (globalThis as unknown as { __state: () => typeof store.state }).__state;
    store.update("sync", (s) => (s.selfHeadMoves = 42));
    await tick();
    const snap = dump();
    expect(snap.sync.selfHeadMoves).toBe(42);
    snap.sync.selfHeadMoves = 0; // mutating the snapshot must not touch live state
    expect(store.state.sync.selfHeadMoves).toBe(42);
  });
});
