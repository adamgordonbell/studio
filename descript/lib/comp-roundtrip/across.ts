/**
 * comp-roundtrip/across.ts — two pulls of the same composition, before and after a push (or any
 * edit), lined up word for word. Everything that compares an older cut with a newer one goes
 * through `matchAcross`:
 *
 * - `timesAcross` — where an ear note taken on an earlier export plays now (`comp-times`);
 * - `seamView` — every cut made since the older pull, as a splice-ledger draft (`comp-seams`,
 *   `comp-push --seams`);
 * - `checkSourceOrder` — the push dry run's "is any word spliced in from the wrong place" check.
 *
 * A word is identified by speaker + source start time: a push re-cuts clips, so tau ids and comp
 * times change, but a word that survives still plays the same moment of the recording.
 *
 * Pure: takes PullMaps, returns strings and data.
 */

import type { MapWord, PullMap } from "./pull.js";
import { formatTime } from "../utils.js";

/** A word's identity across pulls: speaker + source start (to 10 ms). */
export const wordKey = (w: MapWord): string => `${w.sp}|${w.s.toFixed(2)}`;

/** Each newer word's index in the older pull, or undefined for a word the older pull doesn't play
 *  (restored from the recording). When the older pull plays the same moment twice (a cold-open
 *  teaser repeats a line from the body), a newer word takes the first unused copy after the last
 *  word matched — so a kept teaser matches the teaser and a kept body line the body. */
export function matchAcross(older: PullMap, newer: PullMap): (number | undefined)[] {
  const copies = new Map<string, number[]>();
  older.words.forEach((w, i) => { const k = wordKey(w); const l = copies.get(k); if (l) l.push(i); else copies.set(k, [i]); });
  const used = new Set<number>();
  let last = -1;
  return newer.words.map((w) => {
    const cs = copies.get(wordKey(w));
    if (!cs) return undefined;
    const i = cs.find((c) => c > last && !used.has(c)) ?? cs.find((c) => !used.has(c));
    if (i === undefined) return undefined;
    used.add(i);
    last = i;
    return i;
  });
}

/** Map an older pull's lines onto a newer pull of the same comp: each old line with its old comp
 *  start time and where its first surviving word plays now, or "cut". For ear notes taken on an
 *  earlier export. */
export function timesAcross(older: PullMap, newer: PullMap): string {
  const nowAt = new Map<number, number>(); // older index → comp time now
  matchAcross(older, newer).forEach((i, j) => { const c = newer.words[j].c; if (i !== undefined && c !== undefined) nowAt.set(i, c); });
  const out: string[] = [`<!-- ${older.comp}: [then → now] comp times — "cut" = no word of the line plays now -->`, ""];
  for (const l of older.lines) {
    if ("h" in l) { out.push(`## ${l.h}`, ""); continue; }
    const ws = older.words.slice(l.w[0], l.w[1]);
    const idx = ws.map((_, k) => l.w[0] + k);
    const hit = idx.map((i) => nowAt.get(i)).find((c) => c !== undefined);
    const kept = idx.filter((i) => nowAt.has(i)).length;
    const then = ws[0].c;
    const tag = hit === undefined ? "cut" : kept < ws.length ? `${formatTime(hit)}, trimmed` : formatTime(hit);
    out.push(`[${then === undefined ? "?" : formatTime(then)} → ${tag}] ${l.sp}: ${ws.map((w) => w.t).join(" ")}`, "");
  }
  return out.join("\n");
}

/** The cuts made since an older pull, in the form the splice ledger (an external
 *  script outside this repo) reads. The ledger scores a join where a draft block skips a transcript
 *  line, so:
 *  - `anchor` (its transcript) is the older pull, split into segments at every older-line boundary
 *    and wherever the newer pull switches between keeping and dropping words — any cut then skips
 *    at least one whole segment;
 *  - `view` (its draft) is the newer pull in blocks of untouched tape: a new block at a speaker
 *    change, where tape runs on into the next older segment, and wherever two words that weren't
 *    neighbours in the older pull now meet. A cut inside a turn is a same-speaker block break, so
 *    it gets an id and a verdict; a run of restored words (or several from one stretch of tape)
 *    stays one block.
 *  Cuts the older pull already had (build, auto-ops) are invisible — the ledger judges only what
 *  was edited since. Kept words carry the newer spelling: a sequence re-merge can re-punctuate
 *  ("Yeah," → "Yeah."), and the ledger matches text. */
