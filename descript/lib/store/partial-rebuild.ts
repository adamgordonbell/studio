/**
 * partial-rebuild.ts — a rebuild of a sequence that merges again only where a batch changed track
 * words, and keeps the stored words everywhere else.
 *
 *   in      the sequence's words and its tracks before the batch (`partialRebuildBase`), the
 *           words a whole merge gives now, the tracks' words now
 *   out     the sequence's words: stored outside the changed spans, merged inside
 *   owns    how far a change reaches, and the separators where the two kinds of word meet
 *   not     the document: nothing here is written; how the merge picks (lib/text/app-rollup.ts)
 *
 * Stored text need not be what a full merge writes (the app's rule, an older rule of ours), and a
 * local edit must not pick words again where it changes nothing: so an edit and its undo change
 * only the words around the ones they touch, and those our own merge now picks otherwise.
 *
 * The laws (docs/text-and-rollup-laws.md, test/rollup-laws.test.ts): a stored text that is our
 * merge is our merge again after any edit; any other stored text changes only in the spans.
 */
import type { SeqT } from "../clock-types.js";
import { formattedWordsForTrack, ourSeparator, remapToSequenceTime, rollUpTracks } from "../resolve-formatted-words.js";
import type { SeqWord, TrackWord } from "../text-layer.js";
import type { FormattedWord, ResolvedSequence, TrackTau } from "../types.js";
import { trackReads, type TrackReads } from "./track-reads.js";
import type { StoredTrailing } from "./types.js";

/** The state a partial rebuild diffs against: snapshotted before the batch runs. */
export interface PartialRebuildBase {
  /** The stored combined words (sequence time). */
  stored: SeqWord[];
  /** Each track's active words, remapped to sequence time. */
  tracks: TrackWord<SeqT>[][];
  /** What our merge made of the tracks as they were. A whole merge: asked for only when the stored
   *  words differ from the fresh ones away from the edit. */
  rollUp: () => SeqWord[];
}

/** Padding around a changed word before re-merging (seconds). Not the merge's reach, which has no
 *  bound (`changedPicks`): it is what of another rule's text around an edit becomes ours. */
const SPLICE_PAD = 0.5;

/** Each track's active words in sequence time — what the merge consumes. */
export function trackWordsInSeqTime(tracks: readonly TrackReads[]): TrackWord<SeqT>[][] {
  return tracks.map(({ taus, alignment }) => remapToSequenceTime(formattedWordsForTrack(taus, alignment), taus));
}

/** The same words for a sequence no edit is changing, taken from its tracks' words as resolved
 *  instead of being paired again. */
export function playedWordsInSeqTime(seq: ResolvedSequence): TrackWord<SeqT>[][] {
  return seq.tracks.map((t) => remapToSequenceTime(t.formattedWords, t.scene.timeline.superTau.taus));
}

/** Taken before the batch changes anything. */
export function partialRebuildBase(seq: ResolvedSequence): PartialRebuildBase | undefined {
  if (!seq.formattedWords?.length) return undefined;
  const reads = trackReads(seq);
  // the batch may change the clips in place; a recording's word list it only ever replaces
  const before = reads.map((t) => ({ ...t, taus: structuredClone(t.taus) }));
  return { stored: seq.formattedWords.map((w) => ({ ...w })), tracks: trackWordsInSeqTime(reads), rollUp: () => rollUpTracks(before) };
}

/** A word's name in a StoredTrailing: `bare|start|end`, sequence seconds to the millisecond. */
export const storedWordKey = (w: { bare: string; startTime: number; endTime: number }) => `${w.bare}|${w.startTime.toFixed(3)}|${w.endTime.toFixed(3)}`;

/**
 * What the stored combined text has after the words a track silence is about to remove, and
 * after the stored word just before each run of them: enough to put that text back exactly
 * when the silence is undone. `removed` are the track's words in the silenced bands, on the
 * recording's clock; `taus` the track's clips (to place them in sequence time). A removed word
 * the stored text does not hold (the merge left it out) records nothing.
 */
