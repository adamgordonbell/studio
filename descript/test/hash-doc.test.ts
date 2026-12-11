/**
 * hash-doc.test.ts — the shared doc-hash identity (migration-research/12 B6.1, risk R4).
 *
 * The Chunk 2 confirm tripwire rests on the client's Web-Crypto hash and the server's Node
 * `createHash` producing the SAME digest for the SAME post-apply doc. This pins that:
 * `hashDocAsync` (the browser path, run here under Node ≥19's globalThis.crypto.subtle) must
 * equal the server's `createHash("sha1").update(serializeDoc(doc)).digest("hex")`, and a
 * one-field mutation must change it. Both route through the ONE `serializeDoc` — the only
 * place key order (the determinism bet) is decided.
 */
import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as zlib from "node:zlib";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { serializeDoc, hashDocAsync } from "../lib/hash-doc.js";
import type { DescriptDocument } from "../lib/types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, "fixtures", "ui-edit", "document.json.gz");

// The exact identity the server computes inline (fst-serve's hashDoc), reproduced here.
const serverHash = (doc: DescriptDocument): string =>
  createHash("sha1").update(serializeDoc(doc)).digest("hex");

function loadFixtureDoc(): DescriptDocument {
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(fixture)).toString("utf8")) as DescriptDocument;
}

describe("hash-doc — one hash identity across the crypto backends", () => {
  it("the client (subtle) hash equals the server (createHash) hash on the real fixture doc", async () => {
    const doc = loadFixtureDoc();
    const client = await hashDocAsync(doc);
    expect(client).toBe(serverHash(doc));
    expect(client).toMatch(/^[0-9a-f]{40}$/); // SHA-1 hex
  });

  it("equals on a small parsed doc too (backend parity, not a fixture artifact)", async () => {
    const doc = JSON.parse(JSON.stringify({ a: 1, nested: { b: [1, 2, 3], c: "x" } })) as DescriptDocument;
    expect(await hashDocAsync(doc)).toBe(serverHash(doc));
  });

  it("a one-field mutation changes the hash", async () => {
    const doc = loadFixtureDoc();
    const before = await hashDocAsync(doc);
    const mutated = JSON.parse(serializeDoc(doc)) as DescriptDocument & { __tripwire?: number };
    mutated.__tripwire = 1;
    const after = await hashDocAsync(mutated);
    expect(after).not.toBe(before);
    expect(after).toBe(serverHash(mutated));
  });

  it("serializeDoc is a plain JSON.stringify (the one canonical byte production)", () => {
    const doc = JSON.parse(JSON.stringify({ z: 1, a: 2 })) as DescriptDocument;
    expect(serializeDoc(doc)).toBe(JSON.stringify(doc)); // key order preserved as inserted
  });
});
