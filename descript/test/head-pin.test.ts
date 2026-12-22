/**
 * head-pin.test.ts — a job's result is cached only on the head it started on (lib/fst/head-pin.ts).
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cacheIfCurrent, lintPinned, pinHead } from "../lib/fst/head-pin";
import { readLintCache, writeLintCache } from "../lib/fst/lint-cache";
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

// ensureLint in cli/fst-serve.ts: the disk cache is keyed by the document the lint started on
describe("lintPinned", () => {
  type Head = { rawDoc: DescriptDocument; scopeGen: number; words: string | null };
  const edit = (L: Head) => { L.rawDoc = doc(); L.words = "new"; };
  /** Lint a head whose shared words are "old"; `edits` says when an edit lands. */
  const run = async (edits: "never" | "while decoding" | "while linting", shared: string | null = "old") => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fst-lint-pinned-"));
    try {
      const L: Head = { rawDoc: doc(), scopeGen: 0, words: shared };
      const head = pinHead(L);
      if (edits === "while decoding") edit(L);
      const result = await lintPinned(head, {
        words: { shared: () => L.words, ofDocument: async () => "old", keep: (w) => (L.words = w) },
        lint: async (words) => {
          if (edits === "while linting") edit(L);
          return [`lint with the ${words} words`];
        },
        store: (issues) => writeLintCache("p", "key of the old document", issues, dir),
      });
      return { result, onDisk: readLintCache("p", "key of the old document", dir), words: L.words };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const right = ["lint with the old words"];

  it("nothing moved: linted with the shared words and kept on disk", async () => {
    expect(await run("never")).toEqual({ result: right, onDisk: right, words: "old" });
  });
  it("no words yet: they are worked out and kept", async () => {
    expect(await run("never", null)).toEqual({ result: right, onDisk: right, words: "old" });
  });
  it("an edit during the decode: not linted with the new words, nothing on disk, the new words left alone", async () => {
    expect(await run("while decoding")).toEqual({ result: right, onDisk: null, words: "new" });
  });
  it("an edit during the lint: the caller gets it, the disk does not", async () => {
    expect(await run("while linting")).toEqual({ result: right, onDisk: null, words: "new" });
  });
});