export function storedTrailingFor(seq: ResolvedSequence, taus: TrackTau[], removed: TrackWord[]): StoredTrailing[] {
  const stored = seq.formattedWords ?? [];
  if (stored.length === 0 || removed.length === 0) return [];
  const gone = new Set(remapToSequenceTime(removed, taus).map(storedWordKey));
  const keep = new Set<number>();
  stored.forEach((w, i) => {
    if (!gone.has(storedWordKey(w))) return;
    keep.add(i);
    if (i > 0) keep.add(i - 1);
  });
  return [...keep].sort((a, b) => a - b).map((i) => ({
    at: storedWordKey(stored[i]),
    ...(stored[i + 1] ? { next: storedWordKey(stored[i + 1]) } : {}),
    trailing: stored[i].trailing,
  }));
}

/** Sort and merge spans that overlap or touch (in place on fresh pairs). */
function mergeSpans(spans: [number, number][]): [number, number][] {
  spans.sort((x, y) => x[0] - y[0]);
  const merged: [number, number][] = [];
  for (const sp of spans) {
    const last = merged[merged.length - 1];
    if (last && sp[0] <= last[1]) last[1] = Math.max(last[1], sp[1]);
    else merged.push([sp[0], sp[1]]);
  }
  return merged;
}

/** The splice spans, merged and grown until no word straddles an edge (starts before it and
 *  ends after it): the least such superset of the spans, so how it is reached does not change
 *  it. Returned sorted and disjoint. This is the plain form — every span edge against every
 *  word, per pass — kept for lists with a non-finite time and as the test oracle. */
export function growSplicedSpansScan(spans: [number, number][], all: readonly { startTime: number; endTime: number }[]): [number, number][] {
  for (let changed = true; changed; ) {
    changed = false;
    const merged = mergeSpans(spans);
    for (const sp of merged) {
      for (const w of all) {
        if (w.startTime < sp[0] && w.endTime > sp[0]) { sp[0] = w.startTime; changed = true; }
        if (w.startTime < sp[1] && w.endTime > sp[1]) { sp[1] = w.endTime; changed = true; }
      }
    }
    spans = merged;
  }
  return spans;
}

/** `growSplicedSpansScan` by index (a batch silence's few hundred spans × ~110k words was the
 *  bulk of a partial rebuild). Words sorted by start with a running max of their ends: of the
 *  words starting before an edge x, one straddles x iff that running max exceeds x; the first
 *  index where it does is the straddler with the smallest start (the left edge's next stop),
 *  and the max itself is the straddler with the largest end (the right edge's). Each step adds
 *  exactly a straddling word's extent, as the scan does, so both reach the same least span set. */
export function growSplicedSpans(spans: [number, number][], all: readonly { startTime: number; endTime: number }[]): [number, number][] {
  const finite = (x: number) => Number.isFinite(x);
  if (!spans.every(([a, b]) => finite(a) && finite(b)) || !all.every((w) => finite(w.startTime) && finite(w.endTime))) {
    return growSplicedSpansScan(spans, all);
  }
  const order = all.map((w) => w).sort((x, y) => x.startTime - y.startTime);
  const n = order.length;
  const starts = new Float64Array(n);
  const maxEnd = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    starts[i] = order[i].startTime;
    maxEnd[i] = i === 0 ? order[i].endTime : Math.max(maxEnd[i - 1], order[i].endTime);
  }
  /** How many words start before x. */
  const below = (x: number): number => {
    let lo = 0, hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const leftStop = (x: number): number => {
    const k = below(x);
    let lo = 0, hi = k; // first i < k with maxEnd[i] > x
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (maxEnd[mid] > x) hi = mid;
      else lo = mid + 1;
    }
    return lo < k ? starts[lo] : x;
  };
  const rightStop = (x: number): number => {
    const k = below(x);
    return k > 0 && maxEnd[k - 1] > x ? maxEnd[k - 1] : x;
  };
  for (let changed = true; changed; ) {
    changed = false;
    const merged = mergeSpans(spans);
    for (const sp of merged) {
      for (let x = leftStop(sp[0]); x < sp[0]; x = leftStop(sp[0])) { sp[0] = x; changed = true; }
      for (let x = rightStop(sp[1]); x > sp[1]; x = rightStop(sp[1])) { sp[1] = x; changed = true; }
    }
    spans = merged;
  }
  return spans;
}

