/**
 * gap-bridge.ts — place a cross-talk fragment by keeping the gap it lives in.
 *
 * A draft line made only of DOMINATED words (dropped from the combined
 * sequence by the cross-speaker energy dedup) can't be matched: the corpus the
 * taus slice doesn't contain it, and matching against the raw per-track words
 * annexes time the sequence gave to the other speaker (see
 * docs/coordinate-system.md "Cross-speaker dedup and replay"). But dominated
 * is not muted — the instant still plays if it's kept. The build used to cut
 * it: the fragment became a text-only clip and the source time between its
 * placed neighbours fell out (e.g. "…that it's [working]", "[it's the same]").
 *
 * So: confirm the fragment in the speaker's raw per-track words, and if it
 * sits in a short gap between its placed draft neighbours, place the fragment
 * as exactly that gap — never wider, so it can't overlap a neighbour's span.
 */

import type { RefT } from "../clock-types.js";
import type { AlignmentWord, MatchResult, SpeakerId } from "../types.js";
import { asConfidence, asSpeakerAlignment, matchEnd, passagesOf } from "../types.js";
import { isQuote, type ScriptSegment } from "../script.js";
import { formatTime } from "../utils.js";
import { matchText } from "./draft-model.js";
import { matchOf, placedAt, routeOf, type Outcomes } from "./line-outcome.js";
import { NEXT_LINE_FUZZY_THRESHOLD, passageToTimestamps } from "./match-quote.js";
import { compactRuns } from "./near-verbatim.js";

/** Longest neighbour gap a fragment may fill. Cross-talk interjections are sub-second. */
export const MAX_BRIDGE_GAP_S = 2;
/** Gaps narrower than this are a seam, not missing audio. */
export const MIN_BRIDGE_GAP_S = 0.02;
/** How far outside the gap the fragment's raw words may start/end (overlapping cross-talk). */
const SEARCH_MARGIN_S = 0.5;

export type GapBridgeResult =
  /** Fragment is in the gap: place it as [prevEnd, nextStart]. */
  | { kind: "gap"; match: MatchResult; fragment: { startTime: RefT; endTime: RefT } }
  /** Fragment is already inside the neighbours' audio — it plays, nothing to place. */
  | { kind: "covered"; fragment: { startTime: RefT; endTime: RefT } };

export function bridgeDominatedFragment(
  text: string,
  speakerRawWords: readonly AlignmentWord<RefT>[],
  prev: { startTime: RefT; endTime: RefT },
  next: { startTime: RefT; endTime: RefT },
): GapBridgeResult | null {
  const gap = next.startTime - prev.endTime;
  if (gap > MAX_BRIDGE_GAP_S) return null;

  const lo = prev.endTime - SEARCH_MARGIN_S;
  const hi = next.startTime + SEARCH_MARGIN_S;
  const slice = speakerRawWords.filter((w) => w.endTime > lo && w.startTime < hi);
  if (slice.length === 0) return null;
  const r = passageToTimestamps(text, asSpeakerAlignment(slice));
  // The fallback when only the word breaks differ ("onetoone" for "One-to-one"): inside the
  // bridge's sub-2s window the first such run is unambiguous enough.
  const compact = compactRuns(text, slice)[0];
  const found = r && r.confidence >= NEXT_LINE_FUZZY_THRESHOLD
    ? { startTime: r.startTime, endTime: r.endTime, confidence: r.confidence as number }
    : compact && { startTime: compact.startTime, endTime: compact.endTime, confidence: 1 };
  if (!found) return null;
  const fragment = { startTime: found.startTime, endTime: found.endTime };

  if (gap >= MIN_BRIDGE_GAP_S && fragment.endTime > prev.endTime && fragment.startTime < next.startTime) {
    return {
      kind: "gap",
      fragment,
      match: {
        startTime: prev.endTime,
        endTime: next.startTime,
        confidence: asConfidence(found.confidence),
      },
    };
  }
  if (fragment.startTime >= prev.startTime && fragment.endTime <= next.endTime) {
    return { kind: "covered", fragment };
  }
  return null;
}

/**
 * Try the bridge on every quote still unplaced between two placed neighbours of its recording.
 * `rawBySpeaker` is `rawWordsBySpeaker`: the tracks' own words, the dropped ones included.
 */
export function bridgeFragments(
  lines: readonly ScriptSegment[],
  from: Outcomes,
  rawBySpeaker: ReadonlyMap<SpeakerId, readonly AlignmentWord<RefT>[]>,
  say: (line: string) => void = console.log,
): Outcomes {
  const outcomes = new Map(from);
  for (let i = 1; i < lines.length - 1; i++) {
    const seg = lines[i];
    const outcome = outcomes.get(seg);
    if (outcome?.kind !== "unplaced" || !isQuote(seg)) continue;
    const { route } = outcome;
    if (!route?.speakerId) continue;
    const [prevAt, nextAt] = [outcomes.get(lines[i - 1]), outcomes.get(lines[i + 1])];
    if (routeOf(prevAt)?.mediaRefId !== route.mediaRefId || routeOf(nextAt)?.mediaRefId !== route.mediaRefId) continue;
    const [prev, next] = [matchOf(prevAt), matchOf(nextAt)];
    if (!prev || !next) continue;
    const raw = rawBySpeaker.get(route.speakerId);
    if (!raw) continue;
    // The passages either side of the fragment: the previous line's last, the next line's first.
    const before = { startTime: (passagesOf(prev).at(-1) ?? prev).startTime, endTime: matchEnd(prev) };
    const b = bridgeDominatedFragment(matchText(seg), raw, before, next);
    if (!b) continue;
    const frag = `${formatTime(b.fragment.startTime)}-${formatTime(b.fragment.endTime)}`;
    if (b.kind === "covered") {
      say(`   [COVERED] ${frag} ${seg.speaker || "narrator"}: "${seg.text.substring(0, 60)}" (dominated; plays inside its neighbours)`);
      outcomes.set(seg, { ...outcome, why: { kind: "covered" } });
      continue;
    }
    outcomes.set(seg, placedAt(b.match, "gap-bridge", route));
    say(
      `   [BRIDGE] ${formatTime(b.match.startTime)}-${formatTime(b.match.endTime)} ${seg.speaker || "narrator"}: ` +
      `"${seg.text.substring(0, 60)}" (dominated fragment ${frag}, gap kept)`,
    );
  }
  return outcomes;
}
