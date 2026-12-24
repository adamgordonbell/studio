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
import type { AlignmentWord, ResolvedSequence, SpeakerAlignment, SpeakerId, SpeakerRoute } from "../types.js";
import { makeGapOccupancy, type GapOccupancy } from "./match-quote.js";
import { getOrMake } from "../maps.js";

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

/** By `speakerKey`: the recordings a speaker's lines are looked for in, never empty. */
export type SpeakerRoutes = ReadonlyMap<string, readonly SpeakerRoute[]>;

/**
 * The words a route's lines are matched against: the route's own alignment, filtered to its
 * speakerId, hyphens split. The one definition for the build, `pin` and `swap`. Two routes can share a
 * speakerId (one voice in two recordings); each has its own words.
 *
 * `oneSpeaker` (`--one-speaker`): a solo recording. The transcriber can still tag stray words as a phantom
 * second speaker (29 of 5,934 words in one solo video), and without them a verbatim line that has one is
 * not found, so the route keeps all of them. So does a route of the episode's unlabelled sequence (`oneVoice`):
 * its transcript is one voice's, and every word of it is a legal cut.
 */
export function routeAlignment(route: SpeakerRoute, oneSpeaker?: boolean): AlignmentWord<RefT>[] {
  const { speakerId, alignment } = route;
  return splitHyphenatedWords(speakerId && !oneSpeaker && !route.oneVoice ? alignment.filter((w) => w.speaker?.speakerId === speakerId) : alignment);
}

/**
 * Every word a speaker's tracks in a sequence have, in sequence time, INCLUDING the dominated words the
 * combined sequence dropped. Never what a line is cut from (see `routeWords`): it tells that a line was
 * said there, and the gap bridge plays the gap it is in.
 */
function rawWords(sequence: ResolvedSequence, speakerId: SpeakerId): AlignmentWord<RefT>[] {
  const said = sequence.tracks.flatMap((track) =>
    remapToSequenceTime(track.alignment, track.scene.timeline?.superTau?.taus ?? []).filter((w) => w.speaker?.speakerId === speakerId));
  return splitHyphenatedWords(said.sort((a, b) => a.startTime - b.startTime));
}

/** What a route's lines are matched against. One value per build; each answer is worked out once. */
export interface RouteWords {
  /** The words the route's lines are searched in (`routeAlignment`). */
  of(route: SpeakerRoute): SpeakerAlignment;
  /** The words the route's speaker said in its sequence, the ones it gave to somebody else too; none for a recording that is no sequence. */
  raw(route: SpeakerRoute): readonly AlignmentWord<RefT>[];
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
export function routeWords(routes: Iterable<SpeakerRoute>, sequences: readonly ResolvedSequence[] = [], oneSpeaker?: boolean): RouteWords {
  const all = [...routes];
  const wordsIn = (mediaRefId: string): AlignmentWord<RefT>[] =>
    [...new Set(all.filter((r) => r.mediaRefId === mediaRefId).map((r) => r.alignment))].flat();
  const once = <K, V>(make: (k: K) => V) => {
    const made = new Map<K, V>();
    return (k: K): V => getOrMake(made, k, () => make(k));
  };
  const of = once((route: SpeakerRoute) => asSpeakerAlignment(routeAlignment(route, oneSpeaker)));
  const raw = once(({ mediaRefId, speakerId }: SpeakerRoute): readonly AlignmentWord<RefT>[] => {
    const sequence = speakerId && sequences.find((s) => s.mediaRef.id === mediaRefId);
    return sequence ? rawWords(sequence, speakerId) : [];
  });
  const occupied = once((mediaRefId: string) => makeGapOccupancy(wordsIn(mediaRefId)));
  const occupiedByOthers = once((route: SpeakerRoute) =>
    route.speakerId ? makeGapOccupancy(wordsIn(route.mediaRefId).filter((w) => w.speaker?.speakerId !== route.speakerId)) : undefined,
  );
  return { of, raw, occupied: (route) => occupied(route.mediaRefId), occupiedByOthers };
}
