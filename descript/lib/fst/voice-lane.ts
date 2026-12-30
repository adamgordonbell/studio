/**
 * voice-lane.ts — the speech as Music mode has it: words, and clips that are pushed apart and together again.
 *
 *   in      a composition; a clip of it and seconds
 *   out     its words and clips on its own clock; the Edit[]
 *   owns    what dragging a clip changes: the space right before it, and nothing else
 *   not     what a space is and where a clip may be split (space-edits.ts), what the music does (music-edits.ts)
 *
 * A clip dragged takes all after it along. To the right the space before it opens, to the left it closes, as far
 * as the clip before. No quiet of a recording goes, no word is cut into, and nothing changes places.
 */
import { earlier, later, type CompT, type PlayDur } from "../clock-types.js";
import { spaceLength } from "../comp-pause.js";
import { clipOut, compPlaces } from "../coordinate-clock.js";
import { compWords } from "../music-beds.js";
import { Refused } from "../refused.js";
import { isSpacer } from "../spacer.js";
import type { Edit } from "../store/types.js";
import type { ResolvedComposition, ResolvedProject } from "../types.js";
import { buildSpaceEdits } from "./space-edits.js";

/** A word by the clip that says it. */
export interface HeardWord { tauId: string; text: string; start: CompT; end: CompT }

/** The words of a composition on its own clock, in order. */
export function heardWords(project: ResolvedProject, rc: ResolvedComposition): HeardWord[] {
  const places = compPlaces(rc.taus);
  return compWords(project, rc).flatMap(({ word, time, tauIndex }) => {
    const { tau, start, end } = places[tauIndex], a = tau.audioSegment;
    return !a ? [] : { tauId: tau.id, text: word.formatted.trim(), start: time, end: earlier(end, later(time, clipOut({ offset: a.offset, speed: a.speed }, start, word.endTime))) };
  });
}

/** s — the longest space here. Longer than a pause for breath (lib/comp-pause.ts), for music plays in it. */
export const ROOM_MAX_S = 20;

export interface VoiceClip {
  tauId: string;
  start: CompT;
  end: CompT;
  /** the space right before it, and how long; null: another clip, or nothing at all */
  gap: string | null;
  space: PlayDur;
  /** nothing plays before it, so there is no place for a space */
  first: boolean;
}

/** The clips that play a recording, in order. */
export function voiceClips(rc: ResolvedComposition): VoiceClip[] {
  const out: VoiceClip[] = [];
  let gap: { id: string; long: PlayDur } | null = null;
  for (const { tau, start, end } of compPlaces(rc.taus)) {
    if (end <= start) continue;
    if (isSpacer(tau.audioSegment)) { gap = { id: tau.id, long: end - start }; continue; }
    if (!tau.audioSegment?.mediaRefId) { gap = null; continue; }
    out.push({ tauId: tau.id, start, end, gap: gap?.id ?? null, space: gap?.long ?? 0, first: !out.length && !gap });
    gap = null;
  }
  return out;
}

/** How much later a clip dragged by `by` gets: to the hundredth of its space, and no sooner than the clip before it. */
export function clipShift(c: Pick<VoiceClip, "space">, by: PlayDur): PlayDur {
  return spaceLength(Math.max(0, c.space + by), c.space, ROOM_MAX_S) - c.space;
}

/** The clip and all after it `by` seconds later, or sooner. */
export function shiftEdits(project: ResolvedProject, rc: ResolvedComposition, tauId: string, by: PlayDur): { clip: VoiceClip; edits: Edit[] } {
  const clip = voiceClips(rc).find((c) => c.tauId === tauId), comp = rc.composition.name ?? "";
  if (!clip) throw new Refused("that clip is not in the timeline now");
  if (clip.first) throw new Refused("nothing plays before the first clip, so there is nowhere to put a space");
  if (clip.space + by < -0.005) throw new Refused("the clip before it is in the way");
  const at = clip.gap === null ? { before: tauId } : { gap: clip.gap };
  return { clip, edits: buildSpaceEdits(project, { op: "space", comp, at, seconds: clip.space + by }, ROOM_MAX_S) };
}
