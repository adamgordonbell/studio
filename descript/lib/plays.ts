/**
 * plays.ts — what a composition plays between two times, and where it says a given thing.
 *
 *   in      a resolved project and a composition
 *   out     its heard words in order, each with the time it is heard at and the clip it plays from;
 *           a stretch of them as lines; the one place a quote is said
 *   owns    the refusal when a quote is said at several places: which was meant is not guessed
 *   not     the words themselves (lib/comp-roundtrip/pull.ts), or any edit
 */
import { clipName } from "./clip-name.js";
import { compPlaces } from "./coordinate-clock.js";
import { findComp } from "./comp-edits.js";
import { pullComp } from "./comp-roundtrip/pull.js";
import { isHeard } from "./heard.js";
import { Refused } from "./refused.js";
import { tokenKey } from "./word-key.js";
import type { ResolvedProject } from "./types.js";
import { formatTimeHundredths } from "./utils.js";

export interface HeardWord { text: string; key: string; speaker: string; clip: string; start: number; end: number }
export interface HeardClip { id: string; start: number; end: number; source: [number, number] }
export interface Heard { words: HeardWord[]; clips: HeardClip[] }

export function heardIn(project: ResolvedProject, comp: string): Heard {
  const clips = compPlaces(findComp(project, comp).taus).flatMap(({ tau, start, end }): HeardClip[] => {
    const a = tau.audioSegment;
    return a && isHeard(tau) && end > start ? [{ id: tau.id, start, end, source: [a.offset, a.offset + a.duration] }] : [];
  });
  const byId = new Map(clips.map((c) => [c.id, c]));
  const words = pullComp(project, comp).map.words.flatMap((w): HeardWord[] => {
    const clip = byId.get(w.tau);
    if (!clip || w.c === undefined) return [];
    return [{ text: w.t, key: w.n, speaker: w.sp, clip: w.tau, start: w.c, end: Math.min(clip.end, w.c + (w.e - w.s)) }];
  });
  return { words, clips };
}

const t = formatTimeHundredths;

/** The clips that play in [from, to], each with its words there, whole. */
export function playsBetween({ words, clips }: Heard, from: number, to: number): string[] {
  return clips.filter((c) => c.end > from && c.start < to).flatMap((c) => {
    const lines: string[] = [`${clipName(c.id)}  ${t(c.start)}–${t(c.end)}  source ${t(c.source[0])}–${t(c.source[1])}`];
    let speaker: string | undefined;
    for (const w of words) {
      if (w.clip !== c.id || w.end <= from || w.start >= to) continue;
      if (w.speaker === speaker) lines[lines.length - 1] += ` ${w.text}`;
      else lines.push(`  ${t(w.start)}  ${w.speaker}: ${w.text}`);
      ({ speaker } = w);
    }
    return speaker === undefined ? [...lines, "  (no words)"] : lines;
  });
}

/** Where a quote is said: the one place, within [from, to] when they are given. */
export function placeOf({ words }: Heard, quote: string, from = 0, to = Infinity): { start: number; end: number } {
  const want = quote.split(/\s+/).map(tokenKey).filter(Boolean);
  if (!want.length) throw new Refused(`"${quote}" has no words in it`);
  const at = words.flatMap((w, i) => (w.start >= from && w.start < to && want.every((k, j) => words[i + j]?.key === k) ? [i] : []));
  if (at.length === 1) return { start: words[at[0]].start, end: words[at[0] + want.length - 1].end };
  if (!at.length) throw new Refused(`“${quote}” is not played there`);
  const said = (i: number, j: number) => words.slice(Math.max(0, i), j).map((w) => w.text).join(" ");
  throw new Refused([`“${quote}” is played ${at.length} times. Give more of the words, or --from and --to around one:`, ...at.slice(0, 8).map((i) => `  ${t(words[i].start)}  ${said(i - 5, i)} [${said(i, i + want.length)}] ${said(i + want.length, i + want.length + 5)}`), ...(at.length > 8 ? [`  … and ${at.length - 8} more`] : [])].join("\n"));
}

