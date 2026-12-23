/**
 * alignment-source.ts — a sequence's `alignmentSource`: which clip of which track each stretch of
 * its time comes from.
 *
 *   in      the tracks' clips and words, the sequence's words before and after, the stored entries
 *   out     the entries to store: `{offset, duration, sceneId, tauId}`, in order, no gap between
 *   owns    who owns a word, where one owner's stretch ends and the next begins
 *   not     the document; compositions, transcripts or any text; when a rebuild is due
 *
 * The app reads the entries raw: one with an unknown or an empty id crashes the editor.
 */
import { asSeq, between, earlier, later, plus, type SeqT } from "../clock-types.js";
import { AT_EDGE, outEnd, trackSlots } from "../coordinate-clock.js";
import { remapToSequenceTime } from "../resolve-formatted-words.js";
import { TimeIndex } from "../time-index.js";
import { plainOf } from "../plain.js";
import type { AlignmentWord } from "../types.js";
import type { TrackReads } from "./track-reads.js";

export interface AlignmentSourceEntry {
  offset: SeqT;      // combined-media seconds, contiguous partition from 0
  duration: number;
  sceneId: string;   // owning SequenceScene id
  tauId: string;     // owning audio tau id within that scene
}

/** Past the end of any sequence. */
const END = asSeq(Infinity);

/** The entries for `words`: the stored ones, rebuilt only around the words that changed. */
export function alignmentSourceFor(
  tracks: readonly TrackReads[],
  stored: { entries: unknown[] | undefined; words: readonly AlignmentWord<SeqT>[] },
  words: readonly AlignmentWord<SeqT>[],
  mediaDuration: number = words.length ? words[words.length - 1].endTime : 0,
): AlignmentSourceEntry[] {
  // read plain: the stored entries are searched once per word, and through a draft every step of a
  // search is a proxy trap
  return spliceEntries(tracks, plainOf(stored.entries), stored.words, words, buildEntries(tracks, words, plus(asSeq(0), mediaDuration)));
}

/** The span of a run of alignmentSource entries. */
export const entriesSpan = (es: readonly AlignmentSourceEntry[]): [SeqT, SeqT] => [es[0].offset, plus(es[es.length - 1].offset, es[es.length - 1].duration)];

/** `now` with the stretch `recorded` covers given back to the entries recorded there. */
export function putBackEntries(now: readonly AlignmentSourceEntry[], recorded: readonly AlignmentSourceEntry[]): AlignmentSourceEntry[] {
  const [r0, r1] = entriesSpan(recorded);
  const out: AlignmentSourceEntry[] = [];
  for (const e of now) {
    const e1 = e.offset + e.duration;
    if (e1 <= r0 || e.offset >= r1) { out.push(e); continue; }
    if (e.offset < r0) out.push({ ...e, duration: r0 - e.offset });
    if (e1 > r1) out.push({ ...e, offset: r1, duration: e1 - r1 });
  }
  out.push(...recorded.map((e) => ({ ...e })));
  return out.sort((a, b) => a.offset - b.offset);
}

/**
 * The alignmentSource to write: the stored entries, with only the runs around changed words
 * taken from `fresh` (our builder over the new words). A word changed when it is new, gone, or
 * now owned by another clip (a silence splits its clip, and the clip's later words move to the
 * new piece). Each changed word's region runs from the start of the stored entry holding its
 * start to the end of the one holding its end, so stored entries are kept or replaced whole and
 * the partition stays contiguous. `fresh` is returned whole when the stored entries are not a
 * valid partition naming this sequence's clips (the schema lint's case, or none stored).
 */
