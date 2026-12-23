/**
 * edge-freedom.ts — is a word's edge free: does the speech stop there, so a cut there is clean?
 *
 * Two definitions are in use and they disagree on 7-20% of edges, so a caller names the one it means.
 * `neighbour`: the tile beside the word is no word. `level`: the sound at the edge is within `freeDb` of
 * the noise floor. A word that runs softly into the next is free by level only; one that ends on a loud
 * breath, or whose own tail the tile cuts short, is free by neighbour only. (No Node: the client draws by it.)
 */

import type { EdgeKind } from "./tiling.js";

export interface WordEdge {
  /** what is beside it (`startKind` / `endKind`), and dB over the noise floor there (`startDb` / `endDb`) */
  kind?: EdgeKind;
  db?: number;
}

/** An edge the measure does not cover is free by neighbour if `unknownDb` clears it, and never by level. */
export function freeEdge(by: "neighbour", e: WordEdge, unknownDb: number): boolean;
export function freeEdge(by: "level", e: WordEdge, freeDb: number): boolean;
export function freeEdge(by: "neighbour" | "level", e: WordEdge, db: number): boolean {
  if (by === "level") return e.db !== undefined && e.db < db;
  return e.kind !== undefined ? e.kind !== "word" : e.db !== undefined && e.db <= db;
}
