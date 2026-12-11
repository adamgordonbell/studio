/**
 * text/word-diff.ts — where two word sequences differ.
 *
 * Myers' O(ND) diff over tokens. Returns the stretches that are NOT common, each as a half-open
 * range in `a` and in `b`; an empty range on one side is a pure insertion or deletion, both
 * non-empty is a replacement. Sized for a transcript against its draft (~10^4 words, ~10^3
 * differences).
 */

export interface DiffHunk {
  /** a[a0..a1) is not in b here */
  a0: number;
  a1: number;
  /** b[b0..b1) is not in a here */
  b0: number;
  b1: number;
}

/** `maxEdits` bounds the work: two texts further apart than that return null (they are not
 *  versions of each other, and the search is quadratic in the distance). */
export function diffWords(a: readonly string[], b: readonly string[], maxEdits = Infinity): DiffHunk[] | null {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const off = max;
  let v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  let found = -1;
  const limit = Math.min(max, maxEdits);
  for (let d = 0; d <= limit && found < 0; d++) {
    trace.push(v.slice(off - d - 1 < 0 ? 0 : off - d - 1, off + d + 2));
    const next = v;
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      next[off + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    v = next;
  }
  if (found < 0) return null;
  // Walk back from the end, collecting the unequal steps.
  const steps: { x: number; y: number; del: boolean }[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const row = trace[d];
    const base = off - d - 1 < 0 ? 0 : off - d - 1; // index in v that row[0] holds
    const at = (k: number) => row[off + k - base];
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    // the snake back to the step's landing point is common; the step itself is the edit
    if (down) steps.push({ x: prevX, y: prevY, del: false });
    else steps.push({ x: prevX, y: prevY, del: true });
    x = prevX;
    y = prevY;
  }
  steps.reverse();
  // Merge steps that touch into hunks.
  const hunks: DiffHunk[] = [];
  for (const s of steps) {
    const last = hunks[hunks.length - 1];
    const a0 = s.x;
    const b0 = s.y;
    const a1 = s.del ? s.x + 1 : s.x;
    const b1 = s.del ? s.y : s.y + 1;
    if (last && last.a1 === a0 && last.b1 === b0) {
      last.a1 = a1;
      last.b1 = b1;
    } else hunks.push({ a0, a1, b0, b1 });
  }
  return hunks;
}
