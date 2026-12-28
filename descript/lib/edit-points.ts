/**
 * edit-points.ts — where a clip edge can go, in sequence time, from one track's labels.
 *
 * The planning half of the generic edit commands (`descript edge`, `descript mute`, `descript cut`,
 * `descript spread`, cli/fst-ops.ts) and of `problems show`'s printed options. Pure: the caller
 * fetches the labels (the server's `/labels`, already in sequence time), the level (`/peaks`
 * rms) and the composition's clips, and gets back times.
 *
 *   findEdge         the clip edge at a composition time (refuses two without `edge`)
 *   wordTarget       `--to-word "<words>" [--before|--after]`: the one occurrence near the edge
 *                    (refuses several without `--word-at`), and where the edge lands at that word boundary (in the pause there, else
 *                    at the quietest point within 120 ms of it: the tiler's tiles and the
 *                    track's level, never Descript's alignment times, which are stretched)
 *   cleanPoints      the clean cut points each way from an edge (a pause, or a clear dip between
 *                    touching words) out to the first sentence end (MAX_REACH at most), stopping
 *                    where the other speaker talks in the stretch or the neighbouring clip already
 *                    plays; each with the words it adds (extend) or drops (drop), and the
 *                    `--to-word` argument that lands on it
 *
 * Which of them to take is a reading decision (does the composition still make sense, does it
 * sound clean), not this module's.
 */

import type { CompT, RefT } from "./clock-types.js";
import { SAME_EDGE_S } from "./close-seam.js";
import { DIP_DB, QUIET_DB } from "./energy-db.js";
import { formatTimeHundredths, parseTime } from "./utils.js";

