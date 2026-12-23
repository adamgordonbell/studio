/**
 * peaks.ts — the fold/source waveform tile cache + bounded fetch scheduler, extracted
 * from the FST client (migration-research/12 A5).
 *
 * The tiles are keyed by the SOURCE (sequence) clock, which comp-level edits (cut/trim/
 * delete-range/remove-pool) don't change — so those edits KEEP their tiles across a
 * reconcile (no full-canvas blank+repaint). Track-level edits (redact/restore/silence-
 * range/spread) and undo/redo change the sequence audio, so they call `invalidate("all")`.
 * That comp-vs-track decision is client/edit-effects.ts, made from the applied op's type
 * (12 Part C, risk R5), not guessed after a refresh.
 *
 * A tile's kind (TileKind) decides which cache holds it and what shape its data has; callers
 * go through getTile/putTile with the kind and never pick a cache themselves. The caches are
 * exported for the tests. `invalidate` clears them IN PLACE — it never reassigns.
 */

import { u } from "./mount.js";
import type { PeakBin, BlendBin } from "../lib/audio/buffer-math.js";
import type { RouteResponse } from "../lib/fst/routes.js";

/** What a cached tile of each kind holds. The kind is the first field of its tile key. */
interface TileShapes {
  /** fold lane, a visible cut: mixed /peaks of the clip's ref (no track), on the clip's own clock */
  p: PeakBin[];
  /** fold lane, a kept clip: /blendpeaks (min, max, per-track energy), on the clip's own clock */
  b: BlendBin[];
  /** source lane, one mic: /peaks?track=, on the ref's clock (sequence time for a sequence ref) */
  s: PeakBin[];
  /** source lane, one mic's file audio under a redact: /peaks?track=&raw=1, on the file's clock */
  sr: PeakBin[];
  /** source lane spectrogram: /spectro cells, a flat timeBins * bands array of dB bytes */
  S: Uint8Array;
  /** chain view lane (client/chain/main.ts): the `peaks` of /chain/<ep>/peaks */
  c: PeakBin[];
}
export type TileKind = keyof TileShapes;
export type TileData<K extends TileKind> = TileShapes[K];
/** The editor's kinds (everything but the chain view's). */
export type EditorTileKind = Exclude<TileKind, "c">;
/** Waveform tiles of the editor: everything but the spectrogram. */
export type WaveTileKind = Exclude<EditorTileKind, "S">;

/** Peak or RMS envelope, as the editor writes it in a tile key. */
export type WaveMode = "p" | "r";
/** The last field of a tile key: the band count for a spectrogram, the envelope mode otherwise
 *  (the chain view writes its own "peak"/"rms"). */
interface TileModes { p: WaveMode; b: WaveMode; s: WaveMode; sr: WaveMode; S: number; c: string }
export type TileMode<K extends TileKind> = TileModes[K];

/** A GET /labels reply (labels already lifted onto the sequence clock server-side). */
export type LabelsReply = RouteResponse<"/labels">;

/** tile-key -> [min,max] bins: kinds p, s, sr, c. */
export const peakCache: Record<string, PeakBin[]> = {};
/** tile-key -> speaker-blend envelope bins: kind b. */
export const blendCache: Record<string, BlendBin[]> = {};
/**
 * tile-key -> spectrogram cells: kind S.
 *
 * Cells are dB rather than pixels, so palette/contrast changes repaint straight out of
 * this cache with no refetch.
 */
export const spectroCache: Record<string, Uint8Array> = {};

