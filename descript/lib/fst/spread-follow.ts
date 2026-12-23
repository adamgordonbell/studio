/**
 * spread-follow.ts — the clip edges a spread leaves on the wrong audio, and where they go.
 *
 * A spread puts `d` seconds of silence into both tracks: the first speaker's from `pFirst`, the
 * second's from `pSecond`. A composition's clips are pinned to sequence time by value, so an edge that
 * sat in the turn between them no longer plays what it did. In: the clips before and after, how big the
 * gap was. Out: the trims that put edges back, or why one is left. Which clips are looked at is
 * row-policy.ts `afterSpread`. It must not know the server or who prints.
 */
import type { CompT, RefT } from "../clock-types.js";
import { formatTime } from "../utils.js";

type Edge = "start" | "end";
export interface EdgeTrim { tauId: string; edge: Edge; toSrcTime: number }
interface Source { sourceStart: RefT; sourceEnd: RefT }

/** The cut's own clip, after a spread made to clear that cut (`spreadOut`). Their sound is at the
 *  cut. At a clip's START it is the tail of what came before, so they go first: the clip's start sits
 *  between the two insertion points, the clip stretches over the new gap, and its start moves on by
 *  what it grew, back onto its speaker's moved word. At a clip's END the clip's speaker goes first and
 *  their sound moves on past the cut; a clip that stretched over the gap gets its end back where it
 *  was, and one that did not is already right. Anything else is left for a look. */
export function ownEdgeAfterSpread(own: { tauId: string; edge: Edge }, before: Source, after: Source | null, d: number): { trim: EdgeTrim } | { fine: true } | { left: string } {
  const { tauId, edge } = own;
  if (!after) return { left: `the clip is gone from the composition — its ${edge} was NOT moved` };
  const grew = after.sourceEnd - after.sourceStart - (before.sourceEnd - before.sourceStart);
  if (edge === "end" && Math.abs(grew) <= 0.005) return { fine: true };
  if (Math.abs(grew - d) > 0.06 || Math.abs(after.sourceStart - before.sourceStart) > 0.005)
    return { left: `the clip did not stretch as planned — its ${edge} was NOT moved; look at it` };
  return { trim: { tauId, edge, toSrcTime: edge === "start" ? after.sourceStart + grew : after.sourceEnd - grew } };
}

export interface FollowClip extends Source { tauId: string; outStart: CompT; outEnd: CompT; text: string }
/** Each track's words, as they were before the spread. */
export type TrackWords = { name: string; words: { w: string; start: number; end: number }[] }[];
export const plainWord = (w: string): string => w.toLowerCase().replace(/[^a-z0-9']/g, "");

/** Every clip with an edge in the parted turn. Whose edge it is comes from the word at it: the clip's
 *  first (or last) word, found on one track. An edge no one track owns is left, and said so. */
export function edgesAfterSpread(
  before: readonly FollowClip[],
  after: readonly FollowClip[],
  tracks: TrackWords,
  plan: { second: string; pFirst: number; pSecond: number; d: number },
): { trim?: EdgeTrim & { by: number }; clip: FollowClip; said: string }[] {
  const { pFirst, pSecond, d, second } = plan;
  const old = new Map(before.map((c) => [c.tauId, c]));
  const owner = (c: FollowClip, edge: Edge): string | undefined => {
    const toks = c.text.split(/\s+/).map(plainWord).filter(Boolean);
    const tok = edge === "start" ? toks[0] : toks.at(-1), x = edge === "start" ? c.sourceStart : c.sourceEnd;
    const has = tracks.filter((t) => t.words.some((w) => w.w === tok && Math.abs((edge === "start" ? w.start : w.end) - x) < 0.35));
    return has.length === 1 ? has[0].name : undefined;
  };
  const out: ReturnType<typeof edgesAfterSpread> = [];
  for (const clip of after) {
    const b = old.get(clip.tauId);
    if (!b) continue;
    const say = (said: string, trim?: EdgeTrim & { by: number }): void => void out.push({ clip, said: `clip at ${formatTime(clip.outStart)}: ${said}`, trim });
    const move = (edge: Edge, by: number): EdgeTrim & { by: number } => ({ tauId: clip.tauId, edge, by, toSrcTime: (edge === "start" ? clip.sourceStart : clip.sourceEnd) + by });
    const s = `${d.toFixed(2)} s`;
    const stretched = Math.abs(clip.sourceEnd - clip.sourceStart - (b.sourceEnd - b.sourceStart) - d) < 0.01;
    const startIn = b.sourceStart >= pSecond - d - 0.05 && b.sourceStart < pFirst, endIn = b.sourceEnd > pSecond && b.sourceEnd <= pFirst + 1e-6;
    if (endIn) {
      // not stretched (it ends before the gap): if it ends on the second speaker's word, that word moved on without it
      const o = owner(b, "end");
      if (o === second) say(`end +${s}, after ${second}'s moved word`, move("end", d));
      else if (!o) say("ends in the turn, and its last word is on both tracks or neither: left alone, listen");
    } else if (stretched && !startIn) {
      if (b.sourceEnd - pFirst <= 0.3) say(`end −${s}, back to where it was`, move("end", -d));
      else say(`holds both phrases, so it plays ${s} longer`);
    }
    if (startIn) {
      const o = owner(b, "start");
      if (o === second) say(`start +${s}, onto ${second}'s moved word`, move("start", d));
      else if (!o) say("starts in the turn, and its first word is on both tracks or neither: left alone, listen");
      else if (stretched) say(`starts on ${o}'s word and runs over the gap, so it plays ${s} longer`);
    }
  }
  return out;
}
