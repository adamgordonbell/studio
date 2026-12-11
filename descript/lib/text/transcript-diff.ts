/**
 * transcript-diff.ts — the diff primitives shared by the clean-into-Descript lift.
 *
 * Extracted from the retired `clean-import-edits.ts` (the old count-locked `setWord`
 * importer) when that path was cut over to `replace-sequence-transcript` + `setTrackWords`.
 * Only the two provenance-agnostic primitives survived the cutover: the Myers diff and the
 * bare-form helper. Both are pure (no project/alignment context) — hence the `lib/text/` home.
 */

/** One step of an edit script. */
export type DiffOp = { type: "equal"; ai: number; bi: number } | { type: "del"; ai: number } | { type: "ins"; bi: number };

/** Myers O(ND) diff on normalized token arrays. Memory is O(D²) in the number of
 *  differences — cheap for near-identical inputs (a cleaned transcript differs from
 *  the original by a handful of words), unlike the O(m·n) LCS matrix which OOMs on a
 *  full ~10k-word episode. Returns the edit script as equal/del/ins ops. */
export function myersDiff(a: string[], b: string[]): DiffOp[] {
  const n = a.length, m = b.length, max = n + m;
  if (max === 0) return [];
  const off = max;
  const v = new Int32Array(2 * max + 1);
  const trace: Int32Array[] = [];
  let found = -1;
  outer: for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) x = v[off + k + 1];
      else x = v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) { found = d; break outer; }
    }
  }

  // backtrack
  const ops: DiffOp[] = [];
  let x = n, y = m;
  for (let d = found; d > 0; d--) {
    const vv = trace[d];
    const k = x - y;
    const prevK = (k === -d || (k !== d && vv[off + k - 1] < vv[off + k + 1])) ? k + 1 : k - 1;
    const prevX = vv[off + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { ops.push({ type: "equal", ai: x - 1, bi: y - 1 }); x--; y--; }
    if (x === prevX) { ops.push({ type: "ins", bi: y - 1 }); y--; }
    else { ops.push({ type: "del", ai: x - 1 }); x--; }
  }
  while (x > 0 && y > 0) { ops.push({ type: "equal", ai: x - 1, bi: y - 1 }); x--; y--; }
  ops.reverse();
  return ops;
}

/** bare form for an alignment word: strip edge punctuation, keep internal apostrophes/hyphens. */
export function bareFromFormatted(token: string): string {
  return token.replace(/^[^\w'’-]+/, "").replace(/[^\w'’-]+$/, "");
}