// ── Fixed-grid tiles (waveform-flash root fix) ──────────────────────────────
// Tiles are quantized to an ABSOLUTE grid on the source clock, so scroll (which slides the
// visible source window) reuses whatever tiles already cover the newly-visible span — only
// the truly-uncovered tiles fetch. Zoom is bucketed to discrete log2 steps, so a continuous
// wheel-zoom that stays inside a bucket reuses every tile (zero fetch), and a bucket crossing
// still draws immediately from the nearest cached bucket (scaled) while the right-bucket tiles
// arrive. Neither axis re-derives a viewport-shaped key that changes every pixel of motion —
// that per-pixel key churn was the flash.
//
// A tile is a constant BIN BUDGET, not a constant time span. It used to be the other way
// round — 2.0s per tile at every zoom — which made the tile COUNT scale with the visible span:
// the full-comp view of one episode (3120s at bucket 0) wanted 1561 tiles per ref per mode, each
// returning 2 bins. At a fixed budget the same view is 7 tiles of 512 bins.
//
// MEASURED, sweeping the whole comp against the live server over one keep-alive connection:
// 1561 tiles = 405ms / 136KB, 7 tiles = 234ms / 154KB. So the SERVER-side saving is real but
// modest (~1.7x — the same audio has to be read either way, and a warm sequential sweep makes
// each small request cheap). The request COUNT is the point: every tile also costs the client
// a fetch, a JSON.parse, a cache write, an LRU bump and a repaint schedule, and the fetch queue
// is 6 deep — so the old shape is ~260 sequential rounds of that against 2. Do not quote a
// client-side speedup here until someone measures one in a browser; what is proven is 1561 → 7.
//
// TILE_BINS is the server `n` at every bucket; the tile's WIDTH is what varies
// (tileSec = TILE_BINS / binsPerSec). Both are powers of two, so a coarser bucket's tile
// boundaries land exactly on a finer bucket's — one coarse tile contains exactly 2**k finer
// ones. That alignment is what the stale-while-revalidate fallback rests on (see nearestTile).
//
// DPR is a DEVICE-pixel concern and stays out of the tile math entirely — the drawer maps
// bins→device px, the tile only knows source time + bin density.
export const TILE_BINS = 512;
const MIN_BUCKET = 0;
// TILE_BINS is constant, so the server's MAX_BINS (4000) no longer bounds this; the ceiling
// is just "finer than any zoom the UI offers" (2**10 = 1024 bins/s).
const MAX_BUCKET = 10;

/** Discrete zoom bucket for a px/s. ~1 bin per source-px within a factor of √2; clamped so a
 *  tile fetch never blows the server bin cap and never asks for sub-1-bins/sec. */
export function zoomBucket(pxps: number): number {
  const b = Math.round(Math.log2(Math.max(1, pxps)));
  return b < MIN_BUCKET ? MIN_BUCKET : b > MAX_BUCKET ? MAX_BUCKET : b;
}
/** Bins per source second at a bucket (2**bucket). */
export function binsPerSec(bucket: number): number {
  return 2 ** bucket;
}
/** Bin count for one whole tile — the server `n`. Constant by construction (see TILE_BINS);
 *  the parameter is kept so call sites read as "this bucket's tile" and stay honest if the
 *  budget ever becomes bucket-dependent. */
export function tileBins(_bucket: number): number {
  return TILE_BINS;
}
/** Seconds of SOURCE time one tile covers at a bucket. 512s at bucket 0 down to 0.5s at
 *  bucket 10 — always an exact power of two, so tile edges align across buckets. */
export function tileSec(bucket: number): number {
  return TILE_BINS / binsPerSec(bucket);
}
/** The tile index covering source time `t` at `bucket`. */
export function tileIndexAt(t: number, bucket: number): number {
  return Math.floor(t / tileSec(bucket));
}
/** The [start, end) source-time span of one tile. */
export function tileSpan(tileIndex: number, bucket: number): [number, number] {
  const w = tileSec(bucket);
  return [tileIndex * w, (tileIndex + 1) * w];
}
/** The fixed-grid tile key. Namespaces stay separate FOREVER: each kind addresses DIFFERENT
 *  audio and must never collide. ref = sourceId (own source audio per ref). `mode` is the
 *  kind's TileMode; a number (a spectrogram's band count) is written as its decimal string. */
export function tileKey(
  prefix: TileKind, ref: string, track: string, bucket: number, tileIndex: number, mode: string | number,
): string {
  return prefix + "|" + ref + "|" + track + "|z" + bucket + "|t" + tileIndex + "|" + mode;
}

// ── LRU bound ───────────────────────────────────────────────────────────────
// The fixed grid accumulates across timeline × buckets × tracks × refs × 2 modes, so the
// cache would grow unbounded without eviction. Bound by a WEIGHTED tile budget (blend tiles
// carry per-track energy fracs → heavier). `lru` insertion order IS the recency order (a
// touch re-inserts at the end); we evict from the front until under budget. The peak+blend
// objects the drawers close over are never reassigned — eviction deletes keys IN PLACE.
const CAP = 2000; // weighted budget (~2000 peak tiles, fewer blend)
const BLEND_WEIGHT = 2;
// A 1024x128 spectro tile is 128 KB of Uint8; a 2048-bin peak tile is 2048 two-element
// JS arrays, which is the same ballpark of heap once parsed — so spectro rides at the
// blend weight, not some special heavy class. It is bounded further by only ever being
// fetched for the ONE expanded lane (a 40px-tall lane can't show a spectrogram anyway).
const SPECTRO_WEIGHT = 2;
let lruWeight = 0;
const lru = new Map<string, number>(); // key -> weight, iteration order = LRU (oldest first)

