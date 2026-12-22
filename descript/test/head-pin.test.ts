/**
 * head-pin.test.ts — a job's result is cached only on the head it started on (lib/fst/head-pin.ts).
 */
import { describe, it, expect } from "vitest";
import { pinHead } from "../lib/fst/head-pin";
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
