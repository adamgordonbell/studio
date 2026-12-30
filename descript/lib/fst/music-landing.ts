/**
 * music-landing.ts — how a bed stands to the speech over it: the line its last note lands on, and which bed goes
 * along when a clip is shifted.
 *
 *   in      beds (music-view.ts), and the words and clips of the composition (voice-lane.ts)
 *   out     where the lines end, and how far off the nearest one a bed lands
 *   owns    what counts as the end of a line, and as on it
 *   not     where the note is in the music (music-view.ts), nor any change
 *
 * For Music mode (client/music-frame.ts) and `descript music` (music-ops.ts) alike.
 */
import { asComp, type CompT, type PlayDur } from "../clock-types.js";
import { lengthRange } from "./music-edits.js";
import { landingOf, type MusicBed } from "./music-view.js";
import type { HeardWord, VoiceClip } from "./voice-lane.js";

/** The bed that plays over `t`, begun before it: what speech there is laid against. */
export const bedOver = (beds: readonly MusicBed[], t: CompT): MusicBed | null => [...beds].reverse().find((b) => b.start < t - 1e-3 && b.end > t) ?? null;

/** s — a word followed by this much of nothing ends a line. */
const LINE_GAP = 0.25;
/** s — nearer than this, a note is heard as on the end of the line. */
export const ON_LINE_S = 0.15;
export interface LineEnd { t: CompT; /** what is said up to there, from the last stop on */ line: string }
/** Where somebody stops. */
export function lineEnds(words: readonly HeardWord[]): LineEnd[] {
  let said = asComp(-1), line: string[] = [];
  return words.flatMap((w, i) => {
    if (w.end > said) said = w.end;
    line.push(w.text);
    const next = words[i + 1];
    if (next && next.start - said < LINE_GAP) return [];
    const ended = { t: said, line: line.join(" ") };
    line = [];
    return [ended];
  });
}
export interface Landing { t: CompT; /** seconds after the end of the line nearest to it; null: nobody stops near it */ off: PlayDur | null; line: string }
export function landingBy(bed: MusicBed, ends: readonly LineEnd[]): Landing | null {
  const t = landingOf(bed);
  if (t === null) return null;
  const near = ends.reduce<LineEnd | null>((best, e) => (best === null || Math.abs(t - e.t) < Math.abs(t - best.t) ? e : best), null);
  return near && Math.abs(t - near.t) <= 3 ? { t, off: t - near.t, line: near.line } : { t, off: null, line: "" };
}
export const onLine = (l: Landing | null): boolean => l !== null && l.off !== null && Math.abs(l.off) <= ON_LINE_S;

/** The bed over a clip that lands on a line the clip takes along when it is shifted, and how long its bars are. */
export function landsLater(beds: readonly MusicBed[], words: readonly HeardWord[], clip: Pick<VoiceClip, "start">): { bed: MusicBed; bar: PlayDur } | null {
  const bed = bedOver(beds, clip.start), land = bed && landingBy(bed, lineEnds(words)), bar = bed && lengthRange(bed).step;
  return bed && land && bar && bed.loop.step?.of === "bar" && onLine(land) && land.t > clip.start ? { bed, bar } : null;
}
/** The bed to make longer by as much as a clip is shifted, so that it still lands on its line: when that is whole
 *  bars. Any other shift leaves it, and its landing off its line. */
export function bedAlong(beds: readonly MusicBed[], words: readonly HeardWord[], clip: Pick<VoiceClip, "start">, by: PlayDur): MusicBed | null {
  const on = landsLater(beds, words, clip);
  return on && Math.abs(by) >= on.bar / 2 && Math.abs(by - Math.round(by / on.bar) * on.bar) <= 0.006 && by >= lengthRange(on.bed).least - 1e-3 ? on.bed : null;
}
