/**
 * filler-density.ts — how thick the fillers are, speaker by speaker, and where they are at their worst.
 *
 * In: the words a composition plays, in order, with who says each and when. Out: each speaker's rate; how many of
 * their fillers fall within 10 s of each one (a 20 s window, never two speakers pooled); and the stretches where
 * that is far over what is normal for that speaker here, with the fillers that would bring it back down.
 *
 * It counts words. It cannot tell a filler from a word doing work ("it's like chess"), so what it names is to be
 * read. Pure: must not know where the words, the filler rows or the past episodes come from.
 */
import { groupBy } from "./maps.js";
import type { HeardWord } from "./plays.js";
import contract from "../labels-contract.json";

/** What is counted: um and uh however they are spelt, like, right. */
const UMS: ReadonlySet<string> = new Set(["um", "umm", "uh", "uhh", "uhm"]);
const SAID: ReadonlySet<string> = new Set(contract.lexicon.discourse);
export type Counted = "um uh like right" | "like right";
export const isFiller = (w: string, counted: Counted = "um uh like right"): boolean => {
  const bare = w.toLowerCase().replace(/[^a-z']/g, "");
  return SAID.has(bare) || (counted === "um uh like right" && UMS.has(bare));
};
const isUm = (text: string): boolean => text.split(/\s+/).every((w) => UMS.has(w.toLowerCase().replace(/[^a-z]/g, "")));

export interface Spoken {
  speaker: string;
  w: string;
  /** s, when it is heard */
  t: number;
  /** s it lasts */
  d: number;
}

export const spokenOf = (heard: readonly HeardWord[]): Spoken[] => heard.map((w) => ({ speaker: w.speaker.toLowerCase(), w: w.text, t: w.start, d: w.end - w.start }));

/** s — either side of a filler, the stretch it is counted in */
export const NEAR = 10;

export interface Spread { median: number; p90: number; max: number }
export function spreadOf(counts: readonly number[]): Spread {
  const s = [...counts].sort((a, b) => a - b), at = (q: number) => s[Math.floor(q * (s.length - 1))] ?? 0;
  return { median: at(0.5), p90: at(0.9), max: s.at(-1) ?? 0 };
}
/** For each time, how many of them are within NEAR of it, itself included. */
export function around(times: readonly number[]): number[] {
  let lo = 0, hi = 0;
  return times.map((t) => {
    while (times[lo] < t - NEAR) lo++;
    while (hi < times.length && times[hi] <= t + NEAR) hi++;
    return hi - lo;
  });
}

export interface Rate { words: number; minutes: number; fillers: number; windows: number[] }
/** s — a gap to the speaker's next word longer than this is not time spent talking */
const PAUSE = 1;
/** Each speaker's own count. `words` in the order heard. */
export function ratesOf(words: readonly Spoken[]): Map<string, Rate> {
  const own = groupBy(words, (w) => w.speaker);
  return new Map([...own].map(([speaker, ws]) => {
    const talked = ws.reduce((s, w, i) => s + Math.min(PAUSE, Math.max(w.d, (ws[i + 1]?.t ?? w.t + w.d) - w.t)), 0);
    const times = ws.filter((w) => isFiller(w.w)).map((w) => w.t);
    return [speaker, { words: ws.length, minutes: talked / 60, fillers: times.length, windows: around(times) }];
  }));
}

/** Scripted, so far lower than talk, and no measure of it. */
const isNarration = (speaker: string): boolean => /\bnarrat/i.test(speaker);
/** Who an episode is a talk between: everyone with a tenth or more of the words that were not narrated. People talk
 *  one way alone at a script and another across a table, so an episode is held against ones of the same people. */
export function castOf(words: readonly { speaker: string }[]): string {
  const said = groupBy(words.filter((w) => !isNarration(w.speaker)), (w) => w.speaker);
  const all = [...said.values()].reduce((s, ws) => s + ws.length, 0);
  return [...said].filter(([, ws]) => ws.length >= all * 0.1).map(([s]) => s).sort().join(", ");
}

/** A filler that could go: heard right (its label is trusted), quiet at both edges, nobody else talking. */
export interface Candidate { id: string; speaker: string; text: string; from: number; to: number }
export interface Stretch {
  speaker: string;
  from: number;
  to: number;
  /** their fillers in it, and how many are left without the suggested ones */
  count: number;
  left: number;
  /** what is normal for them here: the middle of their window counts */
  normal: number;
  /** the first to go first */
  suggested: Candidate[];
}
/** A stretch is thick from this many over the speaker's normal, and half as many again. */
const OVER = 3, TIMES = 1.5;

/**
 * The thick stretches, worst first. In each, fillers go one at a time, an um or uh before a like or right, and are
 * counted again after each, until what is left is the speaker's normal: the aim is to thin the worst parts.
 */
export function thickStretches(words: readonly Spoken[], could: readonly Candidate[]): Stretch[] {
  const out: Stretch[] = [];
  for (const [speaker, { windows }] of ratesOf(words)) {
    const { median: normal } = spreadOf(windows), bar = Math.max(normal + OVER, normal * TIMES);
    let times = words.filter((w) => w.speaker === speaker && isFiller(w.w)).map((w) => w.t);
    const told: number[] = [];
    for (;;) {
      const counts = around(times);
      let worst = -1;
      for (const [i, n] of counts.entries()) if (n >= bar && n > (counts[worst] ?? 0) && told.every((t) => Math.abs(t - times[i]) > NEAR)) worst = i;
      if (worst < 0) break;
      const mid = times[worst], count = counts[worst], inside = (t: number) => Math.abs(t - mid) <= NEAR;
      told.push(mid);
      const suggested: Candidate[] = [];
      const near = could.filter((c) => c.speaker === speaker && inside(c.from))
        .sort((a, b) => Number(isUm(b.text)) - Number(isUm(a.text)) || Math.abs(a.from - mid) - Math.abs(b.from - mid));
      const left = () => times.filter(inside).length;
      for (const c of near) {
        if (left() <= normal) break;
        const rest = times.filter((t) => t < c.from - EDGE || t > c.to + EDGE);
        if (rest.length === times.length) continue; // its words are not heard here any more
        times = rest;
        suggested.push(c);
      }
      out.push({ speaker, from: mid - NEAR, to: mid + NEAR, count, left: left(), normal, suggested });
    }
  }
  return out.sort((a, b) => b.count / Math.max(1, b.normal) - a.count / Math.max(1, a.normal) || b.count - a.count || a.from - b.from);
}
/** s — a word's time in the transcript and the label's agree this closely */
const EDGE = 0.15;
