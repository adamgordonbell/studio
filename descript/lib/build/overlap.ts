/**
 * overlap.ts — what to do about two lines placed on the same stretch of tape.
 *
 * `reconcileOverlaps` takes spans (speaker, recording, place in the draft) and says which to drop,
 * trim or flag; `resolveOverlaps` does that to the lines' outcomes. Knows nothing of how a line was
 * matched, or of clips.
 */

import type { SpeakerKey } from "../id-types.js";
import { speakerKey, type ScriptSegment } from "../script.js";
import { asAudioTime, passagesOf, withFirstPassage, type SpeakerRoute } from "../types.js";
import { wordsInSpan } from "../word-slice.js";
import type { Outcomes, Placed } from "./line-outcome.js";

export interface OverlapInterval {
  id: string;
  startTime: number;
  endTime: number;
  /** Whose line it is; the same key is the same speaker, however the draft spells the name. */
  speaker: SpeakerKey;
  /** The recording (mediaRef id) the times are in; times in two recordings never overlap. */
  recording?: string;
  /** Position in composition (segment) order. When set on both intervals of a
   * pair, overlaps more than REPLAY_DISTANCE apart are treated as intentional
   * replays (a draft callback re-using earlier audio) and left alone. */
  order?: number;
  /** Is any word of the line still said from this time on? Without it, a line that ends later has some. */
  saysAfter?: (time: number) => boolean;
  /** One passage of a line that plays several: the line's id, and which of them this is. */
  passage?: { line: string; at: number };
}

/** Comp-order distance beyond which a source-time overlap is a REPLAY, not a
 * double-play. Interjections/echoes are always local; a draft that re-quotes
 * earlier audio hundreds of segments later means it (observed: the finale re-reads
 * the opening claim — the old global reconcile trimmed the callback). */
export const REPLAY_DISTANCE = 10;

export type OverlapAction =
  | { kind: "drop"; id: string; reason: "cross-talk-nested" }
  | { kind: "trim"; id: string; newStart: number; reason: "cross-talk-partial" | "same-speaker-partial" }
  | { kind: "flag"; idA: string; idB: string; reason: "same-speaker-nested" }
  /** A line of several passages, one of which also plays in another line. Never dropped or cut short: the
   *  rest of it plays nowhere else, and which of the two should give way is for a person to say. */
  | { kind: "flag-passage"; line: string; at: number; over: string };

export interface OverlapReconcileResult {
  actions: OverlapAction[];
  stats: { droppedNested: number; trimmedPartial: number; flaggedSameSpeaker: number; flaggedPassages: number };
}

/**
 * Step B: post-match cleanup pass that resolves overlapping match ranges.
 *
 * Compositions are 1D timelines: when two matched taus reference overlapping
 * audio ranges, the overlap REPLAYS in the comp output (each tau plays its own
 * slice of the combined audio mix in sequence). That's true regardless of
 * whether the two segments are same-speaker (script split mid-thought, draft
 * echo) or cross-talk (different speakers talking simultaneously) — both
 * produce double-played audio. So both need reconciliation, with different
 * rules:
 *
 *   - Cross-talk nested:    drop the inner. The shorter speaker's audio is
 *                           already in the outer's audio mix; their voice is
 *                           still heard, just not given a separate tau.
 *   - Cross-talk partial:   trim the later segment's start to the earlier's
 *                           end. Earlier (sorted) is the dominant turn-holder;
 *                           later's overlap region was already mixed in.
 *   - Same-speaker partial: trim the later segment's start. Boundary slop on
 *                           a continuous turn split mid-phrase in the draft.
 *   - Same-speaker nested:  FLAG only (don't auto-resolve). Likely an echo —
 *                           draft asks for the same words twice but tape only
 *                           has them once. Surface for human decision.
 *   - A line of several passages: FLAG only, for any overlap of a later passage and
 *                           for a first one nested in another turn.
 *
 * Pure function over a list of intervals; caller applies actions to its own
 * data structures.
 */
