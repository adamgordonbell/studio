// client/transport-tick.ts — what one frame of playback changes, and what it asks for; and which transport is on.
//
// In: where the audio is now, and the state the transport keeps between frames. Out: the state
// after, and effects in the order they are to be done. widgets/transport.ts reads the clocks and
// does the effects. Must not know: audio elements, the page, or how a window loads.

import { holds } from "../lib/coordinate-clock.js";
import { asComp, asSeq, type CompT, type SeqT } from "../lib/clock-types.js";
import { atBound } from "./aud-policy.js";
import type { PlayableSegment } from "../lib/fst/types.js";

/** The one transport that is on: the composition's or the source panel's, never both. Asked to play it is
 *  on at once, and `sounding` when its first window is in; until then a press stops it like any other. */
export interface Going { on: "comp" | "src"; sounding: boolean }
export type Play = Going | null;
export type PlayEvent = "ask" | "sound" | "stop";

/** What a transport's event leaves on. Asking for one ends the other; only what was asked for sounds, and
 *  a stop of the one that is not on changes nothing. */
export function nextPlay(now: Play, on: Going["on"], ev: PlayEvent): Play {
  if (ev === "ask") return { on, sounding: false };
  if (now?.on !== on) return now;
  return ev === "sound" ? { on, sounding: true } : null;
}
/** Is this transport the one that can be heard? */
export const sounds = (now: Play, on: Going["on"]): boolean => now?.on === on && now.sounding;

/** How long before a window runs out the next one is asked for (seconds): time to read its audio back and decode
 *  it on a busy machine. It is put behind this one, never over it (widgets/transport.ts). */
const PAGE_AHEAD = 4;

/** Where a playing window is: its place on the timeline, the seconds into it, and whether it ran out. */
export interface Clock { head: number; pos: number; ended: boolean }

/** A client schedule: where on the timeline it starts, when on the context's clock, and how long it is.
 *  `behind`: the window before it plays until then, up to where this one starts. */
export interface Scheduled { startHeadC: number; startCtx: number; dur: number; behind: boolean }

/** The clock of a client schedule, which starts anywhere in its window and holds at its end. */
export function scheduleClock(on: Scheduled, ctxNow: number, rate: number, winC0: number): Clock {
  const played = Math.max(on.behind ? -Infinity : 0, Math.min(on.dur, (ctxNow - on.startCtx) * rate));
  return { head: on.startHeadC + played, pos: on.startHeadC - winC0 + played, ended: played >= on.dur - 0.005 };
}

/** What a frame of the composition's playback changes. */
export interface CompState { headC: CompT; sel: number; stopAtC: CompT | null; stoppedAtEnd: boolean; loadingNext: boolean }
export interface CompInputs extends CompState {
  winC0: number;
  winC1: number;
  total: number;
  segs: readonly (Pick<PlayableSegment, "playable" | "outStart" | "outEnd"> | { playable: false })[];
  audRange: readonly [CompT, CompT] | null;
  audLoop: boolean;
  /** the fold lane's window when it follows the head (CSS px; `x` is a content x, -1 for none) */
  follow: { width: number; scrollX: number; x: (t: CompT) => number } | null;
}
export type CompEffect =
  | { kind: "stop" }
  /** the armed range ran to its end; `loop` = a replay follows */
  | { kind: "bounded"; at: CompT; loop: boolean }
  | { kind: "replay"; from: CompT }
  | { kind: "page"; from: number }
  /** scroll the fold lane to have this content x in the middle */
  | { kind: "centre"; x: number }
  | { kind: "paint" };

export function nextComp(s: CompInputs, now: Clock): { state: CompState; effects: CompEffect[] } {
  const effects: CompEffect[] = [];
  const state: CompState = { headC: asComp(now.head), sel: s.sel, stopAtC: s.stopAtC, stoppedAtEnd: s.stoppedAtEnd, loadingNext: s.loadingNext };
  /** Stop with the head at `at`; an armed range that loops goes round again from its start. */
  const stopAt = (at: CompT, bounded: boolean): void => {
    const again = bounded && s.audRange && atBound(s.audLoop, true) === "loop" ? s.audRange[0] : null;
    state.headC = again ?? at;
    state.stopAtC = null;
    if (bounded) state.stoppedAtEnd = again === null;
    effects.push({ kind: "stop" });
    if (bounded) effects.push({ kind: "bounded", at, loop: again !== null });
    if (again !== null) effects.push({ kind: "replay", from: again });
  };

  if (s.stopAtC !== null && now.head >= s.stopAtC) {
    stopAt(s.stopAtC, true);
    return { state, effects: [...effects, { kind: "paint" }] };
  }
  if (!s.loadingNext && now.pos >= s.winC1 - s.winC0 - PAGE_AHEAD) {
    if (s.winC1 < s.total - 0.05) { state.loadingNext = true; effects.push({ kind: "page", from: s.winC1 }); }
    // a bound at the composition's end can lose the race to `ended` by a float hair: still bounded
    else if (now.ended) stopAt(state.headC, s.stopAtC !== null);
  }
  const at = s.segs.findIndex((g) => g.playable && holds(g.outStart, g.outEnd, state.headC));
  if (at >= 0) state.sel = at;
  if (s.follow) {
    const { width, scrollX } = s.follow, x = s.follow.x(state.headC);
    if (x >= 0 && (x < scrollX + 80 || x > scrollX + width - 80)) effects.push({ kind: "centre", x });
  }
  return { state, effects: [...effects, { kind: "paint" }] };
}

/** What a frame of the source panel's own playback changes. */
export interface SrcState { srcHead: SeqT; srcCenter: SeqT; srcLoadingNext: boolean }

/** `win` is the loaded audio, `view` what the panel shows: it holds still until the head nears an edge. */
export function nextSrc(s: Omit<SrcState, "srcHead">, now: Clock, win: { s0: number; s1: number }, view: { w0: number; w1: number }): { state: SrcState; effects: { kind: "page"; from: number }[] } {
  const span = view.w1 - view.w0, edge = span * 0.06;
  const page = !s.srcLoadingNext && now.pos >= win.s1 - win.s0 - PAGE_AHEAD;
  const near = span > 0 && (now.head < view.w0 + edge || now.head > view.w1 - edge);
  return {
    state: { srcHead: asSeq(now.head), srcCenter: near ? asSeq(now.head + span * 0.42) : s.srcCenter, srcLoadingNext: s.srcLoadingNext || page },
    effects: page ? [{ kind: "page", from: win.s1 }] : [],
  };
}
