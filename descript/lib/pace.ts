/**
 * pace.ts — how many pauses a composition has a minute, beside the range of our own published episodes.
 *
 *   in      a composition's words and clips as heard, and its pauses, the short ones too (audio/heard-pauses.ts)
 *   out     the two rates, and a line for each with whether it is inside its range
 *   not     which pause to trim (docs/pause-rubric.md): a rate says when to stop, never which one goes
 *
 * The ranges are the middle of three of our published two-host episodes, by a speech detector on the finished audio. (Other
 * shows are elsewhere: one well-known chat show has 1.7–2.9 a minute of SHORT, another 0–0.4.) A level hears the same pauses and hears
 * each begin sooner and end later, by about OVER; and most pauses that a trim leaves are within a tenth of a second of SHORT.
 * So the count hangs on hundredths of a second, and a rate is said to be outside its range only where it still is with
 * OVER a little less and a little more. Checked against the detector on two episodes, one gated and one with its room left in
 * (theirs, then this): 0.92 and 0.91, 0.65 and 0.60 for SHORT; 0.18 and 0.18, 0.07 and 0.05 for LONG; 0.35 and 0.36, 0.38 and
 * 0.39 s for the typical one.
 *
 * Only the recording that is played most is counted: no narration.
 */
import type { Heard, HeardWord } from "./plays.js";

/** s — a pause of this and more inside one speaker's turn is heard as one; anywhere, it takes a longer one */
export const SHORT = 0.7, LONG = 1;
/** s — how much longer a pause is by level than by ear: the least, as a rule, the most */
const OVER = [0.05, 0.08, 0.12] as const;
/** a minute. Nothing is too few of the long ones: a whole published hour may have none */
const RANGE = { turn: [0.6, 0.9], anywhere: [0, 0.23] } as const;

/** a minute, with each of OVER: the most there are, how many as a rule, the fewest */
export type Rate = readonly [most: number, usual: number, fewest: number];
export interface Pace { turn: Rate; anywhere: Rate }

/** s — this near the start or the end of a turn, a pause is between the two speakers */
const TURN_EDGE = 0.3;
/** Who has the floor, from when to when. A word or three from the other in the middle of it ("yeah") does not take it. */
export function turnsOf(words: readonly HeardWord[]): { speaker: string; start: number; end: number }[] {
  interface Run { speaker: string; start: number; end: number; words: number }
  const runs: Run[] = [];
  for (const { speaker, start, end } of words) {
    const last = runs.at(-1);
    if (last?.speaker === speaker) Object.assign(last, { end, words: last.words + 1 });
    else runs.push({ speaker, start, end, words: 1 });
  }
  const turns: Run[] = [];
  runs.forEach((r, i) => {
    const last = turns.at(-1), next = runs.at(i + 1);
    if (last?.speaker === r.speaker) last.end = r.end;
    else if (!(last && next?.speaker === last.speaker && r.words <= 3 && r.end - r.start < 1.5)) turns.push({ ...r });
  });
  return turns;
}

export function paceOf(regions: readonly { start: number; end: number; duration: number }[], { words, clips }: Heard): Pace {
  const ref = new Map(clips.map((c) => [c.tau.id, c.tau.audioSegment?.mediaRefId ?? ""])), played = new Map<string, number>();
  for (const c of clips) played.set(ref.get(c.tau.id) ?? "", (played.get(ref.get(c.tau.id) ?? "") ?? 0) + c.end - c.start);
  const [talk, seconds] = [...played].sort((a, b) => b[1] - a[1]).at(0) ?? ["", 0], minutes = Math.max(seconds / 60, 1 / 60);
  const turns = turnsOf(words.filter((w) => ref.get(w.clip) === talk));
  const pauses = regions.flatMap((r) => {
    const { before, after } = wordsBeside(words, r);
    if (!before || !after || ref.get(before.clip) !== talk || ref.get(after.clip) !== talk) return [];
    return [{ long: r.duration, turn: turns.some((t) => t.start + TURN_EDGE < r.start && r.end < t.end - TURN_EDGE) }];
  });
  const rate = (of: typeof pauses, least: number): Rate => { const [a, b, c] = OVER.map((over) => of.filter((p) => p.long - over >= least).length / minutes); return [a, b, c]; };
  return { turn: rate(pauses.filter((p) => p.turn), SHORT), anywhere: rate(pauses, LONG) };
}

/** s — the shortest pause that is one, by ear */
const PAUSE = 0.15;
/** s — how much longer the middle one is by level than by the detector, as checked on two episodes */
const TYPICAL_OVER = 0.1;
/** s — the middle one of the pauses inside a turn; undefined where there is none. */
export function typicalPause(regions: readonly { start: number; end: number; duration: number }[], { words }: Heard): number | undefined {
  const turns = turnsOf(words), over = TYPICAL_OVER;
  const long = regions.filter((r) => r.duration - over >= PAUSE && turns.some((t) => t.start + TURN_EDGE < r.start && r.end < t.end - TURN_EDGE)).map((r) => r.duration - over);
  return long.sort((a, b) => a - b).at(Math.floor(long.length / 2));
}

/** The last word before the middle of a stretch, and the first after it. */
export function wordsBeside(words: readonly HeardWord[], r: { start: number; end: number }): { next: number; before?: HeardWord; after?: HeardWord } {
  const mid = (r.start + r.end) / 2, k = words.findIndex((w) => w.start > mid), next = k < 0 ? words.length : k;
  return { next, before: words[next - 1] as HeardWord | undefined, after: words[next] as HeardWord | undefined };
}

export function paceLines({ turn, anywhere }: Pace): string[] {
  const line = (what: string, [most, usual, fewest]: Rate, [lo, hi]: readonly [number, number]) => {
    const how = most < lo ? "⚠ UNDER it, so fewer pauses are left than in the talk we know: keep more" : fewest > hi ? "⚠ over it" : usual < lo || usual > hi ? "too near its edge to call" : "within it";
    return `${what}: ${usual.toFixed(2)} a minute (usual ${lo ? `${lo}–${hi}` : `up to ${hi}`}: ${how})`;
  };
  return [line(`pauses of ${SHORT} s or more inside one speaker's turn`, turn, RANGE.turn), line(`pauses of ${LONG} s or more anywhere`, anywhere, RANGE.anywhere)];
}