export function seamView(older: PullMap, newer: PullMap): { view: string; anchor: string } {
  const match = matchAcross(older, newer);
  const newText = new Map<number, string>(); // older index → its newer spelling
  match.forEach((i, j) => { if (i !== undefined) newText.set(i, newer.words[j].t); });

  const segOf = new Array<number>(older.words.length).fill(-1); // older index → its anchor segment
  const anchor: string[] = [];
  let n = -1;
  for (const l of older.lines) {
    if ("h" in l) continue;
    let cur: string[] = [];
    let kept: boolean | undefined;
    const flush = () => { if (cur.length) anchor.push(`> ${l.sp}: ${cur.join(" ")}`, ""); cur = []; };
    for (let i = l.w[0]; i < l.w[1]; i++) {
      const k = newText.has(i);
      if (k !== kept) { flush(); n++; kept = k; }
      segOf[i] = n;
      cur.push(newText.get(i) ?? older.words[i].t);
    }
    flush();
  }

  const view: string[] = [];
  let sp: string | undefined, block: string[] = [], prevJ = -1;
  const close = () => { if (block.length) view.push(`> ${sp}: ${block.join(" ")}`, ""); block = []; };
  // do newer words j-1 and j play on from one stretch of tape the older pull also played that way?
  const continues = (j: number): boolean => {
    const a = match[j - 1], b = match[j];
    if (a !== undefined && b !== undefined) return b === a + 1 && segOf[b] === segOf[a];
    if (a !== undefined || b !== undefined) return false; // into or out of a restore
    const wa = newer.words[j - 1], wb = newer.words[j]; // both restored: same stretch of tape?
    return wb.s >= wa.s && wb.s - wa.e < 1.0;
  };
  for (const l of newer.lines) {
    if ("h" in l) { close(); view.push(`## ${l.h}`, ""); continue; }
    for (let j = l.w[0]; j < l.w[1]; j++) {
      const w = newer.words[j];
      if (w.sp !== sp) { close(); sp = w.sp; }
      else if (block.length && !(prevJ === j - 1 && continues(j))) close();
      block.push(w.t);
      prevJ = j;
    }
  }
  close();
  return { view: view.join("\n"), anchor: anchor.join("\n") };
}

export interface SourceOrder {
  /** A speaker's word that plays from earlier in the recording than the word before it, outside a
   *  planned move — audio matched from the wrong place (the "they have" taken from a cut sentence). */
  backward: { words: string; at: number }[];
  /** A kept run of 2–3 words whose identical twin sits right before where the tape resumes: the
   *  nearer copy was probably the one to keep. A warning, not a blocker. */
  twins: { words: string; at: number }[];
}

/** Inside a would-be cut, a speaker's words should only step forward through the recording,
 *  except where a planned move puts a run earlier (`moved`: indices into `map.words` of the words
 *  in moved runs — a step into or out of one is expected). `after` is the pull of the result. */
export function checkSourceOrder(map: PullMap, after: PullMap, moved: ReadonlySet<number> = new Set()): SourceOrder {
  const at = matchAcross(map, after);
  const out: SourceOrder = { backward: [], twins: [] };
  for (let j = 1; j < after.words.length; j++) {
    const a = after.words[j - 1], b = after.words[j];
    const ia = at[j - 1], ib = at[j];
    if (ia === undefined || ib === undefined) continue;
    if (a.sp === b.sp && ib < ia && !moved.has(ia) && !moved.has(ib)) out.backward.push({ words: `${a.t} ${b.t}`, at: b.s });
    if (ib > ia + 1) {
      for (let k = 3; k >= 2; k--) {
        if (j - k < 0 || ib - k <= ia) continue;
        let same = true;
        for (let q = 1; q <= k; q++) if (after.words[j - q].n !== map.words[ib - q].n || after.words[j - q].sp !== map.words[ib - q].sp) same = false;
        if (same) { out.twins.push({ words: after.words.slice(j - k, j).map((w) => w.t).join(" "), at: b.s }); break; }
      }
    }
  }
  return out;
}
