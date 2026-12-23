/**
 * span-index.ts — "which spans of this list can overlap (lo, hi)?" without walking the list.
 *
 * Several hot loops filter a whole word or tile list (tens of thousands of spans) for the few
 * that overlap a window, once per finding: the spread planner's phrase-edge anchor and its
 * words-in-window, the cut-sound rule's tile lookups. For a list sorted by start the answer
 * lies in one index range, found by two binary searches:
 *
 *   from = the first index whose running-max end is past `lo` — every span before it ends at
 *          or before `lo` (ends need not be sorted: a long word may outlast the next);
 *   to   = the first index whose start is at or past `hi` — every span from it on starts too late.
 *
 * `candidates` returns that range; the caller still applies its own exact predicate to each
 * span in it, so the result is the full scan's, in the same order. A list that is not sorted by
 * start (or holds a NaN) gets the whole range [0, n): the plain scan, unchanged.
 *
 * Indexes are memoised per list object: callers hand in lists they never mutate afterwards.
 */

interface Index {
  /** sorted by start, no NaN end */
  ok: boolean;
  /** ok, and every span ends at or after it starts */
  proper: boolean;
  maxEnd: Float64Array;
}

const memo = new WeakMap<object, Map<string, Index>>();

function indexOf<T>(xs: readonly T[], key: string, start: (x: T) => number, end: (x: T) => number): Index {
  let byKey = memo.get(xs);
  if (!byKey) memo.set(xs, (byKey = new Map()));
  let idx = byKey.get(key);
  if (!idx) byKey.set(key, (idx = makeIndex(xs, start, end)));
  return idx;
}

function makeIndex<T>(xs: readonly T[], start: (x: T) => number, end: (x: T) => number): Index {
  const n = xs.length;
  const maxEnd = new Float64Array(n);
  let ok = true;
  let proper = true;
  let prevStart = -Infinity;
  let m = -Infinity;
  for (let i = 0; i < n; i++) {
    const s = start(xs[i]);
    const e = end(xs[i]);
    if (!(s >= prevStart) || Number.isNaN(e)) {
      ok = false;
      break;
    }
    if (!(e >= s)) proper = false;
    prevStart = s;
    if (e > m) m = e;
    maxEnd[i] = m;
  }
  return { ok, proper: ok && proper, maxEnd };
}

/**
 * The index range [from, to) of `xs` outside which no span has `end > lo` and `start < hi`.
 * `key` names the (start, end) accessor pair, so one list can be indexed two ways.
 */
export function candidates<T>(
  xs: readonly T[],
  key: string,
  start: (x: T) => number,
  end: (x: T) => number,
  lo: number,
  hi: number,
  /** also return [0, n) unless every span ends at or after its start (a caller testing a
   *  span's MIDPOINT against (lo, hi) needs that for the range to hold every hit) */
  needProper = false,
): [number, number] {
  const idx = indexOf(xs, key, start, end);
  return needProper && !idx.proper ? [0, xs.length] : rangeIn(xs, idx, start, lo, hi);
}

/** `candidates` for a list that may be changed in place later (a document's own words): the index
 *  is the caller's to hold and to drop, not remembered with the list. */
export function spanLookup<T>(xs: readonly T[], start: (x: T) => number, end: (x: T) => number): (lo: number, hi: number) => [number, number] {
  const idx = makeIndex(xs, start, end);
  return (lo, hi) => rangeIn(xs, idx, start, lo, hi);
}

function rangeIn<T>(xs: readonly T[], idx: Index, start: (x: T) => number, lo: number, hi: number): [number, number] {
  const n = xs.length;
  if (!idx.ok) return [0, n];
  // first i with maxEnd[i] > lo
  let a = 0;
  let b = n;
  while (a < b) {
    const mid = (a + b) >>> 1;
    if (idx.maxEnd[mid] > lo) b = mid;
    else a = mid + 1;
  }
  const from = a;
  // first i with start >= hi
  a = from;
  b = n;
  while (a < b) {
    const mid = (a + b) >>> 1;
    if (start(xs[mid]) < hi) a = mid + 1;
    else b = mid;
  }
  return [from, a];
}

/** The last index i with `start(xs[i]) < hi`, plus one — or n when the list is not sorted. */
export function startsBefore<T>(xs: readonly T[], key: string, start: (x: T) => number, end: (x: T) => number, hi: number): number {
  const n = xs.length;
  if (!indexOf(xs, key, start, end).ok) return n;
  let a = 0;
  let b = n;
  while (a < b) {
    const mid = (a + b) >>> 1;
    if (start(xs[mid]) < hi) a = mid + 1;
    else b = mid;
  }
  return a;
}

/** The running maximum of `end` over xs[0..i], or null when the list is not sorted by start. */
export function maxEndTo<T>(xs: readonly T[], key: string, start: (x: T) => number, end: (x: T) => number): Float64Array | null {
  const idx = indexOf(xs, key, start, end);
  return idx.ok ? idx.maxEnd : null;
}

/** [first index with val >= lo, first index with val > hi) for a list sorted by `val`;
 *  [0, n) when it is not. The caller tests its own predicate within. */
export function valueRange<T>(xs: readonly T[], key: string, val: (x: T) => number, lo: number, hi: number): [number, number] {
  const n = xs.length;
  if (!indexOf(xs, key, val, val).ok) return [0, n];
  let a = 0;
  let b = n;
  while (a < b) {
    const mid = (a + b) >>> 1;
    if (val(xs[mid]) >= lo) b = mid;
    else a = mid + 1;
  }
  const from = a;
  b = n;
  while (a < b) {
    const mid = (a + b) >>> 1;
    if (val(xs[mid]) > hi) b = mid;
    else a = mid + 1;
  }
  return [from, a];
}