/** s — a silence this long between two words is a pause a cut can sit in. */
export const MIN_PAUSE = 0.1;
/** s — how far each way the clean points reach: out to the first sentence end, this at most. */
export const MAX_REACH = 15;
/** A safety cap on the words one point changes. */
export const MAX_WORDS = 60;
/** s — how far `--to-word` looks for its word either side of the edge. */
export const WORD_REACH = 20;
/** A word whose text ends a sentence (or a paragraph). */
export const SENTENCE_END = /[.?!]["'”’)\]]*\s*$/;

/** One tile of a track's labelling, in sequence time (what `/labels?track=k` serves). */
export interface Lbl {
  kind: string;
  w?: string;
  start: number;
  end: number;
}
/** A track's level: rms amplitude per bin, `hz` bins a second, the first bin at `t0` (sequence time). */
export interface Level {
  rms: number[];
  hz: number;
  t0: number;
  /** dB: at or under this the track is quiet (energy-db.ts `quietDb`), measured on the whole of it */
  quiet?: number;
}
export type Edge = "start" | "end";

export const plain = (w: string): string => w.toLowerCase().replace(/[^a-z0-9']+/g, "").replace(/^'+|'+$/g, "");
const db = (v: number): number => (v > 0 ? 20 * Math.log10(v) : -120);

/** `--to`: an absolute sequence time, or `+0.3` / `-0.3` seconds from where the edge is now. */
export function parseTo(s: string, now: number): number {
  const m = /^([+-])(\d+(\.\d+)?)$/.exec(s.trim());
  if (m) return now + (m[1] === "+" ? 1 : -1) * parseFloat(m[2]);
  return parseTime(s);
}

/** The shape of a composition clip this module needs (loadCompSegments' audio pieces). */
export interface ClipLike {
  tauId: string;
  sourceId: string;
  sourceStart: RefT;
  sourceEnd: RefT;
  outStart: CompT;
  outEnd: CompT;
  text: string;
}

/** s — an edge this close to `--at` (composition time) is the edge asked for. */
export const AT_TOL = 0.25;

/** The clip edge at composition time `at`: the clip starting or ending there. Where two clips meet
 *  (one ends, the next starts) `edge` picks one; without it that is refused, naming both. */
export function findEdge<C extends ClipLike>(clips: readonly C[], at: number, edge?: Edge): { clip: C; i: number; edge: Edge } {
  const hits: { clip: C; i: number; edge: Edge; d: number }[] = [];
  clips.forEach((c, i) => {
    if (edge !== "end" && Math.abs(c.outStart - at) <= AT_TOL) hits.push({ clip: c, i, edge: "start", d: Math.abs(c.outStart - at) });
    if (edge !== "start" && Math.abs(c.outEnd - at) <= AT_TOL) hits.push({ clip: c, i, edge: "end", d: Math.abs(c.outEnd - at) });
  });
  if (!hits.length) throw new Error(`no clip ${edge ?? "edge"} within ${AT_TOL} s of composition time ${at.toFixed(2)}`);
  const nearest = Math.min(...hits.map((h) => h.d));
  const best = hits.filter((h) => h.d - nearest < 0.02);
  if (best.length > 1) throw new Error(`two edges meet there: give --edge end (the clip ending, “…${tail(best.find((h) => h.edge === "end")?.clip.text ?? "", -1)}”) or --edge start (the clip starting, “${tail(best.find((h) => h.edge === "start")?.clip.text ?? "", 1)}…”)`);
  const { clip, i, edge: e } = best[0];
  return { clip, i, edge: e };
}
const tail = (t: string, dir: 1 | -1): string => {
  const w = t.split(/\s+/).filter(Boolean);
  return (dir > 0 ? w.slice(0, 5) : w.slice(-5)).join(" ");
};

/** The track whose words fill the clip near this edge (the most word time within 5 s inside it). */
export function clipSpeaker(clip: Pick<ClipLike, "sourceStart" | "sourceEnd">, edge: Edge, tracks: { name: string; labels: Lbl[] }[]): string | undefined {
  const a = edge === "start" ? clip.sourceStart : Math.max(clip.sourceStart, clip.sourceEnd - 5);
  const b = edge === "start" ? Math.min(clip.sourceEnd, clip.sourceStart + 5) : clip.sourceEnd;
  let best: string | undefined, most = 0;
  for (const t of tracks) {
    const s = t.labels.filter((l) => l.kind === "word").reduce((x, l) => x + Math.max(0, Math.min(b, l.end) - Math.max(a, l.start)), 0);
    if (s > most) [best, most] = [t.name, s];
  }
  return best;
}

/** s — how far either side of a word boundary the quietest point is looked for (the labels'
 *  wide-dip seam refinement, `startR`/`endR` in docs/labels-format.md: ±120 ms, bounded by the
 *  neighbouring words' tiles). */
export const REFINE_S = 0.12;

/** The quietest point near the boundary between two words a (earlier) and b: within REFINE_S of
 *  it, never more than a third into either word's tile. `clean` when it is quiet or DIP_DB
 *  under the quieter word's peak (the cut-sound rule's trough test). */
export function troughBetween(L: Level, a: Lbl, b: Lbl): { t: number; under: number; db: number; clean: boolean } | undefined {
  const at = (t: number) => Math.round((t - L.t0) * L.hz);
  const mid = (a.end + b.start) / 2;
  // never more than a third into either word: past that the cut takes the word's body, not its decay
  const i0 = Math.max(0, at(Math.max(mid - REFINE_S, a.end - (a.end - a.start) / 3)));
  const i1 = Math.min(L.rms.length - 1, at(Math.min(mid + REFINE_S, b.start + (b.end - b.start) / 3)));
  if (i1 < i0) return undefined;
  // the quietest bin; among equals, the one nearest the boundary
  let m = i0;
  for (let i = i0; i <= i1; i++) if (L.rms[i] < L.rms[m] || (L.rms[i] === L.rms[m] && Math.abs(i - at(mid)) < Math.abs(m - at(mid)))) m = i;
  const peak = (l: Lbl) => {
    let p = 0;
    for (let i = Math.max(0, at(l.start)); i <= Math.min(L.rms.length - 1, at(l.end)); i++) p = Math.max(p, L.rms[i]);
    return db(p);
  };
  const lv = db(L.rms[m]), body = Math.min(peak(a), peak(b));
  return { t: L.t0 + (m + 0.5) / L.hz, under: body - lv, db: lv, clean: lv <= (L.quiet ?? QUIET_DB) || lv <= body - DIP_DB };
}

/** Where an edge lands at the boundary between words a (earlier) and b (later) of one track (the
 *  tiler's tiles, never Descript's alignment times): an end just after a, a start just before b,
 *  inside the pause between them if there is one (a silence ≥ MIN_PAUSE); else at the quietest
 *  point within REFINE_S of the boundary: a `dip` when that is clean, else `boundary` (the words
 *  touch with no dip: listen). */
export interface Landing {
  to: number;
  at: "pause" | "dip" | "boundary";
  pause: number;
  /** how far under the quieter word the level is there, dB */
  dipDb?: number;
  /** the level there, dBFS */
  levelDb?: number;
}
export function landBetween(labels: readonly Lbl[], a: Lbl | undefined, b: Lbl | undefined, edge: Edge, level?: Level): Landing {
  const lo = a?.end ?? (b ? b.start - 1 : 0), hi = b?.start ?? (a ? a.end + 1 : 0);
  const sil = labels.filter((l) => l.kind === "silence" && l.end - l.start >= MIN_PAUSE && l.start >= lo - 0.03 && l.end <= hi + 0.03);
  if (sil.length) {
    const s = edge === "end" ? sil[0] : sil[sil.length - 1];
    const pad = Math.min(0.15, (s.end - s.start) / 2);
    return { to: edge === "end" ? s.start + pad : s.end - pad, at: "pause", pause: s.end - s.start };
  }
  if (!a || !b) return { to: edge === "end" ? lo + 0.15 : hi - 0.15, at: "pause", pause: 0 }; // past the last word in view
  const d = level ? troughBetween(level, a, b) : undefined;
  if (d) return { to: d.t, at: d.clean ? "dip" : "boundary", pause: 0, dipDb: d.under, levelDb: d.db };
  return { to: edge === "end" ? a.end : b.start, at: "boundary", pause: 0 };
}

type WordLbl = Lbl & { w: string };
/** The words of a track's labels that have their text, in time order. */
export const wordsOf = (labels: readonly Lbl[]): WordLbl[] => labels.filter((l): l is WordLbl => l.kind === "word" && !!l.w).sort((x, y) => x.start - y.start);

/** s — a time typed back as it was printed (hundredths) is this close to the word it was printed for. */
const PRINTED_S = 0.02;

/** `--to-word "<words>" [--before|--after]`: the occurrence of these words (consecutive, on this
 *  track) within WORD_REACH of the edge at x, and where the edge then lands. Several are refused,
 *  each listed with its time and the words around it; `wordAt` (`--word-at`) is the one meant. `after`
 *  (default for an end) keeps through the last word; `before` (default for a start) begins at, or
 *  ends just before, the first. */
export function wordTarget(labels: readonly Lbl[], x: number, edge: Edge, phrase: string, side?: "before" | "after", level?: Level, wordAt?: number): Landing & { from: number; until: number } {
  const want = phrase.split(/\s+/).map(plain).filter(Boolean);
  if (!want.length) throw new Error("--to-word needs a word");
  const W = wordsOf(labels);
  const s = side ?? (edge === "end" ? "after" : "before");
  const hits: number[] = [];
  for (let j = 0; j + want.length <= W.length; j++) {
    if (!want.every((w, k) => plain(W[j + k].w) === w)) continue;
    const t = s === "after" ? W[j + want.length - 1].end : W[j].start;
    if (Math.abs(t - x) <= WORD_REACH) hits.push(j);
  }
  if (!hits.length) throw new Error(`no “${phrase}” on this track within ${WORD_REACH} s of the edge`);
  const list = () => hits.map((h) => `\n  --word-at ${formatTimeHundredths(W[h].start)}   ${[...W.slice(Math.max(0, h - 4), h).map((w) => w.w), `[${W.slice(h, h + want.length).map((w) => w.w).join(" ")}]`, ...W.slice(h + want.length, h + want.length + 4).map((w) => w.w)].join(" ")}`).join("");
  const meant = wordAt === undefined ? hits : hits.filter((h) => Math.abs(W[h].start - wordAt) <= PRINTED_S);
  if (!meant.length) throw new Error(`no “${phrase}” starts at ${formatTimeHundredths(wordAt ?? 0)}. It is at:${list()}`);
  if (meant.length > 1) throw new Error(`“${phrase}” is said ${hits.length} times within ${WORD_REACH} s of the edge. Say which, or give more of the words:${list()}`);
  const j = meant[0], k = j + want.length - 1;
  const land = s === "after" ? landBetween(labels, W[k], W[k + 1], edge, level) : landBetween(labels, W[j - 1], W[j], edge, level);
  return { ...land, from: W[j].start, until: W[k].end };
}

/** One clean cut point near an edge. */
export interface CleanPoint {
  /** extend: the clip plays more (the words are added); drop: it plays less (they go) */
  kind: "extend" | "drop";
  words: string[];
  at: Landing["at"];
  pause: number;
  dipDb?: number;
  levelDb?: number;
  to: number;
  /** the `--to-word` that lands here (`--before`/`--after` included), or undefined when no short
   *  phrase picks this boundary out: then `--to <to>` */
  toWord?: string;
}

export interface CleanPointsInput {
  /** the clip's speaker's labels (sequence time) around the edge */
  own: readonly Lbl[];
  /** every other track's labels over the same stretch */
  others: readonly (readonly Lbl[])[];
  edge: Edge;
  /** the edge now, sequence time */
  x: number;
  /** the clip's other end: a drop stops short of it */
  clipFar: number;
  /** where the neighbouring clip (the same sequence, forward) begins playing on this side: an
   *  extend stops before it (it would play that stretch twice) */
  nbEdge?: number | null;
  level?: Level;
  /** does this word end a sentence (or a paragraph)? */
  sentenceEnd?: (w: Lbl) => boolean;
  /** how many points each way (nearest first) */
  perSide?: number;
}

/** The clean cut points each way from an edge: every word boundary with a pause or a clear dip,
 *  nearest first, out to the first sentence end or MAX_REACH. Stops where the other speaker
 *  talks in the stretch; skips a point where they are mid-word. */
export function cleanPoints(inp: CleanPointsInput): CleanPoint[] {
  const { own, others, edge, x, clipFar, nbEdge, level, sentenceEnd, perSide = 3 } = inp;
  const W = wordsOf(own);
  const otherWord = (a: number, b: number) => others.some((T) => T.some((l) => l.kind === "word" && l.end > Math.min(a, b) + 0.02 && l.start < Math.max(a, b) - 0.02));
  const otherMid = (t: number) => others.some((T) => T.some((l) => l.kind === "word" && l.start < t && t < l.end));
  const out: CleanPoint[] = [];
  for (const kind of ["extend", "drop"] as const) {
    const dir = (kind === "extend") === (edge === "end") ? 1 : -1; // +1 later
    // the boundaries (between W[i] and W[i+1]) on this side of the edge, nearest first
    const bounds: number[] = [];
    for (let i = 0; i + 1 < W.length; i++) {
      const p = (W[i].end + W[i + 1].start) / 2;
      if (dir > 0 ? p > x + 0.02 : p < x - 0.02) bounds.push(i);
    }
    if (dir < 0) bounds.reverse();
    let n = 0;
    for (const i of bounds) {
      const a = W[i], b = W[i + 1];
      const land = landBetween(own, a, b, edge, level);
      const to = land.to;
      if (Math.abs(to - x) > MAX_REACH) break;
      if (kind === "extend" && nbEdge != null && (dir > 0 ? to > nbEdge + SAME_EDGE_S : to < nbEdge - SAME_EDGE_S)) break;
      if (kind === "drop" && (dir > 0 ? to >= clipFar - 0.2 : to <= clipFar + 0.2)) break;
      if (otherWord(x, to)) break;
      const words = W.filter((w) => {
        const m = (w.start + w.end) / 2;
        return m > Math.min(x, to) && m < Math.max(x, to);
      }).map((w) => w.w);
      if (words.length > MAX_WORDS) break;
      if (land.at !== "boundary" && !otherMid(to) && words.length > 0 && !out.some((o) => Math.abs(o.to - to) < 0.02)) {
        out.push({ kind, words, ...land, toWord: phraseFor(own, W, i, edge, x, to, level) });
        if (++n >= perSide) break;
      }
      // the sentence ends at this boundary: the walk goes no further
      if (sentenceEnd?.(a)) break;
    }
  }
  return out;
}

/** The shortest `--to-word` phrase (up to six words) that `wordTarget` maps back to this boundary. */
function phraseFor(own: readonly Lbl[], W: WordLbl[], i: number, edge: Edge, x: number, to: number, level?: Level): string | undefined {
  const side = edge === "end" ? "after" : "before";
  for (let n = 1; n <= 6; n++) {
    const ws = side === "after" ? W.slice(Math.max(0, i - n + 1), i + 1) : W.slice(i + 1, i + 1 + n);
    if (ws.length < n) break;
    const phrase = ws.map((w) => w.w.replace(/"/g, "")).join(" ");
    try {
      if (Math.abs(wordTarget(own, x, edge, phrase, side, level).to - to) < 0.005) return `--to-word "${phrase}" --${side}`;
    } catch {
      /* said more than once: try a longer one */
    }
  }
  return undefined;
}
