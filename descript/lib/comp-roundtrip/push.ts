/**
 * comp-roundtrip/push.ts — compile an edited pull (markdown) into edits on the live composition.
 *
 * The pull's word map says where every word plays from. The push:
 *
 *   1. MATCH   each edited line's words to pulled words (exact lines in order, then moved lines,
 *              then word-level LCS for trimmed / split / joined lines).
 *   2. RESTORE words with no pulled match: first right against the neighbouring kept clip when
 *              the recording has them there (words added at a line's edge: `adjacentSpan`), then
 *              inside the source gap between their matched neighbours (a filler the auto-ops cut),
 *              then in the recording at the place closest to the words around (`placesOf`), one or two
 *              words only near them. Anything still unmatched is REFUSED — text that isn't on tape is
 *              never guessed.
 *   3. COMPILE the target word order into clip edits:
 *              A. each touched clip → its kept pieces (`replaceTau`; cut point = gap midpoint),
 *              B. clip order → `moveTaus`, the fewest clips there can be: the runs that stay are the
 *                 heaviest already-ordered chain,
 *              C. restored spans → new clips (`insertTaus`), each put in where it goes,
 *              D. headings → the composition's markers are the md's (headings.ts): added, taken out,
 *                 moved and reworded.
 *   4. VERIFY  in memory: the result's word stream equals the edited markdown's (minus refusals),
 *              every clip the edit didn't reach is unchanged, and no two neighbouring clips newly
 *              play the same audio (`doubledAudio`).
 *
 * Clips are never re-specified unless their kept span changes, so FST micro-edits, blocked spans
 * and auto-ops cuts outside the edit survive. Pure: no I/O; the CLI owns load/gate/save.
 */

import { Refused } from "../refused.js";
import { plus, asRef, between, earlier, later } from "../clock-types.js";
import type { RefT } from "../clock-types.js";
import type { AudioSegment, ResolvedProject, Tau, AudioTau } from "../types.js";
import { isAudioTau } from "../types.js";
import type { RefWords } from "../text-layer.js";
import type { Edit } from "../store/types.js";
import { applyEdits } from "../store/apply-edits.js";
import { compPlaces } from "../coordinate-clock.js";
import { pieceOf } from "../clip-piece.js";
import { choosePlaces, type Asked, type Copy } from "../build/choose-places.js";
import { ANCHOR_RE, parseAnchorTime } from "../build/draft-model.js";
import { tokenKey } from "../word-key.js";
import { MIN_TRIM_DUR } from "../fst/edits.js";
import { findComp } from "../comp-edits.js";
import { anchoredTauIds, buildMergeContiguousEdits, contiguousRuns } from "../merge-contiguous-edits.js";
import { refWordsFor, speakerOf, compWordStream, pullComp, tauWords, wordLocations, type PullMap } from "./pull.js";
import { describeHeading, headingEdits, headingText, matchHeadings, type HeadingDiff, type HeadingSides } from "./headings.js";
import { must, mustGet } from "../maps.js";
import { heaviestChain } from "../heaviest-chain.js";

// ─── Parse ────────────────────────────────────────────────────────────────────

/** `cut`: a ` ... ` stands between this word and the one before it on its line (a cut the
 *  restore must not join across; from-draft writes it next to restored words). */
export interface EdTok { t: string; n: string; cut?: true }
/** `at`: the line ends in a `{@t}`, the source second its take starts at. */
export type EdLine = { kind: "h"; text: string; ln: number } | { kind: "l"; sp: string; toks: EdTok[]; ln: number; at?: number };

/** `voice`: the speaker a bare paragraph is (the pull says); without one a
 *  bare line is a note. */
