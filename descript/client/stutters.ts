// client/stutters.ts — the breaks in playback: when, how long and why, so one that is heard can be traced.
//
// In: the page's clock and the audio context's, read together. Out: how long the sound stood still, and the
// text that says so. Must not know: the page, or how audio is loaded.

import { fmt } from "./util.js";

/** `late`: the next window's audio was not ready in time. `behind`: the sound device ran dry (a busy or hot computer). */
export interface Stutter { at: number; why: "late" | "behind"; ms: number }

/** How long readings are gathered before they are judged, and how many it takes. */
const SPAN_MS = 500, ENOUGH = 5;
/** The context's clock moves in steps of the device's buffer: less than this is not a break. */
const HEARD_MS = 40;

/** Feed it both clocks while sound is on (ms): it answers with the time lost, once, or 0. The context's clock
 *  stands still while the device gets nothing, so its lag behind the page's grows by that much and stays. */
export function lagWatch(): (pageMs: number, audioMs: number) => number {
  let base: number | null = null, least = Infinity, since = 0, n = 0;
  return (pageMs, audioMs) => {
    if (n === 0) since = pageMs;
    least = Math.min(least, pageMs - audioMs);
    n++;
    if (n < ENOUGH || pageMs - since < SPAN_MS) return 0;
    const lost = base === null ? 0 : least - base;
    base = least; least = Infinity; n = 0;
    return lost > HEARD_MS ? lost : 0;
  };
}

const WHY = { late: "the next minute was not ready", behind: "the computer fell behind" };
export const stutterText = (all: readonly Stutter[]): string =>
  "Breaks in playback since this page was opened:\n" + all.slice(-15).map((s) => `${fmt(s.at)}  ${Math.round(s.ms)} ms  ${WHY[s.why]}`).join("\n");