type Same = (x: FormattedWord, y: FormattedWord) => boolean;
/** The same word at the same place: stored times can differ from a merge's in the last decimals. */
const sameWord: Same = (x, y) => Math.abs(x.startTime - y.startTime) < 1e-3 && Math.abs(x.endTime - y.endTime) < 1e-3 && x.bare === y.bare && x.speaker?.speakerId === y.speaker?.speakerId;
const sameText: Same = (x, y) => x.startTime === y.startTime && x.endTime === y.endTime && x.bare === y.bare && x.formatted === y.formatted && x.trailing === y.trailing;

/** Two lists of words in time order, walked side by side: the words of each that have no equal
 *  beside them in the other. Every word left out has one, so only these need a look at the whole
 *  other list (an edit changes a handful of tens of thousands). */
function unpaired(a: readonly FormattedWord[], b: readonly FormattedWord[], same: Same): { onlyA: FormattedWord[]; onlyB: FormattedWord[] } {
  const onlyA: FormattedWord[] = [], onlyB: FormattedWord[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    const x = a[i], y = b[j];
    if (same(x, y)) { i++; j++; }
    else if (x.startTime < y.startTime) { onlyA.push(x); i++; }
    else if (y.startTime < x.startTime) { onlyB.push(y); j++; }
    else { onlyA.push(x); onlyB.push(y); i++; j++; }
  }
  for (; i < a.length; i++) onlyA.push(a[i]);
  for (; j < b.length; j++) onlyB.push(b[j]);
  return { onlyA, onlyB };
}

/** The last index in `words` of a word with the same `id`, which holds its spelling and its start to
 *  the millisecond: ids are made only for words spelt the same that start there. */
function lastIndexById(words: readonly FormattedWord[], id: (w: FormattedWord) => string): (w: FormattedWord) => number | undefined {
  let spelt: Map<string, number[]> | undefined;
  return (w) => {
    if (!spelt) {
      spelt = new Map();
      for (const [i, x] of words.entries()) {
        const at = spelt.get(x.bare);
        if (at) at.push(i); else spelt.set(x.bare, [i]);
      }
    }
    const want = id(w);
    const at = spelt.get(w.bare) ?? [];
    // the times first: an id is dear to make, and after a spread every word is looked up
    for (let k = at.length - 1; k >= 0; k--) if (!(Math.abs(words[at[k]].startTime - w.startTime) > 0.002) && id(words[at[k]]) === want) return at[k];
    return undefined;
  };
}

/** Is a word's middle in one of the spans? They are sorted and disjoint. */
const within = (spans: readonly [number, number][]) => (w: FormattedWord): boolean => {
  const m = (w.startTime + w.endTime) / 2;
  // only the last one starting at or before m can hold it
  let lo = 0, hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (spans[mid][0] <= m) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 && m <= spans[lo - 1][1];
};

/**
 * Where, outside `spans`, the edit made our merge pick other words. The merge is a walk that
 * remembers who spoke last, so one word gone can hand the floor to the other speaker, whose next
 * word then covers another, and so on through a stretch of crosstalk: up to a couple of seconds
 * before the edit, and any distance after it. No padding holds that; comparing the merge before
 * with the merge now does. A place where the stored words are not our merge's is
 * another rule's choice, and stays.
 */
function changedPicks(base: PartialRebuildBase, fresh: SeqWord[], spans: [number, number][], all: readonly FormattedWord[]): [number, number][] {
  const near = within(spans);
  const apart = (a: readonly FormattedWord[], b: readonly FormattedWord[]) => {
    const { onlyA, onlyB } = unpaired(a, b, sameWord);
    return [...onlyA, ...onlyB].filter((w) => !near(w));
  };
  if (apart(base.stored, fresh).length === 0) return [];
  const ours = base.rollUp();
  const changed = apart(ours, fresh);
  if (changed.length === 0) return [];
  return growSplicedSpans(changed.map((w) => [w.startTime, w.endTime]), [...all, ...ours]).filter((span) => {
    const here = within([span]);
    const stored = base.stored.filter(here), was = ours.filter(here);
    return stored.length === was.length && stored.every((w, i) => sameWord(w, was[i]));
  });
}

/**
 * Stored words outside the spans the batch changed, freshly merged words inside.
 *
 * A separator is a fact about two words side by side, so each pair of the result takes it from the
 * first text that has the same two side by side: what an undone silence recorded (`pins`), the
 * stored text (unless the batch changed the word), the fresh merge; a pair none of them has is
 * separated as a merge separates it. So the stored text's own spacing stays wherever its words do,
 * whether or not a merge would write it.
 */