function spliceEntries(
  tracks: readonly TrackReads[],
  prev: unknown[] | undefined,
  prevWords: readonly AlignmentWord<SeqT>[],
  nextWords: readonly AlignmentWord<SeqT>[],
  fresh: AlignmentSourceEntry[],
): AlignmentSourceEntry[] {
  if (!prev?.length || fresh.length === 0) return fresh;
  // where each clip of the sequence plays now, in sequence time
  const spans = new Map<string, [SeqT, SeqT]>();
  for (const { sceneId, taus } of tracks) {
    for (const slot of trackSlots(taus)) {
      if (slot.kind === "audio") spans.set(`${sceneId}|${slot.tau.id}`, [slot.seg.outStart, outEnd(slot.seg)]);
    }
  }
  const old = prev as AlignmentSourceEntry[];
  let at = 0;
  for (const e of old) {
    if (typeof e?.offset !== "number" || typeof e.duration !== "number" || !e.sceneId || !e.tauId || Math.abs(e.offset - at) > 1e-6) return fresh;
    at = e.offset + e.duration;
  }
  const entryAt = (t: SeqT): number => {
    let lo = 0, hi = old.length - 1;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (old[m].offset <= t) lo = m; else hi = m - 1;
    }
    return lo;
  };
  const wk = (w: AlignmentWord<SeqT>) => `${w.word}|${w.startTime}|${w.endTime}|${w.speaker?.speakerId ?? ""}`;
  // A word object in both lists neither came nor went: writeSequenceAlignment keeps the stored
  // objects away from a change. Only the rest are compared by key, against the words that start
  // when one of them does (the key holds the start).
  const [was, is] = [new Set(prevWords), new Set(nextWords)];
  const came = nextWords.filter((w) => !was.has(w));
  const went = prevWords.filter((w) => !is.has(w));
  const starts = new Set([...came, ...went].map((w) => w.startTime));
  const keysOf = (ws: readonly AlignmentWord<SeqT>[]) => new Set(ws.filter((w) => starts.has(w.startTime)).map(wk));
  const prevKeys = keysOf(prevWords);
  const nextKeys = keysOf(nextWords);
  const replace = new Array<boolean>(old.length).fill(false);
  const touch = (a: SeqT, b: SeqT) => { for (let i = entryAt(a); i <= entryAt(b); i++) replace[i] = true; };
  // a word that came or went
  for (const w of came) if (!prevKeys.has(wk(w))) touch(w.startTime, w.endTime);
  for (const w of went) if (!nextKeys.has(wk(w))) touch(w.startTime, w.endTime);
  // a word whose stored entry names a clip that no longer plays it (the silence split it off)
  for (const w of nextWords) {
    const m = between(w.startTime, w.endTime);
    const e = old[entryAt(m)];
    const sp = spans.get(`${e.sceneId}|${e.tauId}`);
    if (!sp || m < sp[0] - 1e-6 || m > sp[1] + 1e-6) touch(w.startTime, w.endTime);
  }
  // an entry, with a word or without, naming a clip that is gone or that plays elsewhere now: left, the write
  // that takes that clip would change it, far from its own place
  old.forEach((e, i) => {
    const sp = spans.get(`${e.sceneId}|${e.tauId}`);
    if (!sp || e.offset >= sp[1] || plus(e.offset, e.duration) <= sp[0]) replace[i] = true;
  });
  if (!replace.some(Boolean)) return old;
  const out: AlignmentSourceEntry[] = [];
  for (let i = 0; i < old.length; ) {
    if (!replace[i]) { out.push(old[i]); i++; continue; }
    let j = i;
    while (j + 1 < old.length && replace[j + 1]) j++;
    // the last entry's region runs on to the end of the fresh partition
    const lo = old[i].offset, hi = j === old.length - 1 ? END : plus(old[j].offset, old[j].duration);
    for (const e of fresh) {
      const a = later(lo, e.offset), b = earlier(hi, plus(e.offset, e.duration));
      if (b > a) out.push({ ...e, offset: a, duration: b - a });
    }
    i = j + 1;
  }
  return out;
}

