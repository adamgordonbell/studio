/**
 * Insecure-context crypto fallbacks (2026-07-18 incident).
 *
 * Browsers gate `crypto.randomUUID` and `crypto.subtle` behind SECURE contexts.
 * The FST client can be served over plain HTTP on a custom host (not localhost), NOT secure —
 * so both were undefined there: every optimistic edit's builder threw
 * "randomUUID is not a function" and silently fell back to the ~1s round-trip,
 * and (had it gotten further) the hash-confirm would have thrown on subtle.
 * These tests exercise the fallbacks by deleting the globals, exactly as an
 * insecure context presents them.
 */
import { describe, it, expect, afterEach } from "vitest";
import { createHash, webcrypto } from "node:crypto";
import { makeTau } from "../lib/doc-helpers.js";
import { uuid } from "../lib/doc-ids.js";
import { hashDocAsync, serializeDoc } from "../lib/hash-doc.js";
import type { DescriptDocument } from "../lib/types.js";

const realCrypto = globalThis.crypto;

/** An insecure-context stand-in: getRandomValues only — no randomUUID, no subtle. */
function goInsecure(): void {
  const stub = { getRandomValues: webcrypto.getRandomValues.bind(webcrypto) };
  Object.defineProperty(globalThis, "crypto", { value: stub, configurable: true });
}
afterEach(() => {
  Object.defineProperty(globalThis, "crypto", { value: realCrypto, configurable: true });
});

describe("uuid() in an insecure context", () => {
  it("produces spec-shaped v4 uuids without crypto.randomUUID", () => {
    goInsecure();
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const u = uuid();
      expect(u).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      seen.add(u);
    }
    expect(seen.size).toBe(200);
  });

  it("makeTau works without crypto.randomUUID (the optimistic-cut builder path)", () => {
    goInsecure();
    const tau = makeTau({ text: "hi", duration: 1 });
    expect(tau.id).toMatch(/^[0-9a-f]{8}-/);
  });
});

describe("hashDocAsync in an insecure context", () => {
  it("pure-JS SHA-1 is byte-identical to node's (the server's algorithm)", async () => {
    const docs = [
      { compositions: [] },
      { a: "x".repeat(55) },      // padding boundary: 55 bytes + 0x80 fills a block
      { a: "x".repeat(56) },      // forces a second block
      { big: "y".repeat(100_000), nested: { z: [1, 2, 3] } },
    ] as unknown as DescriptDocument[];
    for (const doc of docs) {
      const expected = createHash("sha1").update(serializeDoc(doc)).digest("hex");
      goInsecure();
      expect((globalThis.crypto as Crypto).subtle, "stub must not expose subtle").toBeUndefined();
      const got = await hashDocAsync(doc);
      Object.defineProperty(globalThis, "crypto", { value: realCrypto, configurable: true });
      expect(got).toBe(expected);
    }
  });
});
