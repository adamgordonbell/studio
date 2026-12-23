/**
 * partial-rebuild.ts — a rebuild of a sequence that merges again only where a batch changed track
 * words, and keeps the stored words everywhere else.
 *
 *   in      the sequence's words and its tracks' before the batch (`partialRebuildBase`), the
 *           words a whole merge gives now, the tracks' words now
 *   out     the sequence's words: stored outside the changed spans, merged inside
 *   owns    how far a change reaches, and the spacing where the two kinds of word meet
 *   not     the document: nothing here is written; how the merge picks (lib/text/app-rollup.ts)
 *
 * Stored text need not be what a full merge writes (the app's rule, an older rule of ours), and a
 * local edit must not pick words again far from itself: so an edit and its undo change only the
 * spans around the words they touch.
 */
import type { SeqT } from "../clock-types.js";
import { formattedWordsForTrack, remapToSequenceTime } from "../resolve-formatted-words.js";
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
}

/** Padding around a changed word before re-merging (seconds). */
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
  return { stored: seq.formattedWords.map((w) => ({ ...w })), tracks: trackWordsInSeqTime(trackReads(seq)) };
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

/** Two lists of words in time order, walked side by side: the words of each that have no equal
 *  beside them in the other. Every word left out has one, so only these need a look at the whole
 *  other list (an edit changes a handful of tens of thousands). */