function bump(key: string, weight: number): void {
  const had = lru.get(key);
  if (had !== undefined) { lru.delete(key); lruWeight -= had; }
  lru.set(key, weight);
  lruWeight += weight;
}
function evict(): void {
  while (lruWeight > CAP) {
    const first = lru.keys().next();
    if (first.done) break;
    const k = first.value;
    const w = lru.get(k);
    lru.delete(k);
    lruWeight -= w ?? 0;
    delete peakCache[k];
    delete blendCache[k];
    delete spectroCache[k];
  }
}

// Which cache holds each kind, and its weight against the LRU budget.
const CACHE: { [K in TileKind]: Record<string, TileData<K>> } = {
  p: peakCache, s: peakCache, sr: peakCache, c: peakCache, b: blendCache, S: spectroCache,
};
const WEIGHT: Record<TileKind, number> = { p: 1, s: 1, sr: 1, c: 1, b: BLEND_WEIGHT, S: SPECTRO_WEIGHT };

/** Read a tile, marking it recently-used. */
export function getTile<K extends TileKind>(kind: K, key: string): TileData<K> | undefined {
  const v = CACHE[kind][key];
  if (v !== undefined) bump(key, WEIGHT[kind]);
  return v;
}
/** Cache a fetched tile + account it against the LRU budget. */
export function putTile<K extends TileKind>(kind: K, key: string, data: unknown): void {
  const cache: Record<string, TileData<K>> = CACHE[kind];
  // Tile bodies are not validated off the wire: the kind says which shape the server sent.
  cache[key] = data as TileData<K>;
  bump(key, WEIGHT[kind]);
  evict();
}

/**
 * A cached tile COVERING the target tile's span, for the stale-while-revalidate draw: when the
 * target-bucket tile is absent, the drawer slices this one across the pixel span so nothing is
 * ever blank while the right fetch lands. Returns the tile's own bucket AND index, because the
 * caller can no longer assume the bins span the target tile — see below.
 *
 * COARSER ONLY, and that is a deliberate narrowing. While every tile was 2.0s wide, index `i`
 * named the same span in every bucket, so a fallback could search outward in both directions
 * for free. With a constant bin budget the width varies, and the two directions stop being
 * symmetric: a COARSER tile (lower bucket, wider) contains the target span whole — exactly, since
 * both widths are powers of two — so one lookup and one slice is right. A FINER tile covers only
 * 1/2**k of it, so filling the span would mean compositing 2**k tiles and stitching their bin
 * ranges. That is real work to cover the zoom-OUT case, and zoom-out is precisely the case the
 * bin budget fixed: the whole visible span is ~7 tiles now, ~200ms, where it used to be 1560.
 * Fetch it properly rather than build a compositor to hide a wait that no longer exists.
 */
export function nearestTile<K extends TileKind>(
  kind: K, ref: string, track: string, mode: TileMode<K>, tileIndex: number, targetBucket: number,
): { bucket: number; tileIndex: number; bins: TileData<K> } | null {
  // Spectro tiles carry their band count in `mode`, so a lane-height change mints
  // new keys rather than mixing row counts inside one cached tile.
  const exact = getTile(kind, tileKey(kind, ref, track, targetBucket, tileIndex, mode));
  if (exact !== undefined) return { bucket: targetBucket, tileIndex, bins: exact };
  const [t0] = tileSpan(tileIndex, targetBucket);
  for (let b = targetBucket - 1; b >= MIN_BUCKET; b--) {
    const ti = tileIndexAt(t0, b);
    const v = getTile(kind, tileKey(kind, ref, track, b, ti, mode));
    if (v !== undefined) return { bucket: b, tileIndex: ti, bins: v };
  }
  return null;
}

interface FetchJob {
  url: string;
  key: string;
  ok: (p: unknown) => void;
  /** Spectro tiles come back as raw bytes; everything else is JSON. */
  binary?: boolean;
  gone: AbortController;
}

/** The jobs asked for and not yet in, queued or under way, by tile key. An edit takes out those it
 *  touches (`forget`): what such a one brings can be the audio from before the edit. */
const wanted = new Map<string, FetchJob>();
const FETCH_MAX = 6;
let fetchQ: FetchJob[] = [];
let fetchActive = 0;