/**
 * Build Descript-schema alignmentSource intervals from the persisted combined
 * alignment words + per-track data. Mirrors Descript's own builder semantics
 * (chunk 854634): group consecutive words into runs by owning (sceneId, tauId),
 * place run boundaries at the midpoint between adjacent runs' words, first
 * entry starts at 0 and the last extends to the media duration. Every emitted
 * entry has defined ids — a word whose owner can't be resolved inherits the
 * previous run (never emit empty sceneId/tauId; that is the crash shape).
 */
function buildEntries(
  tracks: readonly TrackReads[],
  words: readonly AlignmentWord<SeqT>[],
  mediaDuration: SeqT,
): AlignmentSourceEntry[] {
  // Per-track word lookup: when its track plays it, and the word → track. A word
  // it does not find goes by its speaker, below.
  const wordOwner = new TimeIndex<number>(AT_EDGE);
  const trackBySpeaker = new Map<string, number>();
  tracks.forEach(({ alignment, taus }, ti) => {
    for (const w of remapToSequenceTime(alignment, taus)) wordOwner.add(w.word, w.startTime, ti);
    for (const w of alignment) {
      const sp = w.speaker?.speakerId;
      if (sp && !trackBySpeaker.has(sp)) trackBySpeaker.set(sp, ti);
    }
  });

  // Per-scene audio-tau tiling in combined time: [start, end, tauId].
  // trackSlots owns the cumulative math (spacers advance time, speed divides,
  // blocked/script taus are gaps).
  const sceneTilings = tracks.map(({ taus }) =>
    trackSlots(taus)
      .flatMap((s) => (s.kind === "audio" ? [{ start: s.seg.outStart, end: outEnd(s.seg), tauId: s.tau.id }] : [])),
  );
  const tauAt = (ti: number, time: SeqT): string | undefined => {
    const spans = sceneTilings[ti];
    let best: { d: number; tauId: string } | undefined;
    for (const s of spans) {
      if (s.start <= time && time < s.end) return s.tauId;
      const d = time < s.start ? s.start - time : time - s.end;
      if (!best || d < best.d) best = { d, tauId: s.tauId };
    }
    return best?.tauId; // nearest audio tau as fallback
  };

  // Runs of consecutive words with the same owner (sceneId, tauId).
  interface Run { sceneId: string; tauId: string; firstStart: SeqT; lastEnd: SeqT }
  const runs: Run[] = [];
  for (const w of words) {
    const ti =
      wordOwner.near(w.word, w.startTime).at(-1) ??
      (w.speaker?.speakerId ? trackBySpeaker.get(w.speaker.speakerId) : undefined);
    let sceneId: string | undefined;
    let tauId: string | undefined;
    if (ti !== undefined) {
      sceneId = tracks[ti].sceneId;
      tauId = tauAt(ti, between(w.startTime, w.endTime));
    }
    if (!sceneId || !tauId) {
      // Unresolvable word — inherit the previous run rather than emit empties.
      if (runs.length === 0) continue;
      runs[runs.length - 1].lastEnd = later(runs[runs.length - 1].lastEnd, w.endTime);
      continue;
    }
    const prev = runs[runs.length - 1];
    if (prev && prev.sceneId === sceneId && prev.tauId === tauId) {
      prev.lastEnd = later(prev.lastEnd, w.endTime);
    } else {
      runs.push({ sceneId, tauId, firstStart: w.startTime, lastEnd: w.endTime });
    }
  }
  if (runs.length === 0) return [];

  // Boundaries at midpoints between adjacent runs, clamped monotonic.
  const entries: AlignmentSourceEntry[] = [];
  let boundary = asSeq(0);
  for (let i = 0; i < runs.length; i++) {
    const start = boundary;
    const next = runs[i + 1];
    let end = next ? between(runs[i].lastEnd, next.firstStart) : mediaDuration;
    if (end < start) end = start;
    boundary = end;
    if (end > start) entries.push({ offset: start, duration: end - start, sceneId: runs[i].sceneId, tauId: runs[i].tauId });
  }
  return entries;
}
