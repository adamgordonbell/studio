/**
 * room-under.ts — the room under a window's pauses and where every track is muted at once, so that it is heard as `export-wav` writes it.
 *
 *   in      a window's finished audio (from this page or the server), and where it is dead (deadSpans)
 *   out     for each the samples to add, or a schedule that plays them
 *   owns    nothing: which tape is used, and when none will do, is lib/audio/room-fill.ts
 *   not     how a window is laid out, rendered or played; fetching. The tape is the window's own, so a window
 *           with no quiet in it leaves them silent
 *
 * It goes on after the window is mixed. The mix itself stays what the server's /audio gives, sample for sample.
 */
import { fillGap, RAMP_S, type Span } from "../lib/audio/room-fill.js";
import type { PreviewSchedule } from "./preview-schedule.js";

/** A dead stretch, in seconds into the window. */
export type GapSpan = [from: number, to: number];
/** `samples` are added to the window's from sample `at` on. */
export interface RoomPiece { at: number; samples: Float32Array<ArrayBuffer> }

/** What to add to `pcm` under each dead stretch; one with no room to be had is left out. */
export function roomUnder(pcm: Float32Array, gaps: readonly GapSpan[], sr: number): RoomPiece[] {
  const spans = gaps.map(([a, b]): Span => [Math.max(0, Math.round(a * sr)), Math.min(pcm.length, Math.round(b * sr))]).filter(([a, b]) => b > a);
  if (spans.length === 0) return [];
  const was = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) was[i] = Math.round(Math.max(-1, Math.min(1, pcm[i])) * 32767);   // a loop: from() with a function takes 20 times as long
  const now = was.slice();
  return spans.flatMap((gap) => {
    if (!fillGap(now, gap, spans, sr).filled) return [];
    const ramp = Math.ceil(RAMP_S * sr), from = Math.max(0, gap[0] - ramp), to = Math.min(now.length, gap[1] + ramp);   // its fades too, under the clips beside it
    const samples = Float32Array.from(now.subarray(from, to), (v, i) => (v - was[from + i]) / 32767);
    was.set(now.subarray(from, to), from);   // so the next pause's piece has none of this one's
    return [{ at: from, samples }];
  });
}

/** Add the pieces to the window's samples, in place. */
export function layRoom(pcm: Float32Array, pieces: readonly RoomPiece[]): void {
  for (const { at, samples } of pieces) for (let i = 0; i < samples.length; i++) pcm[at + i] += samples[i];
}

/** s — how fast a piece comes in that is joined part way. */
const JOIN_S = 0.005;

/** The pieces as a schedule on the window's clock, `keys[i]` naming the buffer of piece i. `now` is how far into
 *  the window the clock is: what is before it is over, and a piece under way comes in where it would have been. */
export function roomSchedule(pieces: readonly RoomPiece[], sr: number, now: number): PreviewSchedule & { keys: string[] } {
  const keys = pieces.map((_, i) => `room:${i}`);
  const nodes = pieces.flatMap(({ at, samples }, i) => {
    const late = Math.max(0, now - at / sr), dur = samples.length / sr - late;
    if (dur <= JOIN_S) return [];
    return [{ bufferKey: keys[i], srcOffset: late, dur, destTime: at / sr + late, playbackRate: 1, gain: 1, xfadeIn: late > 0 ? JOIN_S : 0, xfadeOut: 0 }];
  });
  return { nodes, duration: Math.max(0, ...nodes.map((n) => n.destTime + n.dur)), keys };
}