export function reconcileOverlaps(intervals: OverlapInterval[]): OverlapReconcileResult {
  // Sort by startTime ascending; tiebreak by endTime descending so when starts
  // are equal the longer segment comes first (and is treated as the container).
  // Tag with a working `dropped` flag so chained reasoning stays correct.
  const byStart = (a: OverlapInterval, b: OverlapInterval) => a.startTime - b.startTime || b.endTime - a.endTime;
  const items = intervals.map((it) => ({ ...it, dropped: false })).sort(byStart);

  const actions: OverlapAction[] = [];
  const stats = { droppedNested: 0, trimmedPartial: 0, flaggedSameSpeaker: 0, flaggedPassages: 0 };
  const flagged = new Set<string>();
  const flagPassage = (it: OverlapInterval, over: OverlapInterval) => {
    if (!it.passage || flagged.has(it.passage.line)) return;
    flagged.add(it.passage.line);
    actions.push({ kind: "flag-passage", ...it.passage, over: over.passage?.line ?? over.id });
    stats.flaggedPassages++;
  };

  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    if (a.dropped) continue;

    for (let j = i + 1; j < items.length; j++) {
      const b = items[j];
      if (b.dropped) continue;
      if (b.startTime >= a.endTime) break; // sorted: no further overlap with a
      if (a.recording !== b.recording) continue;

      if (
        a.order !== undefined &&
        b.order !== undefined &&
        Math.abs(a.order - b.order) > REPLAY_DISTANCE
      ) {
        continue; // intentional replay — comp-distant taus may share source audio
      }

      if (a.passage && a.passage.line === b.passage?.line) continue; // one line, as its passages were found
      const later = [a, b].filter((it) => it.passage && it.passage.at > 0);
      if (later.length > 0) {
        for (const it of later) flagPassage(it, it === a ? b : a);
        continue;
      }

      const sameSpeaker = a.speaker === b.speaker;
      // sorted ⇒ a.start <= b.start. What sticks out without a word in it is no line: cut to that, it would
      // be a clip of a few hundredths of a second.
      const aContainsB = a.endTime >= b.endTime || b.saysAfter?.(a.endTime) === false;

      if (aContainsB) {
        if (b.passage) {
          flagPassage(b, a);
        } else if (sameSpeaker) {
          actions.push({ kind: "flag", idA: a.id, idB: b.id, reason: "same-speaker-nested" });
          stats.flaggedSameSpeaker++;
        } else {
          actions.push({ kind: "drop", id: b.id, reason: "cross-talk-nested" });
          b.dropped = true;
          stats.droppedNested++;
        }
      } else {
        // Partial overlap: b starts before a ends, b ends after a ends.
        const reason = sameSpeaker ? "same-speaker-partial" : "cross-talk-partial";
        actions.push({ kind: "trim", id: b.id, newStart: a.endTime, reason });
        b.startTime = a.endTime;
        stats.trimmedPartial++;
      }
    }
    // a trimmed one starts later than it did, perhaps after some it stood before
    items.splice(i + 1, items.length, ...items.slice(i + 1).sort(byStart));
  }

  return { actions, stats };
}

/** The route's words that are its speaker's: a combined sequence's alignment has everyone's. */
const ownWords = ({ alignment, speakerId }: SpeakerRoute) => (speakerId ? alignment.filter((w) => w.speaker?.speakerId === speakerId) : alignment);

/**
 * Run the rules over every placed line and return the outcomes they make: a dropped line keeps what
 * it was, a trimmed one gets a later start, a flagged one is marked. `say`: where what it did is said.
 */
export function resolveOverlaps(before: Outcomes, say: (line: string) => void = console.log): { outcomes: Outcomes; stats: OverlapReconcileResult["stats"] } {
  const outcomes = new Map(before); // read as it fills: a line can be trimmed and flagged
  const placed: { seg: ScriptSegment; at: Placed }[] = [];
  for (const [seg, at] of outcomes) if (at.kind === "placed") placed.push({ seg, at });
  const { actions, stats } = reconcileOverlaps(
    placed.flatMap(({ seg, at }, order) => {
      const passages = passagesOf(at.match);
      const line = String(order);
      return passages.map(({ startTime, endTime }, k) => ({
        id: k === 0 ? line : `${line}.${k}`,
        startTime,
        endTime,
        speaker: speakerKey(seg),
        recording: at.route.mediaRefId,
        order,
        saysAfter: (time: number) => wordsInSpan(ownWords(at.route), asAudioTime(time), endTime).length > 0,
        ...(passages.length > 1 && { passage: { line, at: k } }),
      }));
    }),
  );
  const nameOf = (seg: ScriptSegment) => seg.speaker || "narrator";
  const flags: string[] = [];
  const drops: string[] = [];
  for (const action of actions) {
    if (action.kind === "flag-passage") {
      const [{ seg }, over] = [placed[Number(action.line)], placed[Number(action.over)].seg];
      flags.push(`     [FLAG ${nameOf(seg)}/${nameOf(over)}] passage ${action.at + 1} of "${seg.text.substring(0, 50)}…" also plays in "${over.text.substring(0, 50)}…": left whole`);
      const at = outcomes.get(seg);
      if (at?.kind === "placed") outcomes.set(seg, { ...at, nested: true });
      continue;
    }
    if (action.kind === "flag") {
      const [a, b] = [placed[Number(action.idA)].seg, placed[Number(action.idB)].seg];
      flags.push(`     [FLAG ${nameOf(a)}/${nameOf(b)}] "${a.text.substring(0, 50)}…" ⊃ "${b.text.substring(0, 50)}…"`);
      const at = outcomes.get(b);
      if (at?.kind === "placed") outcomes.set(b, { ...at, nested: true });
      continue;
    }
    const { seg } = placed[Number(action.id)];
    const at = outcomes.get(seg);
    if (action.kind === "drop") {
      drops.push(`     [DROP ${nameOf(seg)}] "${seg.text.substring(0, 80)}" — nested inside other speaker; audio lives in their tau`);
      if (at?.kind === "placed") outcomes.set(seg, { kind: "dropped-nested", was: at });
    } else if (at?.kind === "placed") {
      // A new match, not this one changed: a --cascade-debug trace holds it, as the step found it.
      outcomes.set(seg, { ...at, match: withFirstPassage(at.match, { startTime: asAudioTime(action.newStart) }) });
    }
  }
  if (actions.length > 0) {
    say(
      `   [RECONCILE] dropped ${stats.droppedNested} cross-talk-nested, ` +
      `trimmed ${stats.trimmedPartial} partial, flagged ${stats.flaggedSameSpeaker} same-speaker-nested` +
      (stats.flaggedPassages > 0 ? `, ${stats.flaggedPassages} with a passage of another line` : ""),
    );
    for (const line of [...flags, ...drops]) say(line);
  }
  return { outcomes, stats };
}
