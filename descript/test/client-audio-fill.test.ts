/** What audio the browser keeps and in which order it is fetched: client/audio-store.ts and client/audio-fill.ts. */
import { describe, expect, it } from "vitest";
import { pageKey, toEvict } from "../client/audio-store.js";
import { fill, once, windowsFrom, type FillDeps, type LanePage } from "../client/audio-fill.js";
import { PreviewBufferCache, type KeptAudio } from "../client/preview-player.js";
import { PAGE_BYTES } from "../client/reality-buffers.js";

const p = (key: string): LanePage => ({ ref: "R", lane: 0, page: 0, key });

describe("what is kept", () => {
  it("a page is named by its recording: another recording, another name; none, no name", () => {
    expect(pageKey("a", 3)).not.toBe(pageKey("b", 3));
    expect(pageKey("a", 3)).not.toBe(pageKey("a", 4));
    expect([pageKey(null, 3), pageKey(undefined, 3)]).toEqual([null, null]);
  });
  it("the longest unused goes first, and no more than has to", () => {
    const kept = [{ key: "new", at: 3, size: 40 }, { key: "old", at: 1, size: 40 }, { key: "mid", at: 2, size: 10 }];
    expect(toEvict(kept, 10, 100)).toEqual([]);
    expect(toEvict(kept, 11, 100)).toEqual(["old"]);
    expect(toEvict(kept, 60, 100)).toEqual(["old", "mid"]);
  });
});

describe("the order", () => {
  it("from the window the head is in to the end, then from the start", () => {
    const minute = (c: number): number => Math.min(250, c + 60);
    expect(windowsFrom(130, 250, minute)).toEqual([120, 180, 240, 0, 60]);
    expect(windowsFrom(250, 250, minute)[0]).toBe(240);
    expect(windowsFrom(0, 0, minute)).toEqual([]);
    expect(windowsFrom(50, 250, (c) => c < 45 ? 45 : minute(c)), "one that ends early").toEqual([45, 105, 165, 225, 0]);
  });
  it("a page needed twice is fetched where it is needed first", () => {
    expect(once([p("a"), p("b"), p("a"), p("c")]).map((x) => x.key)).toEqual(["a", "b", "c"]);
  });
});

describe("fill", () => {
  /** Runs it until it has waited `stopAt` ms, which is where the test ends it. */
  async function run(keys: string[], over: Partial<FillDeps> & { stopAt: number; answer?: (key: string, nth: number) => boolean }) {
    const held = new Set<string>(), asked: string[] = [], waits: number[] = [], shown: string[] = [];
    const deps: FillDeps = {
      wanted: () => keys.map(p), holds: (k) => held.has(k), busy: () => false, room: 99, show: (d, of) => void shown.push(`${d}/${of}`),
      fetch: (x) => { asked.push(x.key); if (over.answer && !over.answer(x.key, asked.length)) return Promise.reject(new Error("line")); held.add(x.key); return Promise.resolve(); },
      wait: (ms) => { waits.push(ms); return ms === over.stopAt ? Promise.reject(new Error("end")) : Promise.resolve(); },
      ...over,
    };
    await fill(deps).catch((e: Error) => { if (e.message !== "end") throw e; });
    return { asked, waits, shown };
  }
  it("one after another, saying how far it is; then it waits for an edit to bring something new", async () => {
    expect(await run(["a", "b"], { stopAt: 5000 })).toEqual({ asked: ["a", "b"], waits: [5000], shown: ["0/2", "1/2", "2/2"] });
  });
  it("a failed fetch is tried again, later each time, and the count starts over once one comes", async () => {
    const r = await run(["a", "b"], { stopAt: 5000, answer: (_k, nth) => ![1, 2, 4].includes(nth) });
    expect([r.asked, r.waits]).toEqual([["a", "a", "a", "b", "b"], [2000, 4000, 2000, 5000]]);
  });
  it("it stays off the line while a play waits for its audio", async () => {
    let n = 0;
    expect((await run(["a"], { stopAt: 5000, busy: () => n++ < 2 })).waits).toEqual([250, 250, 5000]);
  });
  it("it fetches no more than fits, or it would put out its own", async () => {
    expect((await run(["a", "b", "c"], { stopAt: 5000, room: 2 })).asked).toEqual(["a", "b"]);
  });
  it("it ends when the browser keeps nothing", async () => {
    const r = await run(["a", "b"], { stopAt: 5000, fetch: () => Promise.resolve(), holds: () => false });
    expect(r.waits).toEqual([]);
  });
});

describe("PreviewBufferCache with kept audio", () => {
  const ctx = { decodeAudioData: () => Promise.resolve({}) } as unknown as AudioContext;
  function make(size: number, ok = true) {
    const store = new Map<string, ArrayBuffer>();
    let asked = 0;
    const kept: KeptAudio = { key: (ref, lane, s0) => `${ref}${lane}@${s0}`, get: (k) => Promise.resolve(store.get(k) ?? null), put: (k, b) => { store.set(k, b); return Promise.resolve(true); } };
    const answer = (): Promise<Response> => { asked++; return Promise.resolve(new Response(new Uint8Array(size), { status: ok ? 200 : 500 })); };
    return { store, asked: () => asked, tab: () => new PreviewBufferCache(ctx, 8, answer, kept) };
  }
  it("a page downloaded in one tab is not downloaded in the next", async () => {
    const m = make(PAGE_BYTES);
    await m.tab().ensure("R", "page:1", 30, 60, 2, { raw: true });
    await m.tab().ensure("R", "page:1", 30, 60, 2, { raw: true });
    expect([m.asked(), [...m.store.keys()]]).toEqual([2, ["R0@30", "R1@30"]]);
  });
  it("a short reply, a refusal and a rendered window are not kept", async () => {
    const short = make(PAGE_BYTES - 2), refused = make(PAGE_BYTES, false), rendered = make(PAGE_BYTES);
    await short.tab().ensure("R", "page:0", 0, 30, 2, { raw: true });
    await expect(refused.tab().ensure("R", "page:0", 0, 30, 2, { raw: true })).rejects.toThrow("no lanes");
    await rendered.tab().ensure("R", "x", 0, 30, 2);
    expect([short, refused, rendered].map((m) => m.store.size)).toEqual([0, 0, 0]);
  });
});
