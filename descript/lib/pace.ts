/**
 * pace.ts — how many pauses a composition has a minute, beside the range two published chat shows and our own episodes gave.
 *
 *   in      a composition's words and clips as heard, and its silences under QUIET (`planSilence(…).regions`, from SHORT up)
 *   out     the two rates, and a line for each with whether it is inside its range
 *   not     which pause to trim (docs/pause-rubric.md): a rate says when to stop, never which one goes
 *
 * The ranges were measured with a speech detector, on stretches where the hosts talk to each other: no narration, no music. So only
 * the recording that is played most is counted here, and quiet is a fixed level: the silence trim's own, which follows the
 * voice, hears three times as many. On one episode measured both ways this gives 2.2 and 1.1 pauses a minute, before its last
 * trim and after, where the detector gave 2.0–2.3 and 1.0.
 */
import type { Heard, HeardWord } from "./plays.js";

/** s — a pause of this and more inside one speaker's turn is heard as one; anywhere, it takes a longer one */
export const SHORT = 0.7, LONG = 1;
/** amplitude, −50 dB */
export const QUIET = 10 ** (-50 / 20);
/** a minute */
const RANGE = { turn: [0.6, 0.9], anywhere: [0.06, 0.23] } as const;

export interface Pace { turn: number; anywhere: number }

export function paceOf(regions: readonly { start: number; end: number; duration: number }[], { words, clips }: Heard): Pace {
  const ref = new Map(clips.map((c) => [c.tau.id, c.tau.audioSegment?.mediaRefId ?? ""])), played = new Map<string, number>();
  for (const c of clips) played.set(ref.get(c.tau.id) ?? "", (played.get(ref.get(c.tau.id) ?? "") ?? 0) + c.end - c.start);
  const [talk, seconds] = [...played].sort((a, b) => b[1] - a[1]).at(0) ?? ["", 0], minutes = Math.max(seconds / 60, 1 / 60);
  const between = regions.flatMap((r) => {
    const { before, after } = wordsBeside(words, r);
    return before && after && ref.get(before.clip) === talk && ref.get(after.clip) === talk ? [{ long: r.duration, turn: before.speaker === after.speaker }] : [];
  });
  return { turn: between.filter((r) => r.turn && r.long >= SHORT).length / minutes, anywhere: between.filter((r) => r.long >= LONG).length / minutes };
}

/** The last word before the middle of a stretch, and the first after it. */
export function wordsBeside(words: readonly HeardWord[], r: { start: number; end: number }): { next: number; before?: HeardWord; after?: HeardWord } {
  const mid = (r.start + r.end) / 2, k = words.findIndex((w) => w.start > mid), next = k < 0 ? words.length : k;
  return { next, before: words[next - 1] as HeardWord | undefined, after: words[next] as HeardWord | undefined };
}

export function paceLines({ turn, anywhere }: Pace): string[] {
  const line = (what: string, rate: number, [lo, hi]: readonly [number, number]) =>
    `${what}: ${rate.toFixed(2)} a minute (usual ${lo}–${hi}: ${rate < lo ? "⚠ UNDER it, so fewer pauses are left than in the talk we know: keep more" : rate > hi ? "⚠ over it" : "within it"})`;
  return [line(`pauses of ${SHORT} s or more inside one speaker's turn`, turn, RANGE.turn), line(`pauses of ${LONG} s or more anywhere`, anywhere, RANGE.anywhere)];
}
