/**
 * stored-word.ts — which stored word is meant: its spelling and where it is said, on one clock.
 *
 *   in      a word, or its name as an edit or a History row holds it (`storedWordKey`)
 *   owns    how far two times of one word may be apart, and the form of the name
 *   not     which list the word is looked for in
 *
 * Names are for storing and for a person to read. They are never compared as text: `sameWordAt` and
 * `WordMap` read a name back and compare its times (lib/time-index.ts says why).
 */
import { AT_EDGE, SAME } from "../coordinate-clock.js";
import { TimeIndex } from "../time-index.js";

export interface WordAt { bare: string; startTime: number; endTime: number }

/** A word's name in a StoredTrailing: `bare|start|end`, sequence seconds to the millisecond. */
// eslint-disable-next-line studio/rounded-key -- never compared as text (above)
export const storedWordKey = (w: WordAt): string => `${w.bare}|${w.startTime.toFixed(3)}|${w.endTime.toFixed(3)}`;

/** s — a name holds its times to the millisecond, so two names of one word can be a whole one apart. */
const APART = AT_EDGE + SAME;

function read(word: WordAt | string): WordAt {
  if (typeof word !== "string") return word;
  const end = word.lastIndexOf("|"), start = word.lastIndexOf("|", end - 1);
  return { bare: word.slice(0, start), startTime: Number(word.slice(start + 1, end)), endTime: Number(word.slice(end + 1)) };
}

/** Whether the two, words or names of words, are one word. */
export function sameWordAt(one: WordAt | string, two: WordAt | string): boolean {
  const a = read(one), b = read(two);
  return a.bare === b.bare && Math.abs(a.startTime - b.startTime) <= APART && Math.abs(a.endTime - b.endTime) <= APART;
}

/** Whether `word` is `own`, or `own` cut short: a merge ends a word where the next one it reads starts
 *  (`lateWords`, lib/text/app-rollup.ts), and the track's own word plays on. */
export const sameOrCut = (word: WordAt, own: WordAt): boolean =>
  sameWordAt({ ...word, endTime: own.endTime }, own) && word.endTime <= own.endTime + APART;

/** A value for each word, found by the word or its name. A word set again takes the new value. */
export class WordMap<V> {
  private readonly at = new TimeIndex<{ word: WordAt; v: V }>(APART);

  constructor(entries: Iterable<readonly [WordAt | string, V]> = []) {
    for (const [w, v] of entries) this.set(w, v);
  }

  private find(word: WordAt): { word: WordAt; v: V } | undefined {
    return this.at.near(word.bare, word.startTime).find((x) => Math.abs(x.word.endTime - word.endTime) <= APART);
  }

  /** Of the word, or of the one it is cut short from. */
  getOwn(word: WordAt): V | undefined {
    return (this.find(word) ?? this.at.near(word.bare, word.startTime).find((x) => sameOrCut(word, x.word)))?.v;
  }

  get(word: WordAt | string): V | undefined {
    return this.find(read(word))?.v;
  }

  has(word: WordAt | string): boolean {
    return this.find(read(word)) !== undefined;
  }

  set(word: WordAt | string, v: V): void {
    const w = read(word), had = this.find(w);
    if (had) had.v = v; else this.at.add(w.bare, w.startTime, { word: w, v });
  }
}

/** The words, to ask `has` of. */
export const wordSet = (words: Iterable<WordAt | string>): WordMap<true> => new WordMap([...words].map((w) => [w, true] as const));

/** Things of words, each given out once: words of one spelling can lie within a millisecond of each other
 *  (a packed run), and there each asker gets the nearest that is still there. */
export class WordPlaces<V> {
  private readonly at = new TimeIndex<{ word: WordAt; v: V }>(APART);

  /** `gone`: what has been given out; shared by the places that hold the same things. */
  constructor(private readonly gone = new Set<V>()) {}

  add(word: WordAt, v: V): void {
    this.at.add(word.bare, word.startTime, { word, v });
  }

  /** What `word` is, and it is not given out again. `cut`: or what it is cut short from. */
  take(word: WordAt, cut = false): V | undefined {
    const off = (w: WordAt) => Math.max(Math.abs(w.startTime - word.startTime), Math.abs(w.endTime - word.endTime));
    const is = cut ? sameOrCut : sameWordAt;
    const [best] = this.at.near(word.bare, word.startTime).filter((x) => is(word, x.word) && !this.gone.has(x.v)).sort((x, y) => off(x.word) - off(y.word));
    if (best) this.gone.add(best.v);
    return best?.v;
  }
}
