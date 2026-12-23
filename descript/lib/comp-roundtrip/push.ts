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
 *              then anywhere in the recording for a run of 3+ words (a dropped line). Anything
 *              still unmatched is REFUSED — text that isn't on tape is never guessed.
 *   3. COMPILE the target word order into clip edits:
 *              A. each touched clip → its kept pieces (`replaceTau`; cut point = gap midpoint),
 *              B. restored spans → new clips (`replaceTau` on a clean anchor, then moved),
 *              C. clip order → `moveTaus` for every run not on the longest already-ordered chain.
 *   4. VERIFY  in memory: the result's word stream equals the edited markdown's (minus refusals),
 *              every clip the edit didn't reach is unchanged, and no two neighbouring clips newly
 *              play the same audio (`newlyDoubled`).
 *
 * Clips are never re-specified unless their kept span changes, so FST micro-edits, blocked spans
 * and auto-ops cuts outside the edit survive. Pure: no I/O; the CLI owns load/gate/save.
 */

import { plus, asRef, between, earlier, later } from "../clock-types.js";
import type { RefT } from "../clock-types.js";
import type { AudioSegment, ResolvedProject, Tau, AudioTau } from "../types.js";
import { isAudioTau } from "../types.js";
import type { RefWords } from "../text-layer.js";
import type { Edit } from "../store/types.js";
import { applyEdits } from "../store/apply-edits.js";
import { compPlaces } from "../coordinate-clock.js";
import { pieceOf } from "../clip-piece.js";
import { ANCHOR_RE, parseAnchorTime } from "../build/draft-model.js";
import { tokenKey } from "../word-key.js";
import { MIN_TRIM_DUR } from "../fst/edits.js";
import { findComp } from "../comp-edits.js";
import { anchoredTauIds, buildMergeContiguousEdits, contiguousRuns } from "../merge-contiguous-edits.js";
import { refWordsFor, speakerOf, compWordStream, pullComp, tauWords, wordLocations, type PullMap } from "./pull.js";
import { mustGet } from "../maps.js";

// ─── Parse ────────────────────────────────────────────────────────────────────

/** `cut`: a ` ... ` stands between this word and the one before it on its line (a cut the
 *  restore must not join across; from-draft writes it next to restored words). */
export interface EdTok { t: string; n: string; cut?: true }
/** `at`: the line ends in a `{@t}`, the source second its take starts at. */
export type EdLine = { kind: "h"; text: string; ln: number } | { kind: "l"; sp: string; toks: EdTok[]; ln: number; at?: number };

/** `voice`: the speaker a bare paragraph is (a pull that writes its narration bare); without one a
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

/** Which pulled heading each edited one is: the same words in order; the same words moved; and, between
 *  two that match, as many worded anew as are missing. */
export function pairHeadings(pulled: string[], edited: string[]): [number, number][] {
  const inOrder = lcsPairs(pulled, edited, (a, b) => a === b);
  const freeP = new Set(pulled.keys()), freeE = new Set(edited.keys());
  const out: [number, number][] = [];
  const pair = (i: number, j: number) => { out.push([i, j]); freeP.delete(i); freeE.delete(j); };
  for (const [i, j] of inOrder) pair(i, j);
  for (const j of [...freeE]) {
    const i = [...freeP].find((k) => pulled[k] === edited[j]);
    if (i !== undefined) pair(i, j);
  }
  const ends = [[-1, -1], ...inOrder, [pulled.length, edited.length]];
  for (let q = 0; q + 1 < ends.length; q++) {
    const is = [...freeP].filter((i) => i > ends[q][0] && i < ends[q + 1][0]), js = [...freeE].filter((j) => j > ends[q][1] && j < ends[q + 1][1]);
    if (is.length === js.length) is.forEach((i, k) => pair(i, js[k]));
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
  /** taken from right against a kept clip (that clip extended over them), not searched for */
  adjacent?: boolean;
}
export interface Refusal { ln: number; sp: string; words: string[]; why: string }

const RESTORE_PAD = 0.25;

/** Max source words skipped between two consecutive restored words (fillers the auto-ops cut). */
const MAX_SKIP = 3;

/** Places in `src` (time-sorted words) where `norms` occur in order, speaker-matched, with at most
 *  MAX_SKIP other words between consecutive ones. Each hit is the src index of every token. */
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
  return out;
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
  headingChanges: string[];
  /** Markers whose heading the md words differently. */
  renames: { id: string; from: string; text: string }[];
  /** Text clips to take out: narration that now plays its recording. */
  dropTexts: string[];
  /** Matched headings: the marker, and the item / expected-word index it must sit before. */
  heads: { markerId: string; text: string; at: number; wordAt: number }[];
}

