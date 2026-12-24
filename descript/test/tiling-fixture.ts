/** tiling-fixture.ts — labels for a test, from the tiles that matter: silence everywhere else. */
import type { Clocked, TrackT } from "../lib/clock-types.js";
import { labelCoverage, type Labeling, type Tilings } from "../lib/labels.js";
import { identitySeg } from "../lib/coordinate-clock.js";
import { editedTiling, recordedTiling, Tiling, type EditedTiling, type Tile, type WordFacts } from "../lib/tiling.js";

/** `[kind, start, end, word?]`, or a tile written out. */
export type Written = readonly [kind: string, start: number, end: number, w?: string] | ({ kind: string; w?: string; start: number; end: number; startR?: number; endR?: number } & WordFacts);

/** The tiles as a file holds them, from 0 to `end`. */
export function tilesTo<C extends Clocked = TrackT>(end: number, ...tiles: Written[]): Tile<C>[] {
  const all = tiles.map((t) => ("kind" in t ? { w: "", ...t } : { kind: t[0], w: t[3] ?? (t[0] === "word" ? "w" : ""), start: t[1], end: t[2] })).sort((a, b) => a.start - b.start);
  const out: object[] = [];
  let at = 0;
  for (const t of [...all, { start: Math.max(end, all.at(-1)?.end ?? 0), end: NaN }]) {
    if (t.start > at) out.push({ kind: "silence", w: "", start: at, end: t.start });
    if ("kind" in t) out.push(t);
    at = t.end;
  }
  return out as Tile<C>[];
}
export const tilingTo = <C extends Clocked = TrackT>(end: number, ...tiles: Written[]): Tiling<C> => Tiling.of<C>(tilesTo<C>(end, ...tiles));
/** The labels of a recording its track plays whole, both ways. */
export function uneditedTilings(tiling: Tiling<TrackT>): Tilings {
  const recorded = recordedTiling(tiling.tiles);
  return { recorded, edited: editedTiling(recorded, [identitySeg("r", Infinity)], "r") };
}
/** Tiles as a track that plays its whole recording has them. */
export const playedTo = (end: number, ...tiles: Written[]): EditedTiling => uneditedTilings(tilingTo(end, ...tiles)).edited;
/** Labels as the loader hands them out, for a recording of `duration` s. */
export const labelingOf = (tiling: Tiling<TrackT>, duration?: number): Labeling => ({ tilings: uneditedTilings(tiling), refused: null, origin: {}, file: "written", state: "fresh", coverage: labelCoverage(tiling, duration) });
