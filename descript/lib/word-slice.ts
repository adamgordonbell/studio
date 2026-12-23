/**
 * word-slice.ts — which words a span of a recording holds.
 *
 * A clip's edge can fall inside a word. Descript decides which clip the word belongs to by
 * occupancy: its `d3` slice (chunk-5007/80399.js:333, threshold B9 = 0.5), which is what `lJ`
 * consults when it checks a clip's text against the alignment. Every reader on our side —
 * a clip's formatted words, a track's resolved alignment, the save validator, the drift
 * lint — has to carve by the same rule or text and alignment drift apart at the boundaries
 * (strict containment once dropped boundary words on both sides of continuer and silence
 * splits). This module is the rule's one home; it imports nothing, so every layer can use it.
 */

/** The clock a list of words is on: a span asked of it must be on the same one. */
export type TimeOf<W extends { startTime: number }> = W["startTime"];

/** The share of a word that must lie inside a span for the span to hold it. */
export const WORD_OCCUPANCY = 0.5;

/**
 * The words a span `[start, end]` holds. `words` is in time order. A word wholly inside is
 * held; a word the span's edge cuts through is held when at least half of it is inside, and
 * on an exact half it goes to the LATER span (`<` at the start edge, `<=` at the end edge), so
 * a word straddling two adjacent spans is in exactly one of them. A span that meets one word only
 * holds it when it covers at least half of the word, an exact half included, on either side: of two
 * such spans that meet in the middle of the word both hold it. The app does the same.
 */
export function wordsInSpan<W extends { startTime: number; endTime: number }>(words: W[], start: TimeOf<W>, end: TimeOf<W>): W[] {
  if (words.length === 0) return [];
  let p = -1;
  for (let i = 0; i < words.length; i++) {
    if (words[i].endTime > start) { p = i; break; }
  }
  if (p < 0) return [];
  let f = -1;
  for (let i = words.length - 1; i >= p; i--) {
    if (words[i].startTime < end) { f = i; break; }
  }
  return occupancyTrim(words, p, f, start, end);
}

/** The slice's boundary rule once p (first word ending after start) and f (last word from p on
 *  starting before end, -1 for none) are known: a boundary word stays when at least half of it
 *  is inside. */
function occupancyTrim<W extends { startTime: number; endTime: number }>(words: W[], p: number, f: number, start: TimeOf<W>, end: TimeOf<W>): W[] {
  if (f < 0) return [];
  if (p !== f) {
    const first = words[p];
    const r0 = (first.endTime - first.startTime) * WORD_OCCUPANCY;
    if (first.startTime < start && first.endTime - start < r0) p += 1;
    const last = words[f];
    const r1 = (last.endTime - last.startTime) * WORD_OCCUPANCY;
    if (last.endTime > end && end - last.startTime <= r1) f -= 1;
  } else {
    const w = words[p];
    const r = (w.endTime - w.startTime) * WORD_OCCUPANCY;
    const inside = Math.min(w.endTime, end) - Math.max(w.startTime, start);
    if (inside < r) return [];
  }
  if (p > f) return [];
  return words.slice(p, f + 1);
}

/**
 * `wordsInSpan` for many spans over ONE word list that does not change between the calls
 * (each clip of a composition or track slicing the same ref's words: the linear scans made
 * that clips × words). Built once in O(n), each query `(start, end)` is two binary searches
 * and returns exactly what `wordsInSpan` returns:
 *  - p, the first word with endTime > start, is the first index whose running MAX of endTime
 *    exceeds start (where that max first exceeds start it is that word's own endTime);
 *  - f, the last word from p on with startTime < end, is the last index whose running MIN of
 *    startTime from the right is below end (symmetrically), or none when that index is < p.
 * Both running extremes are monotone, so they binary-search. A NaN time anywhere makes the
 * extremes meaningless, so such a list keeps the plain scan.
 */
export function wordSliceIndex<W extends { startTime: number; endTime: number }>(words: W[]): (start: TimeOf<W>, end: TimeOf<W>) => W[] {
  const n = words.length;
  const maxEnd = new Float64Array(n);
  const minStart = new Float64Array(n);
  let nan = false;
  for (let i = 0; i < n; i++) {
    const e = words[i].endTime;
    if (Number.isNaN(e) || Number.isNaN(words[i].startTime)) nan = true;
    maxEnd[i] = i === 0 ? e : Math.max(maxEnd[i - 1], e);
  }
  for (let i = n - 1; i >= 0; i--) {
    const s = words[i].startTime;
    minStart[i] = i === n - 1 ? s : Math.min(minStart[i + 1], s);
  }
  if (nan) return (start, end) => wordsInSpan(words, start, end);
  return (start, end) => {
    if (n === 0) return [];
    let lo = 0, hi = n; // p: first i with maxEnd[i] > start
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (maxEnd[mid] > start) hi = mid;
      else lo = mid + 1;
    }
    if (lo === n) return [];
    const p = lo;
    lo = 0; hi = n; // f: last i with minStart[i] < end (minStart is non-decreasing)
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (minStart[mid] < end) lo = mid + 1;
      else hi = mid;
    }
    return occupancyTrim(words, p, lo - 1 >= p ? lo - 1 : -1, start, end);
  };
}