export function spliceRebuild(base: PartialRebuildBase, fresh: SeqWord[], after: TrackWord<SeqT>[][], seed: [number, number][] = [], pins: StoredTrailing[] = []): SeqWord[] {
  // formatted + trailing too: a punctuation or paragraph-break correction on a track must flow up
  const key = (w: FormattedWord) => `${w.bare}|${w.formatted}|${w.trailing}|${w.startTime.toFixed(3)}|${w.endTime.toFixed(3)}`;
  // `seed`: spans to re-merge though no track word changed there (a repair at known spots).
  let spans: [number, number][] = seed.map(([a, b]) => [a, b]);
  // the track words the batch changed (added, removed, or re-spelt/re-spaced), by position: what
  // follows them may be new
  const touched = new Set<string>();
  const n = Math.max(base.tracks.length, after.length);
  for (let i = 0; i < n; i++) {
    const b = base.tracks[i] ?? [], a = after[i] ?? [];
    const { onlyA, onlyB } = unpaired(a, b, sameText);
    if (onlyA.length === 0 && onlyB.length === 0) continue;
    // a word with no twin beside it can still have one further off: only words of its spelling can be it
    const bares = new Set([...onlyA, ...onlyB].map((w) => w.bare));
    const keysOf = (ws: readonly FormattedWord[]) => new Set(ws.filter((w) => bares.has(w.bare)).map(key));
    const kb = keysOf(b), ka = keysOf(a);
    // a track's last word has no spacing of its own (it is ""), so becoming the last, or no longer
    // being it, does not space a word anew
    const lasts = [a, b].flatMap((ws) => ws.slice(-1));
    for (const w of [...onlyA.filter((x) => !kb.has(key(x))), ...onlyB.filter((x) => !ka.has(key(x)))]) {
      spans.push([w.startTime - SPLICE_PAD, w.endTime + SPLICE_PAD]);
      if (!lasts.some((l) => sameWord(l, w))) touched.add(storedWordKey(w));
    }
  }
  // No word changed is not nothing changed: a silence over a noise, or a gain, moves the energy the
  // merge picks by.
  //
  // Grow each span until no word (stored, fresh, or on any track) straddles its edge, so an
  // overlap cluster is decided as a whole, by one rule.
  const all = [...base.stored, ...fresh, ...after.flat(), ...base.tracks.flat()];
  spans = growSplicedSpans(spans, all);
  spans = growSplicedSpans([...spans, ...changedPicks(base, fresh, spans, all)], all);
  const inSpan = within(spans);
  const picked = [...base.stored.filter((w) => !inSpan(w)), ...fresh.filter(inSpan)].sort((x, y) => x.startTime - y.startTime);

  const storedNext = new Map<FormattedWord, FormattedWord | undefined>(base.stored.map((w, i) => [w, base.stored[i + 1]]));
  const wordId = (w: FormattedWord) => `${w.speaker?.speakerId ?? ""}|${storedWordKey(w)}`;
  const freshAt = lastIndexById(fresh, wordId);
  const storedAt = lastIndexById(base.stored, wordId);
  const pinAt = new Map(pins.map((p) => [p.at, p]));
  /** The separator `text` has between the two words, if it has them side by side. */
  const between = (text: readonly FormattedWord[], i: number | undefined, next: FormattedWord): string | undefined =>
    i !== undefined && i + 1 < text.length && wordId(text[i + 1]) === wordId(next) ? text[i].trailing : undefined;
  const ownSpacing = (w: FormattedWord): string =>
    after.flatMap((t) => t.filter((x) => sameWord(x, w))).at(0)?.trailing ?? " ";
  const separator = (w: FormattedWord, next: FormattedWord | undefined): string => {
    if (!next) return "";
    const pin = pins.length > 0 ? pinAt.get(storedWordKey(w)) : undefined;
    if (pin && pin.next === storedWordKey(next)) return pin.trailing;
    if (storedNext.get(w) === next) return w.trailing; // most words: no id is made for them
    return (touched.has(storedWordKey(w)) ? undefined : between(base.stored, storedAt(w), next))
      ?? between(fresh, freshAt(w), next)
      ?? ourSeparator({ ...w, trailing: ownSpacing(w) }, next);
  };
  return picked.map((w, i) => ({ ...w, trailing: separator(w, picked[i + 1]) }));
}
