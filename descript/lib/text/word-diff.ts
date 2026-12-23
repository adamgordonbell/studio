/**
 * text/word-diff.ts — where two word sequences differ.
 *
 * Myers' O(ND) diff over tokens. Returns the stretches that are NOT common, each as a half-open
 * range in `a` and in `b`; an empty range on one side is a pure insertion or deletion, both
 * non-empty is a replacement. Sized for a transcript against its draft (~10^4 words, ~10^3
 * differences).
 *
 * `diffWords` knows words only. Between two texts of common words it pairs whichever come cheapest, so a
 * line can lose its first word to the end of a line that was cut. `diffLines` knows the lines too.
 */

import { heaviestChain } from "../heaviest-chain.js";
import { pushTo } from "../maps.js";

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

/** A line said in more places than this says nothing of where it is. */
const MANY_PLACES = 20;

/**
 * Where `a` and `b` differ, with the lines of `a` that `b` has whole kept whole: as many words of them as
 * can keep their order. What is between them is compared word by word. `line`: per word of `a`, which line
 * it is of; undefined for a word that `b` may lack with the line still whole (a hesitation).
 */
export function diffLines(a: readonly string[], b: readonly string[], line: readonly unknown[]): DiffHunk[] {
  const places = new Map<string, number[]>();
  b.forEach((w, i) => pushTo(places, w, i));
  const whole: { a: number; b: number; len: number }[] = [];
  for (let i = 0, end: number; i < a.length; i = end) {
    for (end = i + 1; end < a.length && line[end] === line[i]; end++);
    if (line[i] === undefined) continue;
    const words = a.slice(i, end), at = (places.get(a[i]) ?? []).filter((p) => words.every((w, k) => b[p + k] === w));
    if (at.length <= MANY_PLACES) whole.push(...at.map((p) => ({ a: i, b: p, len: end - i })));
  }
  const kept = heaviestChain(whole, (x, before) => x.a > before.a && x.b >= before.b + before.len, (x) => x.len).map((i) => whole[i]);
  const out: DiffHunk[] = [];
  let a0 = 0, b0 = 0;
  for (const k of [...kept, { a: a.length, b: b.length, len: 0 }]) {
    for (const h of diffWords(a.slice(a0, k.a), b.slice(b0, k.b)) ?? []) out.push({ a0: a0 + h.a0, a1: a0 + h.a1, b0: b0 + h.b0, b1: b0 + h.b1 });
    a0 = k.a + k.len;
    b0 = k.b + k.len;
  }
  return out;
}
