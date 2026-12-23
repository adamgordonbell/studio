/**
 * route-words.ts — the words of the tape a speaker's lines are matched against.
 *
 * In: speaker routes (speaker-route.ts) and the project's tracks. Out: word lists, hyphens split,
 * and who talks in a gap. Knows nothing of the draft or of what has been matched.
 */

import { plus } from "../clock-types.js";
import type { RefT } from "../clock-types.js";
import { remapToSequenceTime } from "../resolve-formatted-words.js";
import { asSpeakerAlignment } from "../types.js";
import type { AlignmentWord, ResolvedTrack, SpeakerAlignment, SpeakerId, SpeakerRoute } from "../types.js";
import { buildAlignmentBySpeaker } from "./match-cascade.js";
import { makeGapOccupancy, type GapOccupancy } from "./match-quote.js";

/**
 * Split hyphen-glued alignment tokens ("best-known" → "best", "known") so the
 * matching corpus tokenizes like the draft side (`splitHyphens`). Timings interpolate by character share — the parts stay
 * inside the original word's span, so time-based tau building is unaffected.
 * Cached per input array.
 */
const hyphenSplitCache = new WeakMap<readonly AlignmentWord<RefT>[], AlignmentWord<RefT>[]>();
export function splitHyphenatedWords(words: readonly AlignmentWord<RefT>[]): AlignmentWord<RefT>[] {
  const cached = hyphenSplitCache.get(words);
  if (cached) return cached;
  const out: AlignmentWord<RefT>[] = [];
  for (const w of words) {
    const parts = (w.word || "").split(/[-–—]+/).filter((p) => p.length > 0);
    if (parts.length <= 1) {
      out.push(w);
      continue;
    }
    const total = parts.reduce((n, p) => n + p.length, 0);
    const dur = w.endTime - w.startTime;
    let t = w.startTime;
    let consumed = 0;
    for (const p of parts) {
      consumed += p.length;
      const end = plus(w.startTime, dur * (consumed / total));
      out.push({ ...w, word: p, startTime: t, endTime: end });
      t = end;
    }
  }
  hyphenSplitCache.set(words, out);
  return out;
}

/**
 * The words a route's lines are matched against: the route's own alignment, filtered to its
 * speakerId (whole with `oneSpeaker`), hyphens split. The one definition for the build, `pin` and
 * `swap`. Two routes can share a speakerId (one voice in two recordings); each has its own words.
 */
export function routeAlignment(route: SpeakerRoute, oneSpeaker?: boolean): AlignmentWord<RefT>[] {
  const own = route.speakerId ? buildAlignmentBySpeaker([route], { oneSpeaker }).get(route.speakerId) : undefined;
  return splitHyphenatedWords(own ?? route.alignment);
}

/**
 * Every word of every track, remapped into sequence time and grouped by
 * speaker — INCLUDING the dominated words the combined sequence dropped.
 * Never a matching corpus (see `routeWords`); only used
 * by the gap bridge to confirm a fragment really is in the gap it fills.
 */
export function rawWordsBySpeaker(tracks: ResolvedTrack[]): Map<SpeakerId, AlignmentWord<RefT>[]> {
  const map = new Map<SpeakerId, AlignmentWord<RefT>[]>();
  for (const track of tracks) {
    const taus = track.scene.timeline?.superTau?.taus ?? [];
    for (const w of remapToSequenceTime(track.alignment, taus)) {
      const sid = w.speaker?.speakerId;
      if (!sid) continue;
      let arr = map.get(sid as SpeakerId);
      if (!arr) { arr = []; map.set(sid as SpeakerId, arr); }
      arr.push(w);
    }
  }
  for (const [sid, arr] of map) map.set(sid, splitHyphenatedWords(arr.sort((a, b) => a.startTime - b.startTime)));
  return map;
}

/** What a route's lines are matched against. One value per build; each answer is worked out once. */
export interface RouteWords {
  /** The words the route's lines are searched in (`routeAlignment`). */
  of(route: SpeakerRoute): SpeakerAlignment;
  /** Does anyone talk in a gap of the route's recording? */
  occupied(route: SpeakerRoute): GapOccupancy;
  /** Does anyone but the route's own speaker? Undefined for a route with no speaker id. */
  occupiedByOthers(route: SpeakerRoute): GapOccupancy | undefined;
}

/**
 * The words of every route of a build.
 *
 * They MUST be the word list of the layer the clips slice (the route's alignment: combined and
 * deduped when there is a combined sequence, per-track otherwise). A prior version searched the raw
 * per-track words in the combined case, so that lines made of DOMINATED words (dropped by the
 * sequence's energy dedup in cross-talk) would still match; but a span matched over dominated
 * instants takes time the sequence gave to the OTHER speaker's kept words, and the overlap
 * reconcile then trims those (e.g. a two-word tail). Such lines are draft drift: they must fail
 * loudly, not place. See docs/coordinate-system.md "Cross-speaker dedup and replay".
 *
 * Occupancy is per recording (another recording's words are at other moments) and counts every
 * speaker, so a line may span an EMPTY gap (a crosstalk-gate mute) and not another speaker's words.
 */
export function routeWords(routes: Iterable<SpeakerRoute>, oneSpeaker?: boolean): RouteWords {
  const all = [...routes];
  const wordsIn = (mediaRefId: string): AlignmentWord<RefT>[] =>
    [...new Set(all.filter((r) => r.mediaRefId === mediaRefId).map((r) => r.alignment))].flat();
  const once = <K, V>(make: (k: K) => V) => {
    const made = new Map<K, V>();
    return (k: K): V => {
      if (!made.has(k)) made.set(k, make(k));
      return made.get(k)!;
    };
  };
  const of = once((route: SpeakerRoute) => asSpeakerAlignment(routeAlignment(route, oneSpeaker)));
  const occupied = once((mediaRefId: string) => makeGapOccupancy(wordsIn(mediaRefId)));
  const occupiedByOthers = once((route: SpeakerRoute) =>
    route.speakerId ? makeGapOccupancy(wordsIn(route.mediaRefId).filter((w) => w.speaker?.speakerId !== route.speakerId)) : undefined,
  );
  return { of, occupied: (route) => occupied(route.mediaRefId), occupiedByOthers };
}