/** The recording a clip with words plays. */
function playedBy(tau: Tau): string {
  if (!isAudioTau(tau)) throw new Error(`clip ${tau.id} has words but plays no recording`);
  return tau.audioSegment.mediaRefId;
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
  let lastSrc: { ref: string; t: number } | null = null;
  const lastIn = new Map<string, number>(); // recording → where its last word written ends
  /** The recording a speaker's words with no neighbour on their line are looked for in: where they
   *  talk. The narration's voice talks in its own; anyone else in the one the composition plays them from. */
  const recordings = new Map<string, string>();
  for (const w of W) if (!recordings.has(w.sp)) { const a = tauById.get(w.tau)?.audioSegment; if (a?.mediaRefId) recordings.set(w.sp, a.mediaRefId); }
  if (map.narrator) recordings.set(map.narrator.voice, map.narrator.ref);
  const recordingOf = (sp: string): string | undefined => {
    if (!recordings.has(sp)) {
      const seq = project.sequences.find((s) => s.mediaRef.id !== map.narrator?.ref && s.formattedWords.some((w) => speakerOf(project, w) === sp));
      if (seq) recordings.set(sp, seq.mediaRef.id);
    }
    return recordings.get(sp);
  };

  // heading lines → the item index they sit before
  const edHeadAt: { text: string; at: number }[] = [];

  /** Words found in a recording, as the spans that play them. */
  function bringIn(ref: string, src: RefWords, pos: number[], chunk: EdTok[], sp: string, inGap: boolean): void {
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
      const r: Restored = { ref, s: s0, e: e0, sp: sp, words: chunk.slice(qa, qb + 1).map((t) => t.t), inGap: inGap };
      restored.push(r);
      items.push({ k: "r", r });
    });
    lastSrc = { ref, t: src[pos[pos.length - 1]].endTime };
    lastIn.set(ref, src[pos[pos.length - 1]].endTime);
  }

  const ordered: (Extract<EdLine, { kind: "l" }> | Extract<EdLine, { kind: "h" }>)[] = ed;
  const walk = (fn: (el: Extract<EdLine, { kind: "l" }>, ei: number) => void) => {
    let ei = 0;
    for (const l of ordered) {
      if (l.kind === "h") edHeadAt.push({ text: l.text, at: items.length });
      else fn(l, ei++);
    }
  };
  walk((el, ei) => {
    let k = 0;
    // The line names its take: what it plays now stays when it is that take, else it is brought in from there.
    if (el.at !== undefined && el.toks.length) {
      const { at } = el, ref = recordingOf(el.sp) ?? compRef, src = refToWords.get(ref) ?? [];
      const off = (p: number[]) => Math.abs(src[p[0]].startTime - at);
      const [pos] = findSeq(project, src, el.toks.map((t) => t.n), el.sp).sort((a, b) => off(a) - off(b) || a[a.length - 1] - a[0] - (b[b.length - 1] - b[0]));
      const g0 = assign[ei][0];
      if (pos && !(g0 !== null && Math.abs(W[g0].s - src[pos[0]].startTime) < 1e-3)) {
        for (const g of assign[ei]) if (g !== null) used[g] = 0;
        bringIn(ref, src, pos, el.toks, el.sp, false);
        return;
      }
    }
    while (k < el.toks.length) {
      const g = assign[ei][k];
      if (g !== null) {
        items.push({ k: "w", g });
        lastSrc = { ref: tauById.get(W[g].tau)?.audioSegment?.mediaRefId ?? compRef, t: W[g].e };
        lastIn.set(lastSrc.ref, lastSrc.t);
        k++;
        continue;
      }
      let k2 = k; while (k2 < el.toks.length && assign[ei][k2] === null) k2++;
      const chunk = el.toks.slice(k, k2);
      const norms = chunk.map((t) => t.n);
      const gp = k > 0 ? assign[ei][k - 1] : null;
      const gn = k2 < el.toks.length ? assign[ei][k2] : null;
      const beside = gp ?? gn;
      const ref = beside !== null ? playedBy(mustGet(tauById, W[beside].tau, "clip")) : recordingOf(el.sp) ?? (lastSrc as { ref: string } | null)?.ref ?? compRef;
      const src = refToWords.get(ref) ?? [];
      // 0) right against the kept clip either side on its line, unless the line cuts between
      //    them (` ... `)
      const adj = adjacentSpan(project, W, tauById, rc.taus, refToWords, norms, el.sp, gp, gn, !!chunk[0].cut, k2 < el.toks.length && !!el.toks[k2].cut);
      if (adj) {
        const r: Restored = { ref: adj.ref, s: adj.s, e: adj.e, sp: el.sp, words: chunk.map((t) => t.t), inGap: gp !== null && gn !== null, adjacent: true };
        restored.push(r);
        items.push({ k: "r", r });
        lastSrc = { ref: adj.ref, t: adj.e };
        lastIn.set(adj.ref, adj.e);
        k = k2;
        continue;
      }
      let hit: { pos: number[]; inGap: boolean } | null = null;
      const near = lastIn.get(ref) ?? null;
      const windowIdx = (t0: number, t1: number): [number, number] => {
        const lo = src.findIndex((w) => w.startTime >= t0);
        if (lo < 0) return [0, 0];
        let hi = lo; while (hi < src.length && src[hi].endTime <= t1) hi++;
        return [lo, hi];
      };
      // a) inside the source gap between matched neighbours
      const wp = gp === null ? null : W[gp], wn = gn === null ? null : W[gn];
      if (wp || wn) {
        const t0 = wp ? wp.e - 1e-3 : (wn?.s ?? 0) - 30;
        const t1 = wn ? wn.s + 1e-3 : (wp?.e ?? 0) + 30;
        const [lo, hi] = windowIdx(t0, t1);
        const hits = findSeq(project, src, norms, el.sp, lo, hi);
        if (hits.length) hit = { pos: gp !== null ? hits[0] : hits[hits.length - 1], inGap: true };
      }
      // b) a short line with no neighbours: just after the previous kept word
      if (!hit && norms.length < 3 && gp === null && gn === null && near !== null) {
        const [lo, hi] = windowIdx(near - 2, near + 60);
        const hits = findSeq(project, src, norms, el.sp, lo, hi);
        if (hits.length) hit = { pos: hits[0], inGap: false };
      }
      // c) anywhere in the recording, for 3+ words, nearest the previous kept word
      if (!hit && norms.length >= 3) {
        const hits = findSeq(project, src, norms, el.sp);
        if (hits.length) hit = { pos: hits.sort((a, b) => Math.abs(src[a[0]].startTime - (near ?? 0)) - Math.abs(src[b[0]].startTime - (near ?? 0)))[0], inGap: false };
      }
      if (!hit) {
        // A refused change is a no-op: the pulled words it replaced (unmatched, between the same
        // neighbours, from the same pulled line) stay where they were.
        const back: number[] = [];
        if (gp !== null && gn !== null) { for (let g = gp + 1; g < gn; g++) back.push(g); }
        else if (gn !== null) { for (let g = gn - 1; g >= 0 && lineOf[g] === lineOf[gn]; g--) back.unshift(g); }
        else if (gp !== null) { for (let g = gp + 1; g < W.length && lineOf[g] === lineOf[gp]; g++) back.push(g); }
        const keepBack = back.length > 0 && back.every((g) => !used[g]) ? back : [];
        refusals.push({ ln: el.ln, sp: el.sp, words: chunk.map((t) => t.t), why: (norms.length < 3 && gp === null && gn === null ? "too short to place without neighbours" : "not in the recording at this point") + (keepBack.length ? ` — kept the original "${keepBack.map((g) => W[g].t).join(" ")}"` : "") });
        for (const g of keepBack) { used[g] = 1; items.push({ k: "w", g }); }
        k = k2;
        continue;
      }
      bringIn(ref, src, hit.pos, chunk, el.sp, hit.inGap);
      k = k2;
    }
  });

  const kept = new Set(items.filter((x): x is { k: "w"; g: number } => x.k === "w").map((x) => x.g));
  // expected stream: what the compiled items play
  const expect: { sp: string; n: string }[] = [];
  for (const it of items) {
    if (it.k === "w") expect.push({ sp: W[it.g].sp, n: W[it.g].n });
    else for (const t of it.r.words) { const n = tokenKey(t); if (n) expect.push({ sp: it.r.sp, n }); }
  }

  // headings: match edited headings to pulled markers by text, in order. Moving a heading (or a
  // line across one) re-anchors its marker; one worded anew where another is missing renames it; adding or deleting one is not applied.
  const pulledHeads = map.lines.filter((l): l is { h: string; m: string } => "h" in l);
  const headingChanges: string[] = [];
  const heads: PushPlan["heads"] = [];
  const hp = pairHeadings(pulledHeads.map((p) => p.h), edHeadAt.map((e) => e.text));
  const usedP = new Set(hp.map(([i]) => i));
  const renames: PushPlan["renames"] = [];
  for (const [i, j] of hp) if (pulledHeads[i].h !== edHeadAt[j].text) renames.push({ id: pulledHeads[i].m, from: pulledHeads[i].h, text: edHeadAt[j].text });
  edHeadAt.forEach((e, j) => {
    const i = hp.find(([, jj]) => jj === j)?.[0];
    if (i === undefined) { headingChanges.push(`new heading "${e.text}" — not applied (markers are moved and reworded, never added)`); return; }
    // item index → word-stream index
    let wi = 0; for (let q = 0; q < e.at; q++) { const it = items[q]; wi += it.k === "w" ? 1 : it.r.words.filter((t) => tokenKey(t)).length; }
    heads.push({ markerId: pulledHeads[i].m, text: e.text, at: e.at, wordAt: wi });
  });
  pulledHeads.forEach((p, i) => { if (!usedP.has(i)) headingChanges.push(`heading "${p.h}" missing from the md — its marker is left where its words take it`); });

  return { comp: map.comp, items, refusals, restored, deleted: W.length - kept.size, expect, headingChanges, renames, dropTexts, heads };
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
  /** Indices into map.words of the words in moved runs (a backward step into or out of one is expected). */
  moved: Set<number>;
  /** Where to listen: each new adjacency in the result, as comp time + the words either side. */
  listenAt: { at: number; before: string; after: string }[];
  markerMoves: number;
  /** The result pulled back (what the pushed comp reads as). */
  pulled: PullMap;
  verify: {
    streamEqual: boolean; firstDiff: number; ctxGot: string; ctxWant: string; preservedOk: boolean; preservedBad: string[]; headingsOk: boolean; headingsBad: string[];
    /** source audio two neighbouring clips of the result both play, that they did not before
     *  (a restored span over audio the clip beside it already plays): never saved */
    doubled: { ref: string; s: RefT; e: RefT }[];
  };
}

