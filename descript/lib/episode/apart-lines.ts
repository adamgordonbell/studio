/**
 * lib/episode/apart-lines.ts — which draft words a heard clip of no sequence says.
 *
 * Such a clip has no place on the tape, so its line is told by three things, all of which must hold:
 * the speaker (where the clip says who), the whole of its text, and the words around it, which have to be
 * the ones heard around the clip. A clip whose own line was cut has none, though other lines say some of
 * its words: they are other clips'. Nothing here takes the nearest; no line is an answer, and `apply`
 * then asks (`unsaidClips`).
 */
import { HESITATIONS } from "../filler-detect.js";
import { readTextClip } from "../build/line-outcome.js";
import { diffWords } from "../text/word-diff.js";
import { must } from "../maps.js";
import { wordKeys } from "../word-key.js";
import { isApart, isHeard, type Apart, type Played } from "./plays.js";

/** One draft line as this reads it: who says it, and its words' keys. */
export interface LineWords { line: number; who: string | undefined; norms: readonly string[] }
/** Words [from, to) of a line, counted in keys. */
export interface LinePart { line: number; from: number; to: number }

/** So many words each side say where a clip is. */
const AROUND = 40;

interface Word { key: string; at?: { row: number; k: number } }

/** For each heard clip apart from the tape, by its place in `plays`, the words that are its own; none when nothing tells. */
export function partsSaid(plays: readonly Played[], tok: (t: number) => { spk: string; norm: string }, rows: readonly LineWords[]): Map<number, LinePart[]> {
  const out = new Map<number, LinePart[]>();
  if (!plays.some((p) => isApart(p) && isHeard(p))) return out;

  const counts = (norm: string) => !HESITATIONS.has(norm);
  const draft: Word[] = rows.flatMap((r, row) => r.norms.flatMap((norm, k) => (counts(norm) ? [{ key: norm, at: { row, k } }] : [])));
  const whoOf = (w: Word): string | undefined => rows[w.at?.row ?? -1]?.who;
  // text with no audio is not heard, but it is where its line is
  const heard: { key: string; who?: string; clip: number }[] = plays.flatMap((p, clip) => (isApart(p)
    ? p.why === "struck" ? [] : clipWords(p).map((key) => ({ key, clip, ...(p.says !== undefined ? { who: p.says } : {}) }))
    : p.toks.map(tok).filter((t) => counts(t.norm)).map((t) => ({ key: t.norm, who: t.spk, clip }))));
  const same = (h: number, d: number) => heard[h].key === draft[d].key && (heard[h].who === undefined || heard[h].who === whoOf(draft[d]));
  /** How many words in a row agree from here, one way; the end of both is one more. */
  const agree = (h: number, d: number, step: 1 | -1): number => {
    let n = 0;
    while (n < AROUND && heard[h] && draft[d] && same(h, d)) { h += step; d += step; n++; }
    return n < AROUND && !heard[h] && !draft[d] ? n + 1 : n;
  };

  const tapeWords = heard.filter((w) => !isApart(plays[w.clip])).map((w) => `${w.who}|${w.key}`);
  const taken = new Set<number>(); // draft words some clip already says
  /** Are these the words of the tape's own clips? Then without them those clips have nothing to say. */
  const isTapes = (d0: number, len: number): boolean => {
    const keys = draft.map((w) => `${whoOf(w)}|${w.key}`), run = keys.slice(d0, d0 + len);
    const times = (ws: string[]) => ws.reduce((n, _, i) => n + Number(run.every((k, q) => ws[i + q] === k)), 0);
    const free = keys.filter((_, i) => !taken.has(i)), left = keys.filter((_, i) => !taken.has(i) && (i < d0 || i >= d0 + len));
    if (times(tapeWords) <= times(left)) return false; // each of the tape's has a line of its own
    const shared = (ws: string[]) => tapeWords.length - (diffWords(tapeWords, ws) ?? []).reduce((n, h) => n + h.a1 - h.a0, 0);
    return shared(free) - shared(left) >= len;
  };

  for (let h0 = 0, h1: number; h0 < heard.length; h0 = h1) {
    const { clip } = heard[h0];
    for (h1 = h0 + 1; h1 < heard.length && heard[h1].clip === clip; h1++);
    const p = plays[clip];
    if (!isApart(p) || !isHeard(p)) continue;
    const len = h1 - h0;
    const fits = draft.flatMap((_, d) => {
      for (let k = 0; k < len; k++) if (!draft[d + k] || taken.has(d + k) || !same(h0 + k, d + k)) return [];
      const [first, last] = [must(draft[d].at, "line"), must(draft[d + len - 1].at, "line")];
      // several lines: whole ones, of one speaker
      const whole = first.row === last.row || (draft[d - 1]?.at?.row !== first.row && draft[d + len]?.at?.row !== last.row && rows.slice(first.row, last.row + 1).every((r) => r.who === rows[first.row].who));
      return whole ? [{ d, around: agree(h0 - 1, d - 1, -1) + agree(h1, d + len, 1) }] : [];
    }).sort((a, b) => b.around - a.around);
    const [best, next] = fits;
    if (!best?.around || best.around === next?.around || isTapes(best.d, len)) continue;
    const parts: LinePart[] = [];
    for (let i = best.d; i < best.d + len; i++) {
      taken.add(i);
      const { row, k } = must(draft[i].at, "line"), { line } = rows[row], last = parts.at(-1);
      if (last?.line === line) last.to = k + 1;
      else parts.push({ line, from: k, to: k + 1 });
    }
    // a hesitation at the edge of a line said whole is the line's too
    for (const part of parts) {
      const { norms } = must(rows.find((r) => r.line === part.line), "line");
      if (!norms.some((n, k) => counts(n) && (k < part.from || k >= part.to))) Object.assign(part, { from: 0, to: norms.length });
    }
    out.set(clip, parts);
  }
  return out;
}

/** The words a clip is told by: its text's, without the hesitations. A line left as text has its speaker in front. */
export function clipWords({ why, text }: Pick<Apart, "why" | "text">): string[] {
  return wordKeys(why === "text" ? readTextClip(text).text : text).filter((w) => !HESITATIONS.has(w));
}
