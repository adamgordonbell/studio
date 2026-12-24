/**
 * find-copies.ts — every place on the tape that says a line. It chooses none: that is choose-places.ts.
 *
 * In: a line's text, its speaker's route and words. Out: the copies, in time order, each with how it was
 * found (`MatchPath`) and what may be made of it:
 *
 * - Word for word, or the same letters with other word breaks in a line of `PLACE_MIN_WORDS`: as good as any.
 * - Word for word, with the other speaker's turn or a long silence somewhere among the words, when it is said
 *   nowhere in one go: a passage each side, and what is between them does not play.
 * - With a word misheard or a few extra ones: `loose`.
 * - Other than word for word in a shorter line: `onlyNear`, too few words to be found by themselves.
 * - Among the words the sequence gave to another speaker (`dropped`): `loose` and `onlyNear`. There is nothing
 *   to cut there, so such a line is played as the gap it is in (gap-bridge.ts) or not at all, but it is known
 *   to be there and is not looked for further off.
 *
 * A line is looked for once per list of words, however often its draft is placed.
 */

import type { RefT } from "../clock-types.js";
import { getOrMake } from "../maps.js";
import { matchEnd, type AlignmentWord, type MatchResult, type SpeakerRoute } from "../types.js";
import type { Copy } from "./choose-places.js";
import type { MatchPath } from "./match-quote.js";
import { brokenPlaces, compactRuns, exactPlaces, placesByWay, PLACE_MIN_WORDS } from "./near-verbatim.js";
import type { RouteWords } from "./route-words.js";

export interface LineCopy extends Copy {
  match: MatchResult;
  path: MatchPath;
  route: SpeakerRoute;
  /** In words the sequence dropped. */
  dropped?: true;
}

export const wordCount = (text: string): number => text.split(/\s+/).filter(Boolean).length;

type Found = Omit<LineCopy, "ref" | "route">;
const kept = new WeakMap<readonly AlignmentWord<RefT>[], Map<string, readonly Found[]>>();

const found = (match: MatchResult, path: MatchPath, more: Partial<Found> = {}): Found => ({ start: match.startTime, end: matchEnd(match), match, path, ...more });

export function copiesOf(text: string, route: SpeakerRoute, words: RouteWords): LineCopy[] {
  const said = words.of(route);
  const all = getOrMake(getOrMake(kept, said, () => new Map<string, readonly Found[]>()), text, () => {
    const occupied = words.occupied(route), short = wordCount(text) < PLACE_MIN_WORDS;
    const whole = placesByWay(text, said, occupied).map(({ match, way }) => {
      if (way === "exact") return found(match, way);
      return found(match, way, { ...(short || way !== "glued-words" ? { loose: true } : {}), ...(short ? { onlyNear: true } : {}) });
    });
    const heard = whole.length ? whole : brokenPlaces(text, said, occupied).map((match) => found(match, "exact"));
    const raw = words.raw(route);
    const under = [...exactPlaces(text, raw), ...compactRuns(text, raw)].filter((m) => !heard.some((h) => h.start < m.endTime && h.end > m.startTime));
    return [...heard, ...under.map((m) => found(m, "gap-bridge", { loose: true, onlyNear: true, dropped: true }))];
  });
  return all.map((f) => ({ ...f, ref: route.mediaRefId, route }));
}
