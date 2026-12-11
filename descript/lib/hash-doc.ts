/**
 * hash-doc.ts — the ONE document-hash identity, shared by the server and the browser
 * client (migration-research/12 B6.1, risk R4).
 *
 * The sync plane's confirm tripwire (Chunk 2) rests on the server and the client producing
 * a byte-identical hash of the SAME post-apply doc. That identity has two parts:
 *
 *   1. `serializeDoc(doc)` — the canonical byte production, `JSON.stringify(doc)`. This is
 *      the LOAD-BEARING, fragile half (R4): the hash only matches because both docs descend
 *      from the same `JSON.parse` through the same immer pipeline, so their key INSERTION
 *      ORDER is identical and `JSON.stringify` emits identical bytes. Anything that rebuilds
 *      a doc object with different key order (a hand-constructed object, a key-reordering
 *      spread, a map→object conversion) hash-diverges and fires a false tripwire. Keeping
 *      this in ONE place is exactly the "never create two lookalike hashers" rule — there is
 *      a single serialization, imported by both sides, not two `JSON.stringify` copies that
 *      can drift apart.
 *   2. SHA-1 of those bytes, hex. A standard primitive: identical for identical input across
 *      backends, so the server's Node `createHash("sha1")` and the browser's
 *      `crypto.subtle.digest("SHA-1", …)` return the same digest.
 *
 * Why the crypto primitive is not itself centralized into one call: the server needs a
 * SYNCHRONOUS hash (headHash is read inline in the /doc response, the SSE hello/applied
 * pokes, and the undo-handoff fingerprint), which only Node's `createHash` provides;
 * `crypto.subtle` is async-only. And this module is imported by the browser bundle, which
 * hard-fails on any `node:*` import (the node-builtin gate) — so it must stay browser-clean
 * and cannot `import "node:crypto"`. The resolution: this module owns `serializeDoc` (the
 * only part that can drift) plus the async Web-Crypto path for the client; the server imports
 * `serializeDoc` and feeds it to its own sync `createHash`. Both hash the same bytes with the
 * same algorithm, so `hashDocAsync(doc)` (here) and `createHash("sha1").update(serializeDoc(doc))`
 * (server) are provably equal — the vitest in test/hash-doc.test.ts pins that equality.
 */

import type { DescriptDocument } from "./types.js";

/** The canonical byte production the hash is taken over. Both sides MUST route through this
 *  one function — the key order it emits is the whole determinism bet (R4). */
export function serializeDoc(doc: DescriptDocument): string {
  return JSON.stringify(doc);
}

/** Lowercase-hex of a byte buffer. */
function toHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

/** Pure-JS SHA-1 for insecure contexts, where `crypto.subtle` is undefined (browsers gate
 *  Web Crypto's subtle API behind secure contexts; a plain-HTTP custom host like http://tools.example/audio-editor/
 *  is not one — the same restriction that hid crypto.randomUUID, see lib/doc-helpers.ts).
 *  Standard FIPS 180-1; byte-identical to subtle.digest("SHA-1"). */
function sha1Js(bytes: Uint8Array): ArrayBuffer {
  const ml = bytes.length;
  const withOne = ml + 1;
  const padded = new Uint8Array(Math.ceil((withOne + 8) / 64) * 64);
  padded.set(bytes);
  padded[ml] = 0x80;
  const dv = new DataView(padded.buffer);
  const bitLen = ml * 8;
  dv.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000));
  dv.setUint32(padded.length - 4, bitLen >>> 0);
  let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
  const w = new Int32Array(80);
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getInt32(off + i * 4);
    for (let i = 16; i < 80; i++) { const n = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]; w[i] = (n << 1) | (n >>> 31); }
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let i = 0; i < 80; i++) {
      let f: number, k: number;
      if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0;
      e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0; h4 = (h4 + e) | 0;
  }
  const out = new ArrayBuffer(20);
  const ov = new DataView(out);
  ov.setInt32(0, h0); ov.setInt32(4, h1); ov.setInt32(8, h2); ov.setInt32(12, h3); ov.setInt32(16, h4);
  return out;
}

/** SHA-1 hex of the doc's canonical serialization, via Web Crypto (`globalThis.crypto.subtle`)
 *  where available, pure-JS SHA-1 in insecure contexts (subtle is secure-context-only in
 *  browsers). Async because `subtle.digest` is; the client awaits it before comparing against
 *  the server's confirm. Identical output to the server's sync
 *  `createHash("sha1").update(serializeDoc(doc)).digest("hex")` (same bytes, same algorithm). */
export async function hashDocAsync(doc: DescriptDocument): Promise<string> {
  const bytes = new TextEncoder().encode(serializeDoc(doc));
  const subtle = globalThis.crypto?.subtle;
  const digest = subtle ? await subtle.digest("SHA-1", bytes) : sha1Js(bytes);
  return toHex(digest);
}
