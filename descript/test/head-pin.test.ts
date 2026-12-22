/**
 * head-pin.test.ts — a job's result is cached only on the head it started on (lib/fst/head-pin.ts).
 */
import { describe, it, expect } from "vitest";
import { cacheIfCurrent, pinHead } from "../lib/fst/head-pin";
import type { DescriptDocument } from "../lib/types";

const doc = () => ({}) as DescriptDocument;

describe("pinHead", () => {
  it("is current until something moves", () => {
    const pin = pinHead({ rawDoc: doc(), scopeGen: 3 });
    expect([pin.current(), pin.sameScope()]).toEqual([true, true]);
  });
  it("a new document: same scope, not current", () => {
    const L = { rawDoc: doc(), scopeGen: 0 };
    const pin = pinHead(L);
    L.rawDoc = doc();
    expect([pin.current(), pin.sameScope()]).toEqual([false, true]);
  });
  it("a re-scope: neither", () => {
    const L = { rawDoc: doc(), scopeGen: 0 };
    const pin = pinHead(L);
    L.scopeGen++;
    expect([pin.current(), pin.sameScope()]).toEqual([false, false]);
  });
  it("a job given a document the head has already left is never current", () => {
    const pin = pinHead({ rawDoc: doc(), scopeGen: 0 }, doc());
    expect([pin.current(), pin.sameScope()]).toEqual([false, true]);
  });
});

// ensureTrackEnergy in cli/fst-serve.ts: words read from the document, kept until the next edit drops them
describe("cacheIfCurrent", () => {
  type Head = { rawDoc: DescriptDocument; scopeGen: number; words: string | null };
  /** run a job during which `meanwhile` happens to the head */
  const run = async (meanwhile: (L: Head) => void) => {
    const L: Head = { rawDoc: doc(), scopeGen: 0, words: null };
    let finish!: (words: string) => void;
    const made = cacheIfCurrent(L, () => new Promise<string>((ok) => (finish = ok)), (w) => (L.words = w));
    meanwhile(L);
    finish("from the head it started on");
    return { made: await made, cached: L.words };
  };
  const made = "from the head it started on";

  it("caches the result when nothing moved", async () => {
    expect(await run(() => {})).toEqual({ made, cached: made });
  });
  it("an edit while it runs: the caller gets the result, the cache stays dropped", async () => {
    expect(await run((L) => { L.rawDoc = doc(); L.words = null; })).toEqual({ made, cached: null });
  });
  it("a re-scope while it runs: the same", async () => {
    expect(await run((L) => { L.scopeGen++; L.words = null; })).toEqual({ made, cached: null });
  });
  it("words already cached for the new head are left alone", async () => {
    expect(await run((L) => { L.rawDoc = doc(); L.words = "from the new head"; })).toEqual({ made, cached: "from the new head" });
  });
});
