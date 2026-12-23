/**
 * doc-ids.ts — the ids of a document: which are in use, and every way a new one is made.
 *
 * The app refuses a document in which two objects share an id, and an edit addressed by an id that
 * two clips have lands on the wrong one. So a new clip, marker, card, layer, scene or media ref
 * gets its id from `DocIds`, which cannot hand out one the document has.
 *
 *   in      a document (or parts of one about to join it)
 *   out     ids nothing in it has
 *   owns    how a seed becomes an id, how a clash is salted, how a copied scene's ids are renewed
 *   not     edits, words, the resolved project
 *
 * Browser-clean: Web Crypto's `getRandomValues` only (see `uuid`).
 */
import { plainOf } from "./plain.js";
import { WHOLE_DOCUMENT, entitiesOnly, walkIds, type Decl } from "./doc-references.js";
import type { Composition, DescriptDocument, PinScene } from "./types.js";
import { must } from "./maps.js";

/** crypto.randomUUID where available, spec-shaped v4 via getRandomValues elsewhere.
 *  `crypto.randomUUID` is SECURE-CONTEXT-ONLY in browsers: absent on plain-HTTP custom hosts like
 *  http://tools.example/audio-editor/ (it silently broke every optimistic edit there, 2026-07-18).
 *  `getRandomValues` has no such restriction. Same for `crypto.subtle`: see lib/hash-doc.ts. */
export function uuid(): string {
  const c = globalThis.crypto;
  if (typeof c.randomUUID === "function") return c.randomUUID();
  const b = new Uint8Array(16);
  c.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
}

/**
 * A stable, well-formed UUID derived from `seed` — same seed always yields the same id,
 * on any engine (browser or Node), with no randomness. NOT cryptographic; it exists so two
 * INDEPENDENT applies of the same edit (the client's optimistic apply and the server's
 * authoritative apply — migration-research/12 B3/R4) mint IDENTICAL ids for any node the
 * apply pipeline creates from a stable anchor, so their post-apply docs are byte-identical
 * and the hash-confirm tripwire matches. Formatted as an RFC-4122 v5-shaped UUID
 * (version nibble 5, RFC variant) so it validates like any other component id.
 */
export function deterministicId(seed: string): string {
  // Four salted FNV-1a passes → 128 bits. imul keeps the multiply 32-bit and identical
  // across V8/JSC, so the digest is engine-stable.
  const words: string[] = [];
  for (let k = 0; k < 4; k++) {
    let h = (0x811c9dc5 ^ Math.imul(k + 1, 0x9e3779b1)) >>> 0;
    for (let i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    words.push((h >>> 0).toString(16).padStart(8, "0"));
  }
  const hex = words.join("").split("");
  hex[12] = "5"; // version 5 (name-based)
  hex[16] = "8"; // RFC 4122 variant
  const s = hex.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`;
}

/**
 * The seed's id, or the first salted one nothing in `taken` has; added to `taken`. A seed alone is
 * not collision-proof: the first piece of a split keeps the clip's id, so splitting the same region
 * twice seeds the same ids while the first split's pieces are still there (that once doubled ids on
 * a real project and shifted a lane by 232 s). Two applies over the same document salt alike.
 */
export function uniqueId(seed: string, taken: Set<string>): string {
  let id = deterministicId(seed);
  for (let salt = 1; taken.has(id); salt++) id = deterministicId(`${seed}|salt${salt}`);
  taken.add(id);
  return id;
}

const ENTITIES = must(entitiesOnly(WHOLE_DOCUMENT), "object in the document's shape");

/** The id of every object in the document, whatever kind it is. */
export function idsInUse(doc: DescriptDocument): Set<string> {
  const ids = new Set<string>();
  walkIds(ENTITIES, plainOf(doc), (_decl, id) => ids.add(id));
  return ids;
}

/** Where new ids come from while a document is edited. The ids in use are read when first needed
 *  and kept up with what is minted; an edit that removes objects says so. */
export class DocIds {
  private ids?: Set<string>;
  constructor(private readonly doc: DescriptDocument) {}
  private get taken(): Set<string> {
    return (this.ids ??= idsInUse(this.doc));
  }
  has(id: string): boolean {
    return this.taken.has(id);
  }
  /** The id `seed` stands for (`uniqueId`): the same on every apply of the same edit. */
  readonly mint = (seed: string): string => uniqueId(seed, this.taken);
  /** A random one, for an edit that only the server applies. */
  readonly fresh = (): string => {
    let id = uuid();
    while (this.taken.has(id)) id = uuid();
    this.taken.add(id);
    return id;
  };
  /** An object that was gone is back, by the id it had. */
  claim(id: string): void {
    this.taken.add(id);
  }
  /** The object with this id is gone. */
  release(id: string): void {
    this.ids?.delete(id);
  }
  /** Objects went, or came with ids of their own: read the document again when next asked. */
  reread(): void {
    this.ids = undefined;
  }

  /** Objects about to join the document, whose ids came from outside: one that is taken gets
   *  another, and what names it within `parts` follows. `parts` has the shape of a document. */
  adopt(parts: Partial<DescriptDocument>): void {
    const renamed = renew(WHOLE_DOCUMENT, parts, (id) => {
      if (this.taken.has(id)) return this.mint(id);
      this.taken.add(id);
      return id;
    });
    follow(WHOLE_DOCUMENT, parts, renamed);
  }

  /** A copied composition and the copied layers it plays: every object in them gets an id of its
   *  own, and every reference among them follows. A reference to what was not copied (a recording,
   *  a track, a speaker) stays. */
  renewCopy(compositions: Composition[], pinScenes: PinScene[]): void {
    const copy = { compositions, pinScenes };
    follow(WHOLE_DOCUMENT, copy, renew(WHOLE_DOCUMENT, copy, this.fresh));
  }
}

/** Ids that name a group, not an object: everything that has one gets the same new one. */
const GROUPS = new Set(["linkGroup"]);

/** Give every object in `node` the id `idFor` its old one; the old → new of those that changed. */
function renew(decl: Decl, node: unknown, idFor: (id: string) => string): Map<string, string> {
  const renamed = new Map<string, string>();
  walkIds(decl, node, (d, id, holder, key) => {
    if (d.kind !== "entity") return;
    const to = (GROUPS.has(d.type) ? renamed.get(id) : undefined) ?? idFor(id);
    if (to === id) return;
    renamed.set(id, to);
    holder[key] = to;
  });
  return renamed;
}

function follow(decl: Decl, node: unknown, renamed: ReadonlyMap<string, string>): void {
  if (renamed.size === 0) return;
  walkIds(decl, node, (d, id, holder, key) => {
    const to = d.kind === "ref" ? renamed.get(id) : undefined;
    if (to) holder[key] = to;
  });
}
