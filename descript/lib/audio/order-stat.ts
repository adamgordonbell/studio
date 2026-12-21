/**
 * order-stat.ts — the k-th smallest value without sorting.
 *
 * The energy thresholds take percentiles of RMS envelopes: the local silence threshold one per
 * half-second window across a whole episode (~8k windows of ~400 values), the track snap
 * threshold two over a whole track (~1M values). They used to sort a number[] with a comparator
 * for each, which was most of tau-silence's cost and a large part of re-deriving the track
 * energy after every edit. A percentile is the k-th smallest VALUE, which does not depend on how
 * it is found, so selection gives exactly the number the sort did (test/order-stat.test.ts).
 */

/** The k-th smallest (0-based) of `a[0..n)`. Reorders `a[0..n)` in place. */
export function kthSmallest(a: Float64Array, n: number, k: number): number {
  if (!(k >= 0 && k < n)) throw new RangeError(`kthSmallest: k=${k} outside 0..${n - 1}`);
  let lo = 0;
  let hi = n - 1;
  while (hi > lo) {
    // Hoare partition around the median of three: afterwards a[lo..j] <= pivot <= a[i..hi],
    // and everything strictly between j and i equals the pivot.
    const mid = (lo + hi) >>> 1;
    const x = a[lo], y = a[mid], z = a[hi];
    const pivot = x < y ? (y < z ? y : x < z ? z : x) : x < z ? x : y < z ? z : y;
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (a[i] < pivot) i++;
      while (a[j] > pivot) j--;
      if (i <= j) {
        const t = a[i];
        a[i] = a[j];
        a[j] = t;
        i++;
        j--;
      }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else return a[k];
  }
  return a[k];
}

/** The values of `xs` above zero, packed into a fresh array. */
export function positives(xs: Float64Array): { a: Float64Array; n: number } {
  let n = 0;
  for (let i = 0; i < xs.length; i++) if (xs[i] > 0) n++;
  const a = new Float64Array(n);
  let w = 0;
  for (let i = 0; i < xs.length; i++) if (xs[i] > 0) a[w++] = xs[i];
  return { a, n };
}