function unpaired(a: readonly FormattedWord[], b: readonly FormattedWord[]): { onlyA: FormattedWord[]; onlyB: FormattedWord[] } {
  const onlyA: FormattedWord[] = [], onlyB: FormattedWord[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    const x = a[i], y = b[j];
    if (x.startTime === y.startTime && x.endTime === y.endTime && x.bare === y.bare && x.formatted === y.formatted && x.trailing === y.trailing) { i++; j++; }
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

/** Stored words outside the spans where track words changed, freshly merged words inside.
 *  `pins` (an undo of a track silence): the stored trailing recorded for words the silence
 *  removed and the word before them. Those words come back "touched" and would take the fresh
 *  merge's trailing (the track's); each one beside its recorded next word takes the record's. */
export function spliceRebuild(base: PartialRebuildBase, fresh: SeqWord[], after: TrackWord<SeqT>[][], seed: [number, number][] = [], pins: StoredTrailing[] = []): SeqWord[] {
  // formatted + trailing too: a punctuation or paragraph-break correction on a track must flow up
  const key = (w: FormattedWord) => `${w.bare}|${w.formatted}|${w.trailing}|${w.startTime.toFixed(3)}|${w.endTime.toFixed(3)}`;
  // `seed`: spans to re-merge though no track word changed there (a repair at known spots).
  let spans: [number, number][] = seed.map(([a, b]) => [a, b]);
  // the track words the batch changed (added, removed, or re-spelt/re-spaced), by position
  const at = (w: FormattedWord) => `${w.bare}|${w.startTime.toFixed(3)}|${w.endTime.toFixed(3)}`;
  const touched = new Set<string>();
  const n = Math.max(base.tracks.length, after.length);
  for (let i = 0; i < n; i++) {
    const b = base.tracks[i] ?? [], a = after[i] ?? [];
    const { onlyA, onlyB } = unpaired(a, b);
    if (onlyA.length === 0 && onlyB.length === 0) continue;
    // a word with no twin beside it can still have one further off: only words of its spelling can be it
    const bares = new Set([...onlyA, ...onlyB].map((w) => w.bare));
    const keysOf = (ws: readonly FormattedWord[]) => new Set(ws.filter((w) => bares.has(w.bare)).map(key));
    const kb = keysOf(b), ka = keysOf(a);
    for (const w of onlyA) if (!kb.has(key(w))) { spans.push([w.startTime - SPLICE_PAD, w.endTime + SPLICE_PAD]); touched.add(at(w)); }
    for (const w of onlyB) if (!ka.has(key(w))) { spans.push([w.startTime - SPLICE_PAD, w.endTime + SPLICE_PAD]); touched.add(at(w)); }
  }
  if (spans.length === 0) return base.stored.map((w) => ({ ...w }));

  // Grow each span until no word (stored, fresh, or on any track) straddles its edge, so an
  // overlap cluster is decided as a whole, by one rule.
  spans = growSplicedSpans(spans, [...base.stored, ...fresh, ...after.flat(), ...base.tracks.flat()]);
  const inSpan = (w: FormattedWord) => {
    const m = (w.startTime + w.endTime) / 2;
    // spans are sorted and disjoint: only the last one starting at or before m can hold it
    let lo = 0, hi = spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (spans[mid][0] <= m) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 && m <= spans[lo - 1][1];
  };
  const storedNext = new Map<FormattedWord, FormattedWord | undefined>(base.stored.map((w, i) => [w, base.stored[i + 1]]));
  const picked = [...base.stored.filter((w) => !inSpan(w)), ...fresh.filter(inSpan)].sort((x, y) => x.startTime - y.startTime);
  const out = picked.map((w) => ({ ...w }));
  const wordId = (w: FormattedWord) => `${w.speaker?.speakerId ?? ""}|${w.bare}|${w.startTime.toFixed(3)}|${w.endTime.toFixed(3)}`;
  const freshAt = lastIndexById(fresh, wordId);
  const storedAt = lastIndexById(base.stored, wordId);
  // A speaker change always breaks the paragraph (as the roll-up writes it, ourSeparator). A stored
  // word whose neighbour changed in the splice drops a lone "\n" that marked a speaker change
  // no longer there (e.g. the continuer that split the paragraph was cut). Every other
  // trailing — including a stored paragraph break inside one speaker's run — is kept.
  for (let i = 0; i < out.length; i++) {
    const next = out[i + 1];
    if (!next) { out[i].trailing = ""; break; }
    const [who, whoNext] = [out[i].speaker?.speakerId, next.speaker?.speakerId];
    const change = !!who && !!whoNext && who !== whoNext;
    // A freshly merged word that is a stored word the batch did not touch, beside the same
    // neighbour as before, keeps the stored trailing: it is in the span only for being near a
    // change. The stored text need not be what a full rebuild writes (a project's older roll-up
    // left out paragraph breaks its tracks carry), and taking the fresh trailing there wrote
    // those breaks into words no edit changed, which the undo could not take back out.
    const s = storedNext.has(picked[i]) ? undefined : storedAt(out[i]);
    if (s !== undefined && !touched.has(at(out[i])) && base.stored[s + 1] && wordId(base.stored[s + 1]) === wordId(next)) {
      out[i].trailing = base.stored[s].trailing;
      continue;
    }
    // Only a STORED word can carry such a leftover. Any other freshly merged word (one the batch
    // changed, or with a new neighbour) keeps what the full rebuild writes: the track's own
    // spacing, paragraph breaks included. A stored word's neighbour is compared by word, not
    // by object: the stored word after it may sit in the span and come back as its fresh twin.
    const sn = storedNext.get(picked[i]);
    const neighbourChanged = storedNext.has(picked[i]) && (!sn || (sn !== picked[i + 1] && wordId(sn) !== wordId(next)));
    // …and where the full rebuild has the same two words side by side, its trailing is the
    // answer for a stored word too (the break may be the track's own, which stays, or it may
    // come back when the word that was removed after it is restored).
    const f = neighbourChanged ? freshAt(picked[i]) : undefined;
    if (f !== undefined && fresh[f + 1] && wordId(fresh[f + 1]) === wordId(picked[i + 1])) out[i].trailing = fresh[f].trailing;
    else if (change && !out[i].trailing.includes("\n")) out[i].trailing = "\n";
    else if (!change && neighbourChanged && out[i].trailing === "\n") out[i].trailing = " ";
    else if (out[i].trailing === "") out[i].trailing = " ";
  }
  if (pins.length > 0) {
    const pin = new Map(pins.map((p) => [p.at, p]));
    for (let i = 0; i < out.length; i++) {
      const p = pin.get(storedWordKey(out[i]));
      const next = out[i + 1] ? storedWordKey(out[i + 1]) : undefined;
      if (p && p.next === next) out[i].trailing = p.trailing;
    }
  }
  return out;
}