// Bounded fetch scheduler — a zoom/relayout can want hundreds of windows at once; cap
// concurrency and drop not-yet-started jobs on the next relayout (their n is stale).
function pumpFetch(): void {
  while (fetchActive < FETCH_MAX && fetchQ.length) {
    const job = fetchQ.shift();
    if (!job) break;
    fetchActive++;
    void fetch(u(job.url), { signal: job.gone.signal })
      .then((r): Promise<unknown> | null =>
        r.ok ? (job.binary ? r.arrayBuffer().then((b) => new Uint8Array(b)) : r.json()) : null)
      .then((p) => {
        if (p && wanted.get(job.key) === job) job.ok(p);
      })
      .catch(() => {})
      .then(() => {
        if (wanted.get(job.key) === job) wanted.delete(job.key);
        fetchActive--;
        pumpFetch();
      });
  }
}

function peakCacheHas(key: string): boolean {
  return !!(peakCache[key] || blendCache[key] || spectroCache[key]);
}

/** Queue one window fetch, deduped against the cache and in-flight set. `ok` receives the
 *  parsed bins and is the caller's cache-write + redraw closure (the fold's tile pipeline).
 *  `binary` switches the response to a Uint8Array (the /spectro cell transport). */
export function enqueueFetch(
  url: string, key: string, ok: (p: unknown) => void, binary = false,
): void {
  if (peakCacheHas(key) || wanted.has(key)) return;
  const job = { url, key, ok, binary, gone: new AbortController() };
  wanted.set(key, job);
  fetchQ.push(job);
  pumpFetch();
}

/** Drop queued-but-not-started jobs — their n went stale on a relayout. */
export function clearFetchQueue(): void {
  for (const j of fetchQ) wanted.delete(j.key);
  fetchQ = [];
}

/** Drop the jobs whose tiles an edit made old, under way or not: they are asked for again. */
function forget(stale: (key: string) => boolean): void {
  for (const [key, job] of wanted) {
    if (!stale(key)) continue;
    wanted.delete(key);
    job.gone.abort();
  }
  fetchQ = fetchQ.filter((j) => wanted.get(j.key) === j);
}

/** How much of the tile cache an edit's op type invalidates: everything, or just the tiles
 *  overlapping one span of SEQUENCE time. */
export type InvalidationLevel = "all" | { s0: number; s1: number };

/** Drop cached waveform tiles. `"all"` clears both caches and resets the scheduler.
 *
 *  A SPAN clears only the tiles that overlap it. This is what stops the whole canvas
 *  blanking and re-streaming on every redact: a redact / restore / silence-range is
 *  LENGTH-PRESERVING, so it changes the rendered audio strictly inside its own span and
 *  every tile outside is provably still correct. Length-CHANGING ops (spread) and ops whose
 *  extent this side can't know (undo/redo) must stay `"all"` — a shifted timeline invalidates
 *  everything after the edit, and drawing a pre-edit tile as if it were current is far worse
 *  than a repaint.
 *
 *  Both paths clear IN PLACE so the exported references the drawers hold stay valid. */
export function invalidate(level: InvalidationLevel): void {
  if (level !== "all" && Number.isFinite(level.s0) && Number.isFinite(level.s1)) {
    const { s0, s1 } = level;
    // A tile's span is (index, bucket) and BOTH are in the key — which they have to be now
    // that width varies by bucket. Reading only the index and assuming one width, as this did
    // while every tile was 2.0s, would drop the wrong tiles at every other zoom: the failure
    // mode is a waveform that stays stale after a redact, never an error.
    // A key we can't parse is dropped: never keep a tile we cannot prove is outside the edit.
    const stale = (key: string): boolean => {
      const m = /\|z(-?\d+)\|t(-?\d+)\|/.exec(key);
      if (!m) return true;
      const [a, b] = tileSpan(Number(m[2]), Number(m[1]));
      return a < s1 && b > s0;
    };
    const drop = (cache: Record<string, unknown>): void => {
      for (const k in cache) {
        if (!stale(k)) continue;
        delete cache[k];
        const w = lru.get(k);
        if (w !== undefined) { lru.delete(k); lruWeight -= w; }
      }
    };
    drop(peakCache);
    drop(blendCache);
    drop(spectroCache);
    forget(stale);
    clearFetchQueue();
    return;
  }
  for (const k in peakCache) delete peakCache[k];
  for (const k in blendCache) delete blendCache[k];
  for (const k in spectroCache) delete spectroCache[k];
  lru.clear();
  lruWeight = 0;
  forget(() => true);
}
