// Stretches of a recording, as [start, end] in ms: what a cut keeps, what an analysis has covered, and what is still
// to analyse. What merges is taken in any order and comes out sorted and disjoint; an empty range is dropped.
export type Range = [number, number];

/** Sorted, merged ranges; ranges closer than `gapMs` join. */
export function mergeRanges(rs: Range[], gapMs = 0): Range[] {
  const out: Range[] = [];
  for (const [a, b] of [...rs].filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a <= last[1] + gapMs) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** The parts of `want` that `have` does not cover. */
export function missingRanges(want: Range[], have: Range[]): Range[] {
  const out: Range[] = [];
  const h = mergeRanges(have);
  for (const [a, b] of mergeRanges(want)) {
    let cur = a;
    for (const [ha, hb] of h) {
      if (hb <= cur || ha >= b) continue;
      if (ha > cur) out.push([cur, ha]);
      cur = Math.max(cur, hb);
    }
    if (cur < b) out.push([cur, b]);
  }
  return out;
}

/** Each range grown by `padMs` either side (never before 0), merged when closer than `joinMs`. */
export const padRanges = (rs: Range[], padMs: number, joinMs = 0): Range[] =>
  mergeRanges(
    rs.map(([a, b]) => [Math.max(0, a - padMs), b + padMs]),
    joinMs,
  );

/** Total length of ranges, ms. */
export const rangesMs = (rs: Range[]): number => mergeRanges(rs).reduce((n, [a, b]) => n + (b - a), 0);

/** Split ranges into pieces no longer than `maxMs` (the worker analyses one piece at a time). */
export function pieces(rs: Range[], maxMs: number): Range[] {
  const out: Range[] = [];
  for (const [a, b] of rs) for (let x = a; x < b; x += maxMs) out.push([x, Math.min(b, x + maxMs)]);
  return out;
}
