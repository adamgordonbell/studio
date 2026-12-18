/**
 * tracked-text.ts — a string that remembers where each of its characters came from.
 *
 * A `Tracked` is a string plus, for each UTF-16 unit of it, the offset of that unit in a source
 * string (-1 for one the code put there itself: a separator, a space standing for a cut). The
 * operations below are the `String` ones the draft parser uses (replace, split, trim, join), and
 * each gives exactly the text its `String` counterpart gives, so a parser written over `Tracked`
 * reads a draft the same as before and can also say where in the file each piece of its answer is.
 *
 * The offsets are kept as runs (a stretch of the source, or one offset repeated), so the cost of an
 * operation is that of the string operation plus the number of runs, which is small: a line of a
 * draft is one run, or a few where a comment was cut out of it.
 *
 * Pure; no dependencies.
 */

/** `len` units: from source offset `src` on (`step` 1), or each at `src` (`step` 0; -1 = none). */
interface Run {
  src: number;
  len: number;
  step: 0 | 1;
}

export interface Tracked {
  readonly text: string;
  readonly runs: readonly Run[];
}

/** [start, end) offsets into the source string. */
export interface Range {
  start: number;
  end: number;
}

export const EMPTY: Tracked = { text: "", runs: [] };

/** `text` as the source, or as a stretch of it starting at `base`. */
export function track(text: string, base = 0): Tracked {
  return { text, runs: text ? [{ src: base, len: text.length, step: 1 }] : [] };
}

/** Text that is not from the source; every unit gets `at` (-1 unless given). */
export function synth(text: string, at = -1): Tracked {
  return { text, runs: text ? [{ src: at, len: text.length, step: 0 }] : [] };
}

function pushRun(runs: Run[], r: Run): void {
  if (r.len === 0) return;
  const last = runs[runs.length - 1];
  if (last && last.step === r.step && (r.step === 0 ? last.src === r.src : last.src + last.len === r.src)) {
    runs[runs.length - 1] = { ...last, len: last.len + r.len };
  } else runs.push(r);
}

export function concat(...parts: Tracked[]): Tracked {
  const runs: Run[] = [];
  for (const p of parts) for (const r of p.runs) pushRun(runs, r);
  return { text: parts.map((p) => p.text).join(""), runs };
}

export function slice(t: Tracked, start: number, end = t.text.length): Tracked {
  start = Math.max(0, Math.min(start, t.text.length));
  end = Math.max(start, Math.min(end, t.text.length));
  const runs: Run[] = [];
  let pos = 0;
  for (const r of t.runs) {
    const a = Math.max(start, pos);
    const b = Math.min(end, pos + r.len);
    if (a < b) pushRun(runs, { src: r.step ? r.src + (a - pos) : r.src, len: b - a, step: r.step });
    pos += r.len;
    if (pos >= end) break;
  }
  return { text: t.text.slice(start, end), runs };
}

/** The source offset of `t.text[i]`, or -1. */
export function offsetAt(t: Tracked, i: number): number {
  let pos = 0;
  for (const r of t.runs) {
    if (i < pos + r.len) return r.step ? r.src + (i - pos) : r.src;
    pos += r.len;
  }
  return -1;
}

export function join(parts: Tracked[], sep: string): Tracked {
  const out: Tracked[] = [];
  parts.forEach((p, i) => {
    if (i > 0) out.push(synth(sep));
    out.push(p);
  });
  return concat(...out);
}

// `\s` is the set String.prototype.trim removes (WhiteSpace and LineTerminator).
export function trimStart(t: Tracked): Tracked {
  return slice(t, /^\s*/.exec(t.text)![0].length);
}
export function trimEnd(t: Tracked): Tracked {
  return slice(t, 0, t.text.length - /\s*$/.exec(t.text)![0].length);
}
export function trim(t: Tracked): Tracked {
  return trimEnd(trimStart(t));
}

/**
 * `t.text.replace(re, …)`, the replacement for each match given by `fn` as a Tracked (slice `src`
 * for text that keeps its place in the source). Every match when `re` is global, else the first.
 */
export function replace(t: Tracked, re: RegExp, fn: (m: RegExpExecArray, src: Tracked) => Tracked): Tracked {
  const global = re.flags.includes("g");
  const g = new RegExp(re.source, global ? re.flags : `${re.flags}g`);
  const out: Tracked[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = g.exec(t.text))) {
    out.push(slice(t, last, m.index), fn(m, t));
    last = m.index + m[0].length;
    if (m[0].length === 0) g.lastIndex++;
    if (!global) break;
  }
  if (out.length === 0) return t;
  out.push(slice(t, last));
  return concat(...out);
}

/** `t.text.split(re)` for a pattern with no capture groups that cannot match the empty string. */
export function split(t: Tracked, re: RegExp): Tracked[] {
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
  const out: Tracked[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = g.exec(t.text))) {
    if (m[0].length === 0) {
      g.lastIndex++;
      continue;
    }
    out.push(slice(t, last, m.index));
    last = m.index + m[0].length;
  }
  out.push(slice(t, last));
  return out;
}

/** The stretch of the source the text comes from: its first to its last source unit, or
 *  undefined when none of it is from the source. What lies between (a cut, a comment) is inside.
 *  With `from`, only the units at or after that source offset count. */
export function span(t: Tracked, from = 0): Range | undefined {
  let start = Infinity;
  let end = -Infinity;
  for (const r of t.runs) {
    if (r.src < 0) continue;
    const lo = r.step ? Math.max(r.src, from) : r.src;
    const hi = r.step ? r.src + r.len : r.src + 1;
    if (lo >= hi || lo < from) continue;
    start = Math.min(start, lo);
    end = Math.max(end, hi);
  }
  return start === Infinity ? undefined : { start, end };
}
