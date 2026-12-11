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

import type { AlignmentWord, MatchResult } from "../types.js";
import { asAudioTime, asConfidence, asSpeakerAlignment } from "../types.js";
import { NEXT_LINE_FUZZY_THRESHOLD, passageToTimestamps } from "./match-quote.js";

/** Longest neighbour gap a fragment may fill. Cross-talk interjections are sub-second. */
export const MAX_BRIDGE_GAP_S = 2;
/** Gaps narrower than this are a seam, not missing audio. */
export const MIN_BRIDGE_GAP_S = 0.02;
/** How far outside the gap the fragment's raw words may start/end (overlapping cross-talk). */
const SEARCH_MARGIN_S = 0.5;

export type GapBridgeResult =
  /** Fragment is in the gap: place it as [prevEnd, nextStart]. */
  | { kind: "gap"; match: MatchResult; fragment: { startTime: number; endTime: number } }
  /** Fragment is already inside the neighbours' audio — it plays, nothing to place. */
  | { kind: "covered"; fragment: { startTime: number; endTime: number } };

export function bridgeDominatedFragment(
  text: string,
  speakerRawWords: readonly AlignmentWord[],
  prev: { startTime: number; endTime: number },
  next: { startTime: number; endTime: number },
): GapBridgeResult | null {
  const gap = next.startTime - prev.endTime;
  if (gap > MAX_BRIDGE_GAP_S) return null;

  const lo = prev.endTime - SEARCH_MARGIN_S;
  const hi = next.startTime + SEARCH_MARGIN_S;
  const slice = speakerRawWords.filter((w) => w.endTime > lo && w.startTime < hi);
  if (slice.length === 0) return null;
  const r = passageToTimestamps(text, asSpeakerAlignment(slice));
  const found = r && r.confidence >= NEXT_LINE_FUZZY_THRESHOLD
    ? { startTime: r.startTime as number, endTime: r.endTime as number, confidence: r.confidence as number }
    : findCompactRun(text, slice);
  if (!found) return null;
  const fragment = { startTime: found.startTime, endTime: found.endTime };

  if (gap >= MIN_BRIDGE_GAP_S && fragment.endTime > prev.endTime && fragment.startTime < next.startTime) {
    return {
      kind: "gap",
      fragment,
      match: {
        startTime: asAudioTime(prev.endTime),
        endTime: asAudioTime(next.startTime),
        confidence: asConfidence(found.confidence),
      },
    };
  }
  if (fragment.startTime >= prev.startTime && fragment.endTime <= next.endTime) {
    return { kind: "covered", fragment };
  }
  return null;
}

const letters = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * Fallback when tokenization differs: Descript can store a hyphenated word as
 * one glued token ("onetoone" for "One-to-one"), which the word-level matcher
 * can't line up with the draft's split words. Inside the bridge's sub-2s window
 * a letters-only comparison of a contiguous run is unambiguous enough.
 */
function findCompactRun(
  text: string,
  slice: readonly AlignmentWord[],
): { startTime: number; endTime: number; confidence: number } | null {
  const want = letters(text);
  if (!want) return null;
  for (let i = 0; i < slice.length; i++) {
    let got = "";
    for (let j = i; j < slice.length && got.length < want.length; j++) {
      got += letters(slice[j].word);
      if (got === want) return { startTime: slice[i].startTime, endTime: slice[j].endTime, confidence: 1 };
    }
  }
  return null;
}