/** Overlaps shorter than this (s) are rounding, not audio played twice. */
const DOUBLE_TOL = 0.002;

/**
 * Audio played twice in a row that was not before: two clips next to each other in the result
 * that overlap in the recording (a restored span over audio the clip beside it already plays —
 * a stutter). Repeats further apart (a teaser, a line said again on purpose) are not doubling.
 * A struck clip plays nothing. One muted to gain 0 counts all the same: it is a patched word
 * (patch-word-edits.ts), and audio over its span would say the word beside its new take.
 */
export function newlyDoubled(before: Tau[], after: Tau[]): { ref: string; s: RefT; e: RefT }[] {
  const playing = (ts: Tau[]) => ts.filter(isAudioTau).filter((t) => !t.isBlocked && t.audioSegment.duration > 0);
  const overlap = (x: AudioTau, y: AudioTau): [RefT, RefT] | null => {
    const a = x.audioSegment, b = y.audioSegment;
    if (a.mediaRefId !== b.mediaRefId) return null;
    const s0 = later(a.offset, b.offset), s1 = earlier(plus(a.offset, a.duration), plus(b.offset, b.duration));
    return s1 - s0 > DOUBLE_TOL ? [s0, s1] : null;
  };
  const was = new Map<string, number>();
  const b = playing(before);
  for (let i = 0; i + 1 < b.length; i++) { const o = overlap(b[i], b[i + 1]); if (o) was.set(`${b[i].id}|${b[i + 1].id}`, o[1] - o[0]); }
  const out: { ref: string; s: RefT; e: RefT }[] = [];
  const a = playing(after);
  for (let i = 0; i + 1 < a.length; i++) {
    const o = overlap(a[i], a[i + 1]);
    if (o && !((was.get(`${a[i].id}|${a[i + 1].id}`) ?? -1) >= o[1] - o[0] - DOUBLE_TOL)) out.push({ ref: a[i].audioSegment.mediaRefId, s: o[0], e: o[1] });
  }
  return out;
}

