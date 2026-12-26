/**
 * filler-baseline.ts — how many fillers each speaker leaves in an episode as published, to hold a new one against.
 *
 * The file is made by `descript filler-baseline` from past episodes, and is one person's: it lives beside their
 * other settings, not in this repo. A composition gives all four words and their times. A published transcript gives
 * like and right alone: ums and uhs are cleaned out of those, so none there does not mean none were said. The two are
 * kept apart, and so are episodes with different people in them (`castOf`).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { castOf, isFiller, ratesOf, spreadOf, type Counted, type Spoken, type Spread } from "./filler-density.js";
import { groupBy } from "./maps.js";

export interface Source { name: string; file: string; /** in a backup: the composition that was published */ comp?: string }
export interface Usual {
  episodes: number;
  words: number;
  per100: number;
  /** only where the times are known */
  perMinute?: number;
  window?: Spread;
}
export interface Episode { source: Source; cast: string; counted: Counted; speakers: Record<string, Usual> }
export interface Baseline {
  made: string;
  /** `descript filler-baseline` with nothing after it reads the sources of `episodes` again */
  again: string;
  usual: { cast: string; counted: Counted; speakers: Record<string, Usual> }[];
  episodes: Episode[];
}

export const baselinePath = (): string => path.join(os.homedir(), ".config", "studio", "filler-baseline.json");
export const readBaseline = (file = baselinePath()): Baseline | null => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as Baseline) : null);

type Line = { speaker: string; w: string };
const SPEAKER = /^\s*>?\s*(?:\*\*([^*:]{1,30}):\*\*|(?<=>\s*)([A-Z][\w ]{0,29}):)\s*/;
/** A transcript's words, each with who says it: a paragraph with no name goes on with the last one's. */
export function transcriptWords(markdown: string): Line[] {
  let speaker = "";
  return markdown.replace(/<!--[^]*?-->/g, "").split("\n").filter((l) => !/^\s*#/.test(l)).flatMap((line) => {
    const named = SPEAKER.exec(line);
    if (named) speaker = (named[1] ?? named[2]).trim().toLowerCase();
    return speaker ? line.slice(named?.[0].length ?? 0).split(/\s+/).filter((w) => /[a-z0-9]/i.test(w)).map((w) => ({ speaker, w })) : [];
  });
}

const round = (x: number): number => Math.round(x * 10) / 10;
/** Of several episodes: each counts once, however many fillers it has. */
const middleOf = (each: readonly Spread[]): Spread => {
  const mid = (of: (s: Spread) => number): number => spreadOf(each.map(of)).median;
  return { median: mid((s) => s.median), p90: mid((s) => s.p90), max: Math.max(...each.map((s) => s.max)) };
};
interface Raw { words: number; fillers: number; minutes?: number; windows?: number[] }
const usualOf = (all: readonly Raw[]): Usual => {
  const sum = (of: (r: Raw) => number) => all.reduce((s, r) => s + of(r), 0);
  const words = sum((r) => r.words), fillers = sum((r) => r.fillers), minutes = sum((r) => r.minutes ?? 0);
  return { episodes: all.length, words, per100: round((100 * fillers) / words), ...(minutes > 0 ? { perMinute: round(fillers / minutes), window: middleOf(all.map((r) => spreadOf(r.windows ?? []))) } : {}) };
};
/** words — someone who says less than this in an episode is no measure of how they talk */
const ENOUGH = 500;

/** `words`: with times from a composition, without from a transcript. */
export function makeBaseline(read: readonly { source: Source; words: readonly Spoken[] | readonly Line[] }[], made: string): Baseline {
  const all = read.map(({ source, words }) => {
    const timed = words.length > 0 && "t" in words[0], counted: Counted = timed ? "um uh like right" : "like right";
    const own = new Map<string, Raw>(timed ? ratesOf(words as readonly Spoken[]) : [...groupBy(words, (w) => w.speaker)].map(([s, ws]) => [s, { words: ws.length, fillers: ws.filter((w) => isFiller(w.w, counted)).length }]));
    return { source, cast: castOf(words), counted, own: new Map([...own].filter(([, r]) => r.words >= ENOUGH)) };
  });
  const usual = [...groupBy(all, (e) => `${e.cast}|${e.counted}`).values()].map((group) => ({
    cast: group[0].cast, counted: group[0].counted,
    speakers: Object.fromEntries([...new Set(group.flatMap((e) => [...e.own.keys()]))].sort().map((s) => [s, usualOf(group.flatMap((e) => e.own.get(s) ?? []))])),
  }));
  return { made, again: "descript filler-baseline", usual, episodes: all.map(({ own, ...e }) => ({ ...e, speakers: Object.fromEntries([...own].map(([s, r]) => [s, usualOf([r])])) })) };
}

/** What is usual for a speaker in episodes with these people, counted as a composition is. */
export const usualFor = (b: Baseline | null, speaker: string, cast: string): Usual | undefined =>
  b?.usual.find((u) => u.cast === cast && u.counted === "um uh like right")?.speakers[speaker];