export function parseEdited(md: string, voice?: string): EdLine[] {
  const out: EdLine[] = [];
  md.split("\n").forEach((raw, i) => {
    const line = raw.trimEnd();
    const h = /^#{1,6}\s+(.*)$/.exec(line);
    if (h) {
      out.push({ kind: "h", text: h[1].trim(), ln: i + 1 });
      return;
    }
    const pin = ANCHOR_RE.exec(line);
    const text = pin ? line.slice(0, pin.index) : line;
    const bare = voice !== undefined && text.trim() && !/^\s*(>|<!--|#)/.test(text) ? ["", voice, text] : null;
    const q = /^>\s*([^:]+):\s?(.*)$/.exec(text) ?? bare;
    if (!q) return;
    const toks: EdTok[] = [];
    let cut = false;
    for (const t of q[2].split(/\s+/).filter(Boolean)) {
      const n = tokenKey(t);
      if (!n) { if (/^(\.\.\.|…)$/.test(t)) cut = true; continue; }
      toks.push(cut && toks.length ? { t, n, cut: true } : { t, n });
      cut = false;
    }
    out.push({ kind: "l", sp: q[1].trim(), toks, ln: i + 1, ...(pin ? { at: parseAnchorTime(pin[1]) } : {}) });
  });
  return out;
}

// ─── Match ────────────────────────────────────────────────────────────────────

/** Indices of an LCS between a and b (pairs [i, j]), via DP. Fine for line-sized inputs. */
function lcsPairs<A, B>(a: A[], b: B[], eq: (x: A, y: B) => boolean): [number, number][] {
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = eq(a[i], b[j]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: [number, number][] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (eq(a[i], b[j])) { out.push([i, j]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  return out;
}

interface PLine { idx: number; sp: string; g0: number; g1: number; key: string }

/** For each edited speech line, the pulled word index each token maps to (or null). */
export function matchWords(map: PullMap, ed: EdLine[]): { assign: (number | null)[][]; used: Uint8Array } {
  const W = map.words;
  const plines: PLine[] = [];
  for (const l of map.lines) if ("sp" in l) plines.push({ idx: plines.length, sp: l.sp, g0: l.w[0], g1: l.w[1], key: l.sp + "|" + W.slice(l.w[0], l.w[1]).map((w) => w.n).join(" ") });
  const elines = ed.filter((l): l is Extract<EdLine, { kind: "l" }> => l.kind === "l");
  const ekeys = elines.map((l) => l.sp + "|" + l.toks.map((t) => t.n).join(" "));
  const assign: (number | null)[][] = elines.map((l) => l.toks.map(() => null));
  const used = new Uint8Array(W.length);
  const eToP = new Array<number>(elines.length).fill(-1); // edited line → the pulled line it mostly came from (for proximity)

  const take = (ei: number, ti: number, g: number) => { assign[ei][ti] = g; used[g] = 1; };

  // 0. no word is different: each is itself, however the lines are broken
  const edited = elines.flatMap((l) => l.toks.map((t) => ({ n: t.n, sp: l.sp })));
  if (edited.length === W.length && firstDiff(edited, W) === W.length) {
    let g = 0;
    assign.forEach((a, ei) => a.forEach((_, ti) => take(ei, ti, g++)));
    return { assign, used };
  }

  // 1. exact lines, in order
  for (const [i, j] of lcsPairs(plines, ekeys.map((k, i) => ({ k, i })), (p, e) => p.key === e.k)) {
    eToP[j] = i;
    for (let k = 0; k < elines[j].toks.length; k++) take(j, k, plines[i].g0 + k);
  }

  // expected pulled-line position for an edited line: interpolate from matched neighbours
  const expectAt = (ei: number): number => {
    let a = ei - 1; while (a >= 0 && eToP[a] < 0) a--;
    let b = ei + 1; while (b < elines.length && eToP[b] < 0) b++;
    if (a >= 0 && b < elines.length) return (eToP[a] + eToP[b]) / 2;
    if (a >= 0) return eToP[a] + 1;
    if (b < elines.length) return eToP[b] - 1;
    return 0;
  };
  const lineFree = (p: PLine) => { for (let g = p.g0; g < p.g1; g++) if (used[g]) return false; return true; };

  // 2. exact lines out of order (moved), nearest free copy
  for (let ei = 0; ei < elines.length; ei++) {
    if (eToP[ei] >= 0 || elines[ei].toks.length === 0) continue;
    const want = expectAt(ei);
    let best: PLine | null = null;
    for (const p of plines) if (p.key === ekeys[ei] && lineFree(p) && (!best || Math.abs(p.idx - want) < Math.abs(best.idx - want))) best = p;
    if (best) {
      eToP[ei] = best.idx;
      for (let k = 0; k < elines[ei].toks.length; k++) take(ei, k, best.g0 + k);
    }
  }

  // 3. word-level: trimmed, split, joined lines. Repeatedly match the longest unmatched chunk.
  const byNorm = new Map<string, number[]>(); // norm → pulled line idxs containing it
  for (const p of plines) for (let g = p.g0; g < p.g1; g++) { const l = byNorm.get(W[g].n) ?? []; if (l[l.length - 1] !== p.idx) l.push(p.idx); byNorm.set(W[g].n, l); }
  for (let pass = 0; pass < 4; pass++) {
    let progress = false;
    for (let ei = 0; ei < elines.length; ei++) {
      const el = elines[ei];
      // unmatched chunks of this line
      let k = 0;
      while (k < el.toks.length) {
        if (assign[ei][k] !== null) { k++; continue; }
        let k2 = k; while (k2 < el.toks.length && assign[ei][k2] === null) k2++;
        const chunk = el.toks.slice(k, k2);
        const want = eToP[ei] >= 0 ? eToP[ei] : expectAt(ei);
        // candidate lines: same speaker, sharing words, scored by shared count then proximity
        const score = new Map<number, number>();
        for (const t of chunk) for (const pi of byNorm.get(t.n) ?? []) if (plines[pi].sp === el.sp) score.set(pi, (score.get(pi) ?? 0) + 1);
        const cands = [...score.entries()].sort((x, y) => y[1] - x[1] || Math.abs(x[0] - want) - Math.abs(y[0] - want)).slice(0, 8);
        let bestPairs: [number, number][] = [], bestP: PLine | null = null;
        for (const [pi] of cands) {
          const p = plines[pi];
          const free: number[] = [];
          for (let g = p.g0; g < p.g1; g++) if (!used[g]) free.push(g);
          // the whole line, then tight windows starting at the chunk's first words: an LCS over the
          // whole line can pick scattered common words ("and", "so") where a tight run exists
          const spreadOf = (ps: [number, number][]) => (ps.length ? ps[ps.length - 1][1] - ps[0][1] + 1 : 0);
          const tries: [number, number][][] = [lcsPairs(chunk, free.map((g) => W[g]), (t, w) => t.n === w.n).map(([a, b]) => [a, free[b]] as [number, number])];
          const heads = new Set(chunk.slice(0, 2).map((t) => t.n));
          for (let st = 0; st < free.length; st++) {
            if (!heads.has(W[free[st]].n)) continue;
            const win = free.slice(st, st + chunk.length * 2 + 2);
            tries.push(lcsPairs(chunk, win.map((g) => W[g]), (t, w) => t.n === w.n).map(([a, b]) => [a, win[b]] as [number, number]));
          }
          const dense = (ps: [number, number][]) => spreadOf(ps) <= ps.length * 2 + 2;
          // The chunk ends (or starts) with the whole line, word for word: that line with words
          // added at its edge. Align it there — an LCS pairs a repeated word ("but you know, you
          // get…" against "you get…") with its first copy, which would split the line.
          const n = p.g1 - p.g0;
          const at = (off: number) => off >= 0 && W.slice(p.g0, p.g1).every((w, q) => chunk[off + q].n === w.n);
          const off = free.length === n && n <= chunk.length ? (at(chunk.length - n) ? chunk.length - n : at(0) ? 0 : -1) : -1;
          const pairs = off >= 0
            ? Array.from({ length: n }, (_, q): [number, number] => [off + q, p.g0 + q])
            : tries.sort((x, y) => Number(dense(y)) - Number(dense(x)) || y.length - x.length || spreadOf(x) - spreadOf(y))[0];
          const better = pairs.length > bestPairs.length || (pairs.length === bestPairs.length && bestP && Math.abs(pi - want) < Math.abs(bestP.idx - want));
          if (better && pairs.length > 0) { bestPairs = pairs; bestP = p; }
        }
        // Accept only a dense match: most of the chunk, from words close together in the pull — a
        // word or two scattered across a neighbouring line is a coincidence, and taking it would
        // splice audio from the wrong place.
        const need = chunk.length <= 2 ? chunk.length : Math.max(2, Math.ceil(chunk.length * 0.6));
        const spread = bestPairs.length ? bestPairs[bestPairs.length - 1][1] - bestPairs[0][1] + 1 : 0;
        // Or: the chunk holds the whole of the pulled line expected here, word for word, at its
        // start or end — that line with words added at an edge (from-draft writes a restored
        // opening onto the line it leads into), however few words the line itself has.
        const len = bestP ? bestP.g1 - bestP.g0 : 0;
        const whole = !!bestP && len > 0 && bestPairs.length === len && Math.abs(bestP.idx - want) <= 1
          && bestPairs.every(([a, g], q) => a === bestPairs[0][0] + q && g === bestP.g0 + q)
          && (bestPairs[0][0] === 0 || bestPairs[len - 1][0] === chunk.length - 1);
        if (bestP && ((bestPairs.length >= need && spread <= bestPairs.length * 2 + 2) || whole)) {
          for (const [a, g] of bestPairs) take(ei, k + a, g);
          if (eToP[ei] < 0) eToP[ei] = bestP.idx;
          progress = true;
        }
        k = k2;
      }
    }
    if (!progress) break;
  }

  // 4. A short run (≤ SNAP_RUN words) matched away from its neighbours is usually common words
  //    ("they have", "are") taken from another sentence, which would splice in audio from there.
  //    Move it to the free copy right beside a neighbour; or, for a lone word whose neighbours sit
  //    side by side in the pull, unmatch it so the restore searches the source gap between them.
  const SNAP_RUN = 3;
  elines.forEach((l, ei) => {
    const a = assign[ei];
    let k = 0;
    while (k < a.length) {
      const g0 = a[k];
      if (g0 === null) { k++; continue; }
      let e = k;
      while (e + 1 < a.length && a[e + 1] === g0 + e + 1 - k) e++;
      const len = e - k + 1;
      const g1 = g0 + len - 1;
      const prev = k > 0 ? a[k - 1] : null, next = e + 1 < a.length ? a[e + 1] : null;
      const joinedPrev = prev !== null && prev === g0 - 1, joinedNext = next !== null && next === g1 + 1;
      if (len <= SNAP_RUN && !joinedPrev && !joinedNext) {
        const fits = (h0: number) => {
          for (let q = 0; q < len; q++) {
            const h = h0 + q, g = g0 + q;
            if (h < 0 || h >= W.length || (used[h] && (h < g0 || h > g1)) || W[h].n !== W[g].n || W[h].sp !== W[g].sp) return false;
          }
          return true;
        };
        const to = next !== null && fits(next - len) ? next - len : prev !== null && fits(prev + 1) ? prev + 1 : null;
        if (to !== null && to !== g0) {
          for (let q = 0; q < len; q++) used[g0 + q] = 0;
          for (let q = 0; q < len; q++) take(ei, k + q, to + q);
        } else if (to === null && len === 1 && prev !== null && next !== null && next === prev + 1) {
          used[g0] = 0; a[k] = null;
        }
      }
      k = e + 1;
    }
  });
  return { assign, used };
}

// ─── Restore ──────────────────────────────────────────────────────────────────

export interface Restored {
  ref: string; s: RefT; e: RefT; sp: string; words: string[]; inGap: boolean;
  /** the line has a word before it, or after it: there it is one line with the clip beside it */
  joins: { before: boolean; after: boolean };
  /** taken from right against a kept clip (that clip extended over them), not searched for */
  adjacent?: boolean;
}
/** `words`: none when it is the whole md that is refused. */
export interface Refusal { ln: number; sp: string; words: string[]; why: string }

const RESTORE_PAD = 0.25;

/** Fewer words than this say too little to be looked for away from the words around them. */
const FREE_WORDS = 3;
/** Max source words skipped between two consecutive restored words (fillers the auto-ops cut). */
const MAX_SKIP = 3;

/** Places in `src` (time-sorted words) where `norms` are said in a row by the speaker; when there is none,
 *  where they occur in order with at most MAX_SKIP other words between consecutive ones. Each hit is the
 *  src index of every token. */
function findSeq(project: ResolvedProject, src: RefWords, norms: string[], sp: string, lo = 0, hi = src.length): number[][] {
  const out: number[][] = [];
  const is = (i: number, n: string) => tokenKey(src[i].formatted) === n && speakerOf(project, src[i]) === sp;
  for (let i = Math.max(0, lo); i < hi; i++) {
    if (!is(i, norms[0])) continue;
    const pos = [i];
    let ok = true;
    for (let k = 1; k < norms.length && ok; k++) {
      let j = pos[k - 1] + 1;
      while (j < hi && j - pos[k - 1] - 1 <= MAX_SKIP && !is(j, norms[k])) j++;
      if (j < hi && j - pos[k - 1] - 1 <= MAX_SKIP) pos.push(j);
      else ok = false;
    }
    if (ok) out.push(pos);
  }
  const inARow = out.filter((p) => p[p.length - 1] - p[0] === norms.length - 1);
  return inARow.length ? inARow : out;
}

/**
 * A restored span's padding stops where a clip of the composition already plays: [s0, e0] is
 * the span, [w0, w1] its words. A clip on the same ref that ends inside the lead-in, or starts
 * inside the tail, would play that audio twice. (A clip over the words themselves is not
 * clamped away: the push's doubled-audio check refuses it.)
 */
function clearOfClips(taus: Tau[], ref: string, s0: RefT, e0: RefT, w0: RefT, w1: RefT): [RefT, RefT] {
  for (const t of taus) {
    const a = t.audioSegment;
    if (a?.mediaRefId !== ref || t.isBlocked) continue;
    const lo = a.offset, hi = plus(a.offset, a.duration);
    if (hi > s0 && hi <= w0 + 1e-4) s0 = hi;
    if (lo < e0 && lo >= w1 - 1e-4) e0 = lo;
  }
  return [s0, e0];
}

/** Index of the src word that starts at `t` (the pull's words carry their ref word's times), or -1. */
function srcIndexAt(src: RefWords, t: number): number {
  let lo = 0, hi = src.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (src[m].startTime < t - 1e-4) lo = m + 1; else hi = m; }
  return lo < src.length && Math.abs(src[lo].startTime - t) <= 1e-4 ? lo : -1;
}

/**
 * Words added at the edge of a kept clip, taken from where they were said: right against it.
 *
 * A draft line that gains a word or two at its start or end ("Yeah," in front of Don's line)
 * almost always means the words the clip's cut left out. Searched for as free text, a short
 * restore lands on the nearest take of the same words anywhere, often another sentence's. So
 * before any search: if the words, verbatim (tokenKey) and by this speaker, are the source words
 * immediately before the next kept word's clip (that word starting the clip), with no other word
 * of anyone's between, they come from there and the span ends exactly where the clip starts —
 * the clip is extended over them. Likewise after the previous kept word's clip, when that word
 * ends it. Both: the span fills the gap between the two clips. Neither: null, and the ordinary
 * search runs. `gp`/`gn` are the kept words either side on the edited line; a ` ... ` between
 * (`cutBefore`/`cutAfter`: the draft cuts there) rules that side out as an anchor, though the
 * span still stops short of re-playing that clip's audio.
 */
function adjacentSpan(
  project: ResolvedProject, W: PullMap["words"], tauById: Map<string, Tau>, taus: Tau[], refToWords: ReturnType<typeof refWordsFor>,
  norms: string[], sp: string, gp: number | null, gn: number | null, cutBefore: boolean, cutAfter: boolean,
): { ref: string; s: RefT; e: RefT } | null {
  const seg = (g: number) => {
    const t = tauById.get(W[g].tau);
    return t && isAudioTau(t) ? t.audioSegment : undefined;
  };
  const fits = (src: RefWords, from: number) => from >= 0 && from + norms.length <= src.length
    && norms.every((n, q) => tokenKey(src[from + q].formatted) === n && speakerOf(project, src[from + q]) === sp);
  // after the previous clip: gp is the last word that clip plays, and the words follow it in the source
  let after: { ref: string; src: RefWords; s: RefT; last: number } | null = null;
  if (gp !== null && !cutBefore && W[gp].sp === sp && (gp + 1 >= W.length || W[gp + 1].ti !== W[gp].ti)) {
    const a = seg(gp);
    const src: RefWords = a ? refToWords.get(a.mediaRefId) ?? [] : [];
    const j = a ? srcIndexAt(src, W[gp].s) : -1;
    if (a && j >= 0 && fits(src, j + 1)) after = { ref: a.mediaRefId, src, s: plus(a.offset, a.duration), last: j + norms.length };
  }
  // before the next clip: gn is the first word that clip plays, and the words lead up to it
  let before: { ref: string; src: RefWords; e: RefT; first: number } | null = null;
  if (gn !== null && !cutAfter && W[gn].sp === sp && (gn === 0 || W[gn - 1].ti !== W[gn].ti)) {
    const b = seg(gn);
    const src: RefWords = b ? refToWords.get(b.mediaRefId) ?? [] : [];
    const j = b ? srcIndexAt(src, W[gn].s) : -1;
    if (b && j >= 0 && fits(src, j - norms.length)) before = { ref: b.mediaRefId, src, e: b.offset, first: j - norms.length };
  }
  if (after && before && after.ref === before.ref && after.last + 1 === before.first + norms.length && after.s < before.e) {
    return { ref: after.ref, s: after.s, e: before.e };
  }
  if (before) {
    const { src } = before;
    const first = src[before.first], prevW = src[before.first - 1];
    const [s] = clearOfClips(taus, before.ref, later(plus(first.startTime, -RESTORE_PAD), prevW ? between(prevW.endTime, first.startTime) : asRef(0)), before.e, first.startTime, before.e);
    if (before.e - s >= MIN_TRIM_DUR) return { ref: before.ref, s, e: before.e };
  }
  if (after) {
    const { src } = after;
    const last = src[after.last], nextW = src[after.last + 1];
    const [, e] = clearOfClips(taus, after.ref, after.s, earlier(plus(last.endTime, RESTORE_PAD), nextW ? between(last.endTime, nextW.startTime) : plus(last.endTime, RESTORE_PAD)), after.s, last.endTime);
    if (e - after.s >= MIN_TRIM_DUR) return { ref: after.ref, s: after.s, e };
  }
  return null;
}

// ─── Plan ─────────────────────────────────────────────────────────────────────

type Item = { k: "w"; g: number } | { k: "r"; r: Restored };

export interface PushPlan {
  comp: string;
  items: Item[];
  refusals: Refusal[];
  restored: Restored[];
  deleted: number;
  /** Expected (speaker, norm) stream after the push. */
  expect: { sp: string; n: string }[];
  /** Text clips to take out: lines that now play their recording. */
  dropTexts: string[];
  /** The md's headings beside the markers of the composition the words were put into. */
  headings: (after: ResolvedProject) => HeadingSides;
}

/** The recording a clip with words plays. */
function playedBy(tau: Tau): string {
  if (!isAudioTau(tau)) throw new Error(`clip ${tau.id} has words but plays no recording`);
  return tau.audioSegment.mediaRefId;
}

/** Where words of an edited line are in a recording: the src index of each, or the span right against a kept clip. */
interface Hit extends Copy { src: RefWords; pos: number[]; inGap: boolean; adjacent?: { s: RefT; e: RefT } }
/** Does a kept word play the one a copy starts with? */
const playsAt = (w: PullMap["words"][number], { start }: Pick<Copy, "start">): boolean => Math.abs(w.s - start) < 1e-3;
const placeKey = (line: number, k: number): string => `${line}|${k}`;
/** s — how far past the kept word on one side of it a line's own words are looked for, when it has none on the other. */
const GAP_REACH = 30;

/**
 * Where the words the composition does not play come from, by the line and token they start at: of the places
 * that say them, the one closest to the words around that it does play (lib/build/choose-places.ts), or the
 * one a `{@t}` names. Words between kept words of their line are in the gap those leave in the recording,
 * when they are said there. One or two words are only looked for near.
 */
function placesOf(
  project: ResolvedProject, lines: readonly Extract<EdLine, { kind: "l" }>[], assign: readonly (readonly (number | null)[])[], W: PullMap["words"],
  tape: {
    recordingsOf(sp: string): string[];
    /** the recording a kept word plays from */
    playing(g: number): string;
    wordsOf(ref: string): RefWords;
    adjacent(norms: string[], sp: string, gp: number | null, gn: number | null, cutBefore: boolean, cutAfter: boolean): { ref: string; s: RefT; e: RefT } | null;
  },
): Map<string, Hit> {
  const keys: (string | undefined)[] = [], asked: Asked<Hit>[] = [];
  lines.forEach(({ sp, toks, at }, ei) => {
    const add = (key: string | undefined, words: number, copies: Hit[], more: Partial<Asked<Hit>> = {}) => { keys.push(key); asked.push({ copies, who: sp, words, ...more }); };
    const said = (ref: string, norms: string[], inGap = false, lo?: number, hi?: number): Hit[] => {
      const src = tape.wordsOf(ref);
      return findSeq(project, src, norms, sp, lo, hi).map((pos) => ({ ref, src, pos, inGap, start: src[pos[0]].startTime, end: src[pos[pos.length - 1]].endTime }));
    };
    let take: Hit | undefined;
    if (at !== undefined && toks.length) {
      const norms = toks.map((t) => t.n), copies = tape.recordingsOf(sp).flatMap((ref) => said(ref, norms));
      if (copies.length) {
        // its first word plays from there already: that much of the line stays, and the rest of it comes from the same take
        const named = copies.reduce((a, b) => (Math.abs(b.start - at) < Math.abs(a.start - at) ? b : a)), [g0] = assign[ei];
        if (g0 === null || !playsAt(W[g0], named)) return add(placeKey(ei, 0), toks.length, copies, { pin: at });
        take = named;
      }
    }
    for (let k = 0, k2: number; k < toks.length; k = k2) {
      const g = assign[ei][k];
      if (g !== null) {
        // words kept from one clip, as one place
        for (k2 = k + 1; k2 < toks.length && W[assign[ei][k2] ?? -1]?.tau === W[g].tau; k2++);
        const last = W[assign[ei][k2 - 1] ?? g];
        add(undefined, k2 - k, [{ ref: tape.playing(g), start: W[g].s, end: last.e, src: [], pos: [], inGap: false }]);
        continue;
      }
      for (k2 = k; k2 < toks.length && assign[ei][k2] === null; k2++);
      const norms = toks.slice(k, k2).map((t) => t.n), gp = k > 0 ? assign[ei][k - 1] : null, gn = k2 < toks.length ? assign[ei][k2] : null;
      const beside = gp ?? gn;
      const adjacent = tape.adjacent(norms, sp, gp, gn, !!toks[k].cut, k2 < toks.length && !!toks[k2].cut);
      if (adjacent) {
        add(placeKey(ei, k), norms.length, [{ ref: adjacent.ref, start: adjacent.s, end: adjacent.e, src: [], pos: [], inGap: false, adjacent }]);
        continue;
      }
      if (take) {
        const { ref, src } = take, pos = take.pos.slice(k, k2);
        add(placeKey(ei, k), norms.length, [{ ref, src, pos, inGap: gp !== null && gn !== null, start: src[pos[0]].startTime, end: src[pos[pos.length - 1]].endTime }]);
        continue;
      }
      let copies: Hit[] = [];
      if (beside !== null) {
        const ref = tape.playing(beside), src = tape.wordsOf(ref);
        const from = gp !== null ? W[gp].e - 1e-3 : W[beside].s - GAP_REACH, to = gn !== null ? W[gn].s + 1e-3 : W[beside].e + GAP_REACH;
        const lo = src.findIndex((w) => w.startTime >= from), past = src.findIndex((w, i) => i >= lo && w.endTime > to);
        if (lo >= 0) copies = said(ref, norms, true, lo, past < 0 ? src.length : past);
        if (!copies.length && norms.length >= FREE_WORDS) copies = said(ref, norms);
      } else {
        copies = tape.recordingsOf(sp).flatMap((ref) => said(ref, norms));
        if (norms.length < FREE_WORDS) copies = copies.map((c) => ({ ...c, onlyNear: true }));
      }
      add(placeKey(ei, k), norms.length, copies);
    }
  });
  const out = new Map<string, Hit>();
  choosePlaces(asked).forEach(({ place }, i) => { const key = keys[i]; if (key && place) out.set(key, place); });
  return out;
}

/** `dropTexts`: clips with no audio that the edited md now has on tape. */
export function planPush(project: ResolvedProject, map: PullMap, editedMd: string, { dropTexts = [] }: { dropTexts?: string[] } = {}): PushPlan {
  const rc = findComp(project, map.comp);
  const cur = rc.taus.map((t) => t.id);
  if (cur.length !== map.taus.length || cur.some((id, i) => id !== map.taus[i])) {
    throw new Error(`stale map: composition "${map.comp}" changed since the pull (${map.taus.length} → ${cur.length} taus, or reordered) — pull again`);
  }
  const W = map.words;
  const ed = parseEdited(editedMd, map.narrator?.voice);
  const { assign, used } = matchWords(map, ed);
  const lineOf = new Int32Array(W.length).fill(-1);
  map.lines.forEach((l, li) => { if ("sp" in l) for (let g = l.w[0]; g < l.w[1]; g++) lineOf[g] = li; });
  const refToWords = refWordsFor(project);
  const tauById = new Map(rc.taus.map((t) => [t.id, t]));
  const compRef = rc.taus.find((t) => t.audioSegment?.mediaRefId)?.audioSegment?.mediaRefId ?? "";

  const items: Item[] = [];
  const refusals: Refusal[] = [];
  const restored: Restored[] = [];
  /** The recording a speaker's words with no neighbour on their line are looked for in: where they
   *  talk. The unlabelled speaker's is the pull's to say; anyone else's the one the composition plays them from. */
  const recordings = new Map<string, string>();
  for (const w of W) if (!recordings.has(w.sp)) { const a = tauById.get(w.tau)?.audioSegment; if (a?.mediaRefId) recordings.set(w.sp, a.mediaRefId); }
  if (map.narrator) recordings.set(map.narrator.voice, map.narrator.ref);
  const recordingOf = (sp: string): string | undefined => {
    if (!recordings.has(sp)) {
      const seq = project.sequences.find((s) => s.formattedWords.some((w) => speakerOf(project, w) === sp));
      if (seq) recordings.set(sp, seq.mediaRef.id);
    }
    return recordings.get(sp);
  };
  /** That one, then every other sequence they talk in. */
  const recordingsOf = (sp: string): string[] => [...new Set([recordingOf(sp) ?? compRef, ...project.sequences.filter((s) => s.formattedWords.some((w) => speakerOf(project, w) === sp)).map((s) => s.mediaRef.id)])];

  // heading lines → the item index they sit before
  const edHeadAt: { text: string; at: number; ln: number }[] = [];

  /** Words found in a recording, as the spans that play them. */
  function bringIn(ref: string, src: RefWords, pos: number[], chunk: EdTok[], sp: string, inGap: boolean, joins: Restored["joins"]): void {
    // contiguous runs of the hit → one restored span each (skipped source words stay out)
    const runsOf: [number, number][] = [];
    for (let q = 0; q < pos.length; q++) {
      if (q > 0 && pos[q] === pos[q - 1] + 1) runsOf[runsOf.length - 1][1] = q;
      else runsOf.push([q, q]);
    }
    runsOf.forEach(([qa, qb]) => {
      const first = src[pos[qa]], last = src[pos[qb]];
      const prevW = src[pos[qa] - 1], nextW = src[pos[qb] + 1];
      // never re-play audio a kept clip already plays
      const [s0, e0] = clearOfClips(rc.taus, ref,
        later(plus(first.startTime, -RESTORE_PAD), prevW ? between(prevW.endTime, first.startTime) : asRef(0)),
        earlier(plus(last.endTime, RESTORE_PAD), nextW ? between(last.endTime, nextW.startTime) : plus(last.endTime, RESTORE_PAD)),
        first.startTime, last.endTime);
      const r: Restored = { ref, s: s0, e: e0, sp: sp, words: chunk.slice(qa, qb + 1).map((t) => t.t), inGap: inGap, joins: { before: qa > 0 || joins.before, after: qb + 1 < pos.length || joins.after } };
      restored.push(r);
      items.push({ k: "r", r });
    });
  }
  const chosen = placesOf(project, ed.filter((l) => l.kind === "l"), assign, W, { recordingsOf, playing: (g) => playedBy(mustGet(tauById, W[g].tau, "clip")), wordsOf: (ref) => refToWords.get(ref) ?? [],
    adjacent: (norms, sp, gp, gn, cutBefore, cutAfter) => adjacentSpan(project, W, tauById, rc.taus, refToWords, norms, sp, gp, gn, cutBefore, cutAfter) });

  const ordered: (Extract<EdLine, { kind: "l" }> | Extract<EdLine, { kind: "h" }>)[] = ed;
  const walk = (fn: (el: Extract<EdLine, { kind: "l" }>, ei: number) => void) => {
    let ei = 0;
    for (const l of ordered) {
      if (l.kind === "h") edHeadAt.push({ text: l.text, at: items.length, ln: l.ln });
      else fn(l, ei++);
    }
  };
  walk((el, ei) => {
    let k = 0;
    // The line names its take: what it plays now stays when it is that take, else it is brought in from there.
    if (el.at !== undefined && el.toks.length) {
      const { ref, src, pos } = chosen.get(placeKey(ei, 0)) ?? { ref: compRef, src: [], pos: undefined };
      const g0 = assign[ei][0];
      if (pos && !(g0 !== null && playsAt(W[g0], { start: src[pos[0]].startTime }))) {
        for (const g of assign[ei]) if (g !== null) used[g] = 0;
        bringIn(ref, src, pos, el.toks, el.sp, false, { before: false, after: false });
        return;
      }
    }
    while (k < el.toks.length) {
      const g = assign[ei][k];
      if (g !== null) {
        items.push({ k: "w", g });
        k++;
        continue;
      }
      let k2 = k; while (k2 < el.toks.length && assign[ei][k2] === null) k2++;
      const chunk = el.toks.slice(k, k2);
      const norms = chunk.map((t) => t.n);
      const gp = k > 0 ? assign[ei][k - 1] : null;
      const gn = k2 < el.toks.length ? assign[ei][k2] : null;
      const joins = { before: gp !== null, after: gn !== null };
      const hit = chosen.get(placeKey(ei, k));
      if (hit?.adjacent) {
        const r: Restored = { ref: hit.ref, s: hit.adjacent.s, e: hit.adjacent.e, sp: el.sp, words: chunk.map((t) => t.t), inGap: gp !== null && gn !== null, joins, adjacent: true };
        restored.push(r);
        items.push({ k: "r", r });
        k = k2;
        continue;
      }
      if (!hit) {
        // A refused change is a no-op: the pulled words it replaced (unmatched, between the same
        // neighbours, from the same pulled line) stay where they were.
        const back: number[] = [];
        if (gp !== null && gn !== null) { for (let g = gp + 1; g < gn; g++) back.push(g); }
        else if (gn !== null) { for (let g = gn - 1; g >= 0 && lineOf[g] === lineOf[gn]; g--) back.unshift(g); }
        else if (gp !== null) { for (let g = gp + 1; g < W.length && lineOf[g] === lineOf[gp]; g++) back.push(g); }
        const keepBack = back.length > 0 && back.every((g) => !used[g]) ? back : [];
        refusals.push({ ln: el.ln, sp: el.sp, words: chunk.map((t) => t.t), why: (norms.length < FREE_WORDS && gp === null && gn === null ? "too short to place without neighbours" : "not in the recording at this point") + (keepBack.length ? ` — kept the original "${keepBack.map((g) => W[g].t).join(" ")}"` : "") });
        for (const g of keepBack) { used[g] = 1; items.push({ k: "w", g }); }
        k = k2;
        continue;
      }
      bringIn(hit.ref, hit.src, hit.pos, chunk, el.sp, hit.inGap, joins);
      k = k2;
    }
  });

  // A composition has at least one clip. An md that would leave none is refused whole.
  if (!items.length && rc.taus.every((t) => t.audioSegment ?? dropTexts.includes(t.id))) {
    refusals.push({ ln: 1, sp: "", words: [], why: "it has no line to play, and a composition cannot be empty: every line stays" });
    W.forEach((_, g) => items.push({ k: "w", g }));
  }

  const kept = new Set(items.filter((x): x is { k: "w"; g: number } => x.k === "w").map((x) => x.g));
  // expected stream: what the compiled items play
  const expect: { sp: string; n: string }[] = [];
  for (const it of items) {
    if (it.k === "w") expect.push({ sp: W[it.g].sp, n: W[it.g].n });
    else for (const t of it.r.words) { const n = tokenKey(t); if (n) expect.push({ sp: it.r.sp, n }); }
  }

  // each heading by the expected word it stands before
  const wordsBefore = [0];
  for (const it of items) wordsBefore.push(wordsBefore[wordsBefore.length - 1] + (it.k === "w" ? 1 : it.r.words.filter((t) => tokenKey(t)).length));
  const heads = edHeadAt.flatMap(({ text, at, ln }) => {
    const read = headingText(text);
    return read === undefined ? [] : [{ text: read, line: ln, n: wordsBefore[at] }];
  });

  return { comp: map.comp, items, refusals, restored, deleted: W.length - kept.size, expect, dropTexts, headings: (after) => sidesByWord(after, map.comp, heads) };
}

// ─── Compile + apply ──────────────────────────────────────────────────────────

export interface PushResult {
  project: ResolvedProject;
  /** the batches it was made in, each with the project that one was made on */
  steps: { pre: ResolvedProject; edits: Edit[] }[];
  /** Ids of clips whose span changed or that were created/removed. */
  touched: Set<string>;
  removed: string[];
  created: string[];
  moves: number;
  /** Where to listen: each new adjacency in the result, as comp time + the words either side. */
  listenAt: { at: number; before: string; after: string }[];
  /** the headings that were not the md's, and now are */
  headings: HeadingDiff[];
  /** The result pulled back (what the pushed comp reads as). */
  pulled: PullMap;
  verify: {
    streamEqual: boolean; firstDiff: number; ctxGot: string; ctxWant: string; preservedOk: boolean; preservedBad: string[]; headingsOk: boolean; headingsBad: string[];
    /** source audio two neighbouring clips of the result both play, that they did not before
     *  (a restored span over audio the clip beside it already plays): never saved */
    doubled: Doubled[];
    /** the same, where the composition did so before the push, by as much: said, and no reason not to save */
    doubledBefore: Doubled[];
  };
}

/** Overlaps shorter than this (s) are rounding, not audio played twice. */
const DOUBLE_TOL = 0.002;

/** A stretch of a recording that two clips next to each other both play. */
export interface Doubled { ref: string; s: RefT; e: RefT }

/**
 * Audio played twice in a row, what was not before (`now`) and what was (`old`): two clips next to each other in the result
 * that overlap in the recording (a restored span over audio the clip beside it already plays —
 * a stutter). Repeats further apart (a teaser, a line said again on purpose) are not doubling.
 * A struck clip plays nothing. One muted to gain 0 counts all the same: it is a patched word
 * (patch-word-edits.ts), and audio over its span would say the word beside its new take.
 */
export function doubledAudio(before: Tau[], after: Tau[]): { now: Doubled[]; old: Doubled[] } {
  const pairs = (ts: Tau[]): Doubled[] => {
    const playing = ts.filter(isAudioTau).filter((t) => !t.isBlocked && t.audioSegment.duration > 0);
    return playing.slice(1).flatMap(({ audioSegment: b }, i) => {
      const a = playing[i].audioSegment;
      const s = later(a.offset, b.offset), e = earlier(plus(a.offset, a.duration), plus(b.offset, b.duration));
      return a.mediaRefId === b.mediaRefId && e - s > DOUBLE_TOL ? [{ ref: a.mediaRefId, s, e }] : [];
    });
  };
  const was = pairs(before), now: Doubled[] = [], old: Doubled[] = [];
  for (const d of pairs(after)) {
    // by the audio, not the clips' ids: a clip cut again has a new one. Each stands for one, so a second copy is new
    const i = was.findIndex((w) => w.ref === d.ref && d.s >= w.s - DOUBLE_TOL && d.e <= w.e + DOUBLE_TOL);
    if (i >= 0) was.splice(i, 1);
    (i >= 0 ? old : now).push(d);
  }
  return { now, old };
}

const DEL = -1;

/** An edited pull's headings and the composition's markers, each by the index of the word after it. A
 *  marker is on a clip, so a heading with no word after it stands where the last clip starts. */
function sidesByWord(project: ResolvedProject, comp: string, heads: readonly { text: string; line: number; n: number }[]): HeadingSides {
  const { words, lines } = pullComp(project, comp).map;
  const { taus } = findComp(project, comp);
  const last = words.findIndex((w) => w.tau === words[words.length - 1].tau);
  const at = (n: number) => ({ n: n >= words.length ? Math.max(0, last) : n, before: words.slice(n, n + 6).map((w) => w.t).join(" ") });
  const marks: HeadingSides["marks"] = [];
  let n = 0;
  for (const l of lines) {
    if ("sp" in l) { [, n] = l.w; continue; }
    const text = headingText(l.h);
    if (text !== undefined) marks.push({ id: l.m, text, ...at(n) });
  }
  return {
    written: heads.map((h) => ({ text: h.text, line: h.line, ...at(h.n) })),
    marks,
    anchorOf: (i) => {
      const w = words.at(heads[i].n);
      if (!w || heads[i].n >= words.length) return { tauId: taus[taus.length - 1].id, location: 0 };
      const tau = mustGet(new Map(taus.map((t) => [t.id, t])), w.tau, "clip");
      const tw = tauWords(tau, refWordsFor(project));
      const k = tw.findIndex((x) => Math.abs(x.startTime - w.s) < 1e-6);
      return { tauId: tau.id, location: k > 0 ? wordLocations(tau, tw)[k] : 0 };
    },
  };
}

/** Length of the common prefix of two word streams (same normalized word, same speaker). */
export function firstDiff(a: { n: string; sp: string }[], b: { n: string; sp: string }[]): number {
  let i = 0; while (i < a.length && i < b.length && a[i].n === b[i].n && a[i].sp === b[i].sp) i++;
  return i;
}

export function applyPush(project: ResolvedProject, map: PullMap, plan: PushPlan, opts?: { share?: boolean }): PushResult {
  const rc = findComp(project, map.comp);
  const W = map.words;
  const taus = rc.taus;

  // run ids in target order
  const runOf = new Int32Array(W.length).fill(DEL);
  const runs: ({ kind: "w" } | { kind: "r"; r: Restored })[] = [];
  let prevG = -2;
  for (const it of plan.items) {
    if (it.k === "r") { runs.push({ kind: "r", r: it.r }); prevG = -2; continue; }
    if (it.g !== prevG + 1 || runs.length === 0 || runs[runs.length - 1].kind !== "w") runs.push({ kind: "w" });
    runOf[it.g] = runs.length - 1;
    prevG = it.g;
  }

  // per-tau word lists
  const wordsByTi = new Map<number, number[]>();
  W.forEach((w, g) => { const l = wordsByTi.get(w.ti) ?? []; l.push(g); wordsByTi.set(w.ti, l); });

  // the words either side of each clip
  const prevWordAt: number[] = [], nextWordAt: number[] = [];
  { let last = -1; for (let ti = 0; ti < taus.length; ti++) { const ws = wordsByTi.get(ti); prevWordAt[ti] = last; if (ws) last = ws[ws.length - 1]; } }
  { let nxt = W.length; for (let ti = taus.length - 1; ti >= 0; ti--) { const ws = wordsByTi.get(ti); nextWordAt[ti] = nxt; if (ws) nxt = ws[0]; } }
  const stays = (w: number) => w >= 0 && w < W.length && runOf[w] !== DEL;
  /** The run a clip that says nothing goes with: of the clip before it that stays, else of the first one after. */
  const carriedWith = (ti: number): number => {
    let w = prevWordAt[ti];
    while (w >= 0 && !stays(w)) w--;
    if (w < 0) for (w = nextWordAt[ti]; w < W.length && !stays(w); w++);
    if (w < W.length) return runOf[w];
    runs.push({ kind: "w" });
    return runs.length - 1;
  };

  // A. pieces per tau
  type Piece = { s0: RefT; s1: RefT; run: number | undefined };
  const piecesByTi: Piece[][] = [];
  /** clip index → the clip and its audio */
  const changed = new Map<number, { tau: Tau; a: AudioSegment }>();
  taus.forEach((tau, ti) => {
    const a = tau.audioSegment;
    // Text with no audio is not the push's to cut, nor to move but inside a run that moves whole: it is in no
    // run then, and stays. A pause or a struck clip goes when the words on both sides of it do.
    if (!a) {
      const [w, x] = [prevWordAt[ti], nextWordAt[ti]];
      return void piecesByTi.push([{ s0: asRef(0), s1: asRef(0), run: stays(w) && stays(x) && runOf[w] === runOf[x] ? runOf[w] : undefined }]);
    }
    const ws = wordsByTi.get(ti);
    const lo = a.offset, hi = plus(a.offset, a.duration);
    if (!ws) {
      if (stays(prevWordAt[ti]) || stays(nextWordAt[ti])) return void piecesByTi.push([{ s0: lo, s1: hi, run: carriedWith(ti) }]);
      changed.set(ti, { tau, a });
      piecesByTi.push([]);
      return;
    }
    const ps: Piece[] = [];
    let start = lo, run = runOf[ws[0]];
    for (let k = 1; k < ws.length; k++) {
      const r = runOf[ws[k]];
      if (r !== run) {
        const m = earlier(hi, later(lo, between(W[ws[k - 1]].e, W[ws[k]].s)));
        ps.push({ s0: start, s1: m, run });
        start = m; run = r;
      }
    }
    ps.push({ s0: start, s1: hi, run });
    const keptPs = ps.filter((p) => p.run !== DEL && p.s1 - p.s0 >= MIN_TRIM_DUR);
    if (!(keptPs.length === 1 && keptPs[0].s0 === lo && keptPs[0].s1 === hi)) changed.set(ti, { tau, a });
    piecesByTi.push(keptPs);
  });

  const edits: Edit[] = [];
  const removed: string[] = [];
  for (const [ti, { tau, a }] of changed) {
    const ps = piecesByTi[ti];
    if (ps.length === 0) removed.push(tau.id);
    edits.push({ type: "replaceTau", tauId: tau.id, newTaus: ps.map((p) => pieceOf(a, p.s0, p.s1 - p.s0, tau)) });
  }
  const steps: PushResult["steps"] = [];
  const step = (pre: ResolvedProject, es: Edit[]): ResolvedProject => {
    steps.push({ pre, edits: es });
    return applyEdits(pre, es, opts);
  };
  let p1 = edits.length ? step(project, edits) : project;

  // map pieces → ids by walking the new tau list in order
  const after = findComp(p1, map.comp).taus;
  const runTaus: string[][] = runs.map(() => []);
  const inNoRun = new Set<string>();
  {
    let j = 0;
    taus.forEach((tau, ti) => {
      const ps = piecesByTi[ti];
      for (const p of ps) {
        const t = after[j++];
        if (!t) throw new Error("piece walk overran the edited composition");
        if (p.run === undefined) inNoRun.add(t.id);
        else runTaus[p.run].push(t.id);
      }
    });
    if (j !== after.length) throw new Error(`piece walk mismatch: ${j} pieces vs ${after.length} taus`);
  }

  // B. order: the runs that stay put are the ones that keep the most clips where they are
  const pos = new Map(after.flatMap((t, i) => (inNoRun.has(t.id) ? [] : [[t.id, i]])));
  const target = runTaus.flat();
  if (target.length !== pos.size || new Set(target).size !== target.length) throw new Error(`order cover mismatch: target ${target.length} vs comp ${pos.size}`);
  const inOrder = runTaus.filter((ids) => ids.length);
  const at = (ids: string[]) => mustGet(pos, ids[0], "place");
  const staying = new Set(heaviestChain(inOrder, (ids, before) => at(ids) > at(before), (ids) => ids.length));
  const moveEdits: Edit[] = [];
  for (let i = inOrder.length - 1; i >= 0; i--) if (!staying.has(i)) moveEdits.push({ type: "moveTaus", tauIds: inOrder[i], beforeTauId: i + 1 < inOrder.length ? inOrder[i + 1][0] : null });
  if (moveEdits.length) p1 = step(p1, moveEdits);

  // C. restored spans → new clips
  const created: string[] = [];
  const joins = new Map<string | undefined, Restored["joins"]>(); // by new clip
  if (plan.restored.length) {
    // Each goes in right after the clip that precedes it in the target, whatever that plays, and any
    // text beside that; or in front of the first when none does.
    for (let ri = 0; ri < runs.length; ri++) {
      const run = runs[ri];
      if (run.kind !== "r") continue;
      const { r } = run;
      const isClean = (t: Tau | undefined): t is AudioTau =>
        !!t && isAudioTau(t) && t.audioSegment.mediaRefId === r.ref && !t.isBlocked && !t.audioSegment.audioFades && !t.audioSegment.channels && !t.audioSegment.effects?.length;
      const curTaus = findComp(p1, map.comp).taus;
      const byId = new Map(curTaus.map((t) => [t.id, t]));
      let pi = ri - 1; while (pi >= 0 && !runTaus[pi].length) pi--;
      const before = pi >= 0 ? [...runTaus[pi]].reverse() : [];
      const like = before.map((id) => byId.get(id)).find(isClean) ?? curTaus.find(isClean); // a clip of the same recording: its gain and speed
      let [last] = before;
      for (let i = curTaus.findIndex((t) => t.id === last) + 1; last !== undefined && inNoRun.has(curTaus[i]?.id); i++) last = curTaus[i].id;
      const first = runTaus.slice(ri + 1).find((ids) => ids.length)?.[0];
      const place = last !== undefined ? { afterTauId: last } : first !== undefined ? { beforeTauId: first } : undefined;
      if (!place) throw new Refused(`"${map.comp}" has no clip of a recording to put the draft's new line beside: build it again`);
      p1 = step(p1, [{ type: "insertTaus", ...place, newTaus: [{ ...pieceOf(like?.audioSegment ?? { mediaRefId: r.ref }, r.s, r.e - r.s), mediaRefId: r.ref }] }]);
      const { id } = must(findComp(p1, map.comp).taus.find((t) => !byId.has(t.id)), "the clip put in");
      runTaus[ri].push(id);
      created.push(id);
      joins.set(id, r.joins);
    }
  }

  // C2. a restored clip joins its neighbours cleanly. Its span was chosen from the words around
  // it in the recording; the clip it now sits beside was cut earlier, and may run a little
  // past that boundary (its own padding, or the half-way point of a cut made before). Where
  // the two overlap, that sliver of audio played twice. So the neighbour is trimmed back to
  // where the restored clip starts (or forward to where it ends), provided no word of the
  // neighbour's lies in the overlap; and where the two are one line of the text and then flush in the
  // recording they become one clip again, by the same lossless rule `merge-contiguous` uses.
  const rejoined: string[] = []; // ids of original clips this changed or absorbed
  if (created.length) {
    const isNew = new Set(created);
    const refW = refWordsFor(p1);
    const inside = ({ audioSegment: a }: AudioTau) => {
      return (refW.get(a.mediaRefId) ?? []).filter((w) => w.startTime >= a.offset - 1e-3 && w.endTime <= a.offset + a.duration + 1e-3);
    };
    const ok = (t: Tau | undefined, ref: string): t is AudioTau => !!t && !isNew.has(t.id) && !t.isBlocked && isAudioTau(t) && t.audioSegment.mediaRefId === ref;
    const cur = findComp(p1, map.comp).taus;
    const trims: Edit[] = [];
    cur.forEach((t, i) => {
      if (!isNew.has(t.id) || !isAudioTau(t)) return;
      const seg = t.audioSegment;
      const s0 = seg.offset, s1 = plus(seg.offset, seg.duration);
      const prev = cur[i - 1], next = cur[i + 1];
      if (ok(prev, seg.mediaRefId)) {
        const a = prev.audioSegment;
        const aEnd = a.offset + a.duration;
        if (a.offset < s0 && aEnd > s0 + 1e-4 && s0 - a.offset >= MIN_TRIM_DUR && inside(prev).every((w) => w.endTime <= s0 + 1e-3)) {
          trims.push({ type: "replaceTau", tauId: prev.id, newTaus: [pieceOf(a, a.offset, s0 - a.offset)], trim: true });
          rejoined.push(prev.id);
        }
      }
      if (ok(next, seg.mediaRefId)) {
        const b = next.audioSegment;
        const bEnd = plus(b.offset, b.duration);
        if (b.offset > s0 && b.offset < s1 - 1e-4 && bEnd - s1 >= MIN_TRIM_DUR && inside(next).every((w) => w.startTime >= s1 - 1e-3)) {
          trims.push({ type: "replaceTau", tauId: next.id, newTaus: [pieceOf(b, s1, bEnd - s1)], trim: true });
          rejoined.push(next.id);
        }
      }
    });
    if (trims.length) p1 = step(p1, trims);
    const fc = findComp(p1, map.comp);
    const apart = anchoredTauIds(fc.composition.timeline);
    fc.taus.forEach((t, i) => { if (!joins.get(t.id)?.before && !joins.get(fc.taus[i - 1]?.id)?.after) apart.add(t.id); });
    const merged = contiguousRuns(fc.taus, apart).runs.flatMap((r) => r.tauIds);
    if (merged.length) {
      rejoined.push(...merged.filter((id) => !isNew.has(id)));
      p1 = step(p1, buildMergeContiguousEdits(fc.taus, apart));
    }
  }

  // C3. text clips whose words now play
  const dropped = plan.dropTexts.filter((id) => findComp(p1, map.comp).taus.some((t) => t.id === id));
  if (dropped.length) p1 = step(p1, dropped.map((tauId) => ({ type: "replaceTau" as const, tauId, newTaus: [] })));

  // D. the headings, last: the words are where they stay
  const { edits: marked, diffs: headings } = headingEdits(findComp(p1, map.comp), plan.headings(p1));
  if (marked.length) p1 = step(p1, marked);

  // verify
  const final = findComp(p1, map.comp).taus;
  const got = compWordStream(p1, map.comp);
  const fd = firstDiff(got, plan.expect);
  const streamEqual = fd === got.length && fd === plan.expect.length;
  const ctx = (s: { sp: string; n: string }[]) => s.slice(Math.max(0, fd - 6), fd + 6).map((x) => `${x.sp[0]}:${x.n}`).join(" ");
  const touched = new Set<string>([...[...changed.values()].map((c) => c.tau.id), ...created, ...rejoined, ...dropped]);
  const before = new Map(taus.map((t) => [t.id, t]));
  const preservedBad: string[] = [];
  for (const t of final) {
    const b = before.get(t.id);
    if (!b || touched.has(t.id)) continue;
    if (JSON.stringify({ ...b }) !== JSON.stringify({ ...t })) preservedBad.push(t.id);
  }
  for (const id of map.taus) if (!touched.has(id) && !final.some((t) => t.id === id)) preservedBad.push(`${id} (missing)`);

  // headings: the composition's are now the md's
  const { written, marks } = plan.headings(p1);
  const headBad = matchHeadings(written, marks).diffs.map(describeHeading);

  // where to listen: adjacencies in the result that weren't adjacent before
  const wasNext = new Map(taus.map((t, i) => [t.id, taus[i + 1]?.id]));
  const listenAt: PushResult["listenAt"] = [];
  const refToWords = refWordsFor(p1);
  const wordsOf = (t: Tau) => {
    const a = t.audioSegment; if (!a?.mediaRefId) return [];
    return (refToWords.get(a.mediaRefId) ?? []).filter((w) => w.startTime >= a.offset - 1e-3 && w.endTime <= a.offset + a.duration + 1e-3);
  };
  const places = compPlaces(final);
  for (let i = 0; i < final.length; i++) {
    const t = final[i], n = final[i + 1];
    if (!n || wasNext.get(t.id) === n.id) continue;
    let bi = i; while (bi >= 0 && !wordsOf(final[bi]).length) bi--;
    let ai = i + 1; while (ai < final.length && !wordsOf(final[ai]).length) ai++;
    const bw = bi >= 0 ? wordsOf(final[bi]).slice(-4).map((w) => w.formatted).join(" ") : "";
    const aw = ai < final.length ? wordsOf(final[ai]).slice(0, 4).map((w) => w.formatted).join(" ") : "";
    listenAt.push({ at: places[i].end, before: bw, after: aw });
  }

  const doubled = doubledAudio(taus, final);
  return {
    project: p1, steps, touched, removed: [...removed, ...dropped], created, moves: moveEdits.length, listenAt, headings, pulled: pullComp(p1, map.comp).map,
    verify: { streamEqual, firstDiff: fd, ctxGot: ctx(got), ctxWant: ctx(plan.expect), preservedOk: preservedBad.length === 0, preservedBad, headingsOk: headBad.length === 0, headingsBad: headBad, doubled: doubled.now, doubledBefore: doubled.old },
  };
}