const DEL = -1;

/** markerId → index of the first word after the heading (words.length when none follows). */
function headingWordIndex(m: PullMap): Map<string, number> {
  const at = new Map<string, number>();
  m.lines.forEach((l, li) => {
    if (!("h" in l)) return;
    let n = li + 1; while (n < m.lines.length && "h" in m.lines[n]) n++;
    const nl = m.lines[n];
    at.set(l.m, nl && "sp" in nl ? nl.w[0] : m.words.length);
  });
  return at;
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

  // state of a wordless tau: preceding word's run, else following
  const prevWordAt: number[] = [], nextWordAt: number[] = [];
  { let last = -1; for (let ti = 0; ti < taus.length; ti++) { const ws = wordsByTi.get(ti); prevWordAt[ti] = last; if (ws) last = ws[ws.length - 1]; } }
  { let nxt = -1; for (let ti = taus.length - 1; ti >= 0; ti--) { const ws = wordsByTi.get(ti); nextWordAt[ti] = nxt; if (ws) nxt = ws[0]; } }

  // A. pieces per tau
  type Piece = { s0: RefT; s1: RefT; run: number };
  const piecesByTi: Piece[][] = [];
  /** clip index → the clip and its audio */
  const changed = new Map<number, { tau: Tau; a: AudioSegment }>();
  taus.forEach((tau, ti) => {
    const a = tau.audioSegment;
    if (!a) {
      // Text with no audio is not the push's to cut: it stays after the clip it follows, or
      // before the first one left.
      let w = prevWordAt[ti];
      while (w >= 0 && runOf[w] === DEL) w--;
      if (w < 0) for (w = Math.max(0, nextWordAt[ti]); w < W.length && runOf[w] === DEL; w++);
      if (w >= W.length) { runs.push({ kind: "w" }); piecesByTi.push([{ s0: asRef(0), s1: asRef(0), run: runs.length - 1 }]); }
      else piecesByTi.push([{ s0: asRef(0), s1: asRef(0), run: runOf[w] }]);
      return;
    }
    const lo = a.offset, hi = plus(a.offset, a.duration);
    const ws = wordsByTi.get(ti);
    if (!ws) {
      const p = prevWordAt[ti], n = nextWordAt[ti];
      const run = p >= 0 && runOf[p] !== DEL ? runOf[p] : n >= 0 ? runOf[n] : p >= 0 ? runOf[p] : DEL;
      if (run === DEL) changed.set(ti, { tau, a });
      piecesByTi.push(run === DEL ? [] : [{ s0: lo, s1: hi, run }]);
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
  {
    let j = 0;
    taus.forEach((tau, ti) => {
      const ps = piecesByTi[ti];
      for (const p of ps) {
        const t = after[j++];
        if (!t) throw new Error("piece walk overran the edited composition");
        runTaus[p.run].push(t.id);
      }
    });
    if (j !== after.length) throw new Error(`piece walk mismatch: ${j} pieces vs ${after.length} taus`);
  }

  // B. restored spans → new clips on a clean anchor
  const created: string[] = [];
  if (plan.restored.length) {
    // Each restored span goes in right after the clip that precedes it in the target (so nothing
    // near an unrelated marker is disturbed), falling back to the first clean clip.
    for (let ri = 0; ri < runs.length; ri++) {
      const run = runs[ri];
      if (run.kind !== "r") continue;
      const { r } = run;
      const isClean = (t: Tau | undefined): t is AudioTau =>
        !!t && isAudioTau(t) && t.audioSegment.mediaRefId === r.ref && !t.isBlocked && !t.audioSegment.audioFades && !t.audioSegment.channels && !t.audioSegment.effects?.length;
      const curTaus = findComp(p1, map.comp).taus;
      const byId = new Map(curTaus.map((t) => [t.id, t]));
      let pi = ri - 1; while (pi >= 0 && !runTaus[pi].length) pi--;
      const before = pi >= 0 ? [...runTaus[pi]].reverse().map((id) => byId.get(id)) : [];
      const like = before.find(isClean) ?? curTaus.find(isClean); // a clip of the same recording: its gain and speed
      // Beside a clip of its own recording when the one before it is that; else straight after the one
      // before it, whatever that plays, so the clips around are not moved.
      const anchor = before.find(isClean) ?? before[0] ?? like ?? curTaus[0];
      if (!anchor) throw new Error("no clip to insert restored audio next to");
      p1 = step(p1, [{ type: "insertTaus", afterTauId: anchor.id, newTaus: [{ ...pieceOf(like?.audioSegment ?? { mediaRefId: r.ref }, r.s, r.e - r.s), mediaRefId: r.ref }] }]);
      const t2 = findComp(p1, map.comp).taus;
      const id = t2[t2.findIndex((t) => t.id === anchor.id) + 1].id;
      runTaus[ri].push(id);
      created.push(id);
    }
  }

  // C. order: target = runs in order; move runs off the longest increasing chain
  const curOrder = findComp(p1, map.comp).taus.map((t) => t.id);
  const pos = new Map(curOrder.map((id, i) => [id, i]));
  const target = runTaus.flat();
  if (target.length !== curOrder.length || new Set(target).size !== target.length) throw new Error(`order cover mismatch: target ${target.length} vs comp ${curOrder.length}`);
  const runPos = runTaus.map((ids) => (ids.length ? mustGet(pos, ids[0], "place") : -1));
  // runs whose taus are contiguous and in place relative to each other: LIS over runPos
  const lisKeep = new Set<number>();
  {
    const idx = runTaus.map((_, i) => i).filter((i) => runTaus[i].length && runTaus[i].every((id, k) => pos.get(id) === runPos[i] + k));
    const tails: number[] = [], prev = new Map<number, number>();
    for (const i of idx) {
      let lo = 0, hi = tails.length;
      while (lo < hi) { const m2 = (lo + hi) >> 1; if (runPos[tails[m2]] < runPos[i]) lo = m2 + 1; else hi = m2; }
      if (lo > 0) prev.set(i, tails[lo - 1]);
      tails[lo] = i;
    }
    let c: number | undefined = tails[tails.length - 1];
    while (c !== undefined) { lisKeep.add(c); c = prev.get(c); }
  }
  const moveEdits: Edit[] = [];
  const movedRuns = new Set<number>();
  for (let i = runTaus.length - 1; i >= 0; i--) {
    if (!runTaus[i].length || lisKeep.has(i)) continue;
    movedRuns.add(i);
    let n = i + 1; while (n < runTaus.length && !runTaus[n].length) n++;
    moveEdits.push({ type: "moveTaus", tauIds: runTaus[i], beforeTauId: n < runTaus.length ? runTaus[n][0] : null });
  }
  if (moveEdits.length) p1 = step(p1, moveEdits);
  const moved = new Set<number>();
  runOf.forEach((r, g) => { if (movedRuns.has(r)) moved.add(g); });

  // C2. a restored clip joins its neighbours cleanly. Its span was chosen from the words around
  // it in the recording; the clip it now sits beside was cut earlier, and may run a little
  // past that boundary (its own padding, or the half-way point of a cut made before). Where
  // the two overlap, that sliver of audio played twice. So the neighbour is trimmed back to
  // where the restored clip starts (or forward to where it ends), provided no word of the
  // neighbour's lies in the overlap; and clips that are then flush in the recording become one
  // clip again, by the same lossless rule `merge-contiguous` uses.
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
    const { runs: flush } = contiguousRuns(fc.taus, anchoredTauIds(fc.composition.timeline));
    const mine = flush.filter((r) => r.tauIds.some((id) => isNew.has(id)));
    if (mine.length) {
      for (const r of mine) for (const id of r.tauIds) if (!isNew.has(id)) rejoined.push(id);
      p1 = step(p1, buildMergeContiguousEdits(fc.taus, anchoredTauIds(fc.composition.timeline), mine.map((r) => r.tauIds[0])));
    }
  }

  // C3. text clips whose words now play
  const dropped = plan.dropTexts.filter((id) => findComp(p1, map.comp).taus.some((t) => t.id === id));
  if (dropped.length) p1 = step(p1, dropped.map((tauId) => ({ type: "replaceTau" as const, tauId, newTaus: [] })));
  if (plan.renames.length) p1 = step(p1, [{ type: "setMarkerTexts", compositionId: findComp(p1, map.comp).composition.id, texts: plan.renames.map(({ id, text }) => ({ id, text })) }]);

  // D. markers: a heading whose following word changed is re-anchored to the word it now precedes
  let markerMoves = 0;
  {
    const after2 = pullComp(p1, map.comp).map;
    const nextWord = headingWordIndex(after2);
    const refW = refWordsFor(p1);
    const fc = findComp(p1, map.comp);
    const tauOf = new Map(fc.taus.map((t) => [t.id, t]));
    const anchors: { markerId: string; tauId: string; location: number }[] = [];
    for (const h of plan.heads) {
      if (nextWord.get(h.markerId) === h.wordAt || h.wordAt >= after2.words.length) continue;
      const w = after2.words[h.wordAt];
      const tau = mustGet(tauOf, w.tau, "clip");
      const tw = tauWords(tau, refW);
      const k = tw.findIndex((x) => Math.abs(x.startTime - w.s) < 1e-6);
      anchors.push({ markerId: h.markerId, tauId: tau.id, location: k >= 0 ? wordLocations(tau, tw)[k] : 0 });
    }
    if (anchors.length) { p1 = step(p1, [{ type: "setMarkerAnchors", compositionId: fc.composition.id, anchors }]); markerMoves = anchors.length; }
  }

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

  // headings: every matched marker now sits before the word the edited md put it before. One with
  // nothing after it has no such word: a marker is on a clip, and stays on the one it is on.
  const after3 = pullComp(p1, map.comp).map;
  const headBad: string[] = [];
  {
    const at = headingWordIndex(after3);
    for (const h of plan.heads) if (h.wordAt < after3.words.length && at.get(h.markerId) !== h.wordAt) headBad.push(`"${h.text}" at word ${at.get(h.markerId)}, want ${h.wordAt}`);
  }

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

  return {
    project: p1, steps, touched, removed: [...removed, ...dropped], created, moves: moveEdits.length, moved, listenAt, markerMoves, pulled: after3,
    verify: { streamEqual, firstDiff: fd, ctxGot: ctx(got), ctxWant: ctx(plan.expect), preservedOk: preservedBad.length === 0, preservedBad, headingsOk: headBad.length === 0, headingsBad: headBad, doubled: newlyDoubled(taus, final) },
  };
}

