/**
 * Rule: alignment-word-overlong
 *
 * STT-produced alignment data sometimes contains words with grossly inflated
 * endTimes (a single word spanning tens of seconds across what is actually a
 * pause or cross-talk gap). When the build pipeline matches a passage whose
 * last word is one of these, the resulting composition tau inherits the bogus
 * endTime and plays minutes of audio while showing only a few words of text.
 *
 * One finding per stored word, with every composition clip that ends on it and plays on past where it
 * can really end (`plays`). A word is stored in each recording that has it, a sequence's combined one
 * too, and each copy is mended by itself.
 *
 * Fix is applied automatically by the clamp in `resolveProject` — saving the
 * project after load persists the cleaned alignment. A word that a clip would lose or gain by
 * it is left alone (lib/load-heals.ts), and stays reported, not as fixable, until that clip is changed.
 * The clips are not shortened: that would throw away recorded audio. What a clip plays past its
 * words is tau-suspect-gap's to report, once the word is mended.
 */

import { clampedEnd, endRepairs, MAX_WORD_DURATION } from "../../load-heals.js";
import { asRef, playedLen, type PlayDur, type RefT } from "../../clock-types.js";
import { renderedDuration } from "../../coordinate-clock.js";
import { formatTimeTenths } from "../../utils.js";
import { defineRule, type Issue } from "../types.js";

/** s — a clip may play this much past its last word before that is worth saying. */
const SLACK = 0.55;

/** A clip that plays on past the word, its last. */
interface PlaysPast {
  tauId: string;
  comp: string;
  /** how long the clip plays, and how much of that is past where the word can end */
  plays: PlayDur;
  past: PlayDur;
}

export interface AlignmentWordOverlongPayload {
  word: string;
  /** as stored, in the recording */
  start: RefT;
  end: RefT;
  /** the clamp leaves it: a clip would lose or gain the word */
  kept: boolean;
  plays: PlaysPast[];
}

export const alignmentWordOverlongRule = defineRule({
  name: "alignment-word-overlong",
  description: "STT alignment word with duration exceeding 2.0s — a word cannot span this much speech, so the inflated endTime is always bad data from a recognizer that failed to terminate cleanly across a pause or cross-talk. Names the composition clips that play on past it.",

  check({ doc, whole, comps }) {
    const issues: Issue<"alignment-word-overlong">[] = [];
    // what a load of the whole project mends: a clip of any composition can hold a word as it is
    let mended: ReturnType<typeof endRepairs> | undefined;

    for (const [r, ref] of (doc.mediaLibrary?.mediaRefs ?? []).entries()) {
      const alignment = ref.voiceover?.metadata?.alignment ?? [];
      for (const [i, w] of alignment.entries()) {
        const lasts = w.endTime - w.startTime;
        if (lasts <= MAX_WORD_DURATION) continue;
        const kept = !(mended ??= endRepairs(whole)).get(r)?.has(i);
        const next = alignment[i + 1]?.startTime ?? Infinity;
        const plays = comps.flatMap((comp) => comp.heard.flatMap(({ tau, a }): PlaysPast[] => {
          const end = a.offset + a.duration;
          const past = end - clampedEnd(w);
          const isLast = a.mediaRefId === ref.id && w.startTime >= a.offset && w.startTime < end && next >= end;
          return isLast && past > SLACK ? [{ tauId: tau.id, comp: comp.name, plays: renderedDuration(a), past: playedLen(past, a.speed) }] : [];
        }));
        const heard = plays.map((p) => `a clip of "${p.comp}" plays ${p.past.toFixed(1)}s past it`);
        issues.push({
          rule: "alignment-word-overlong",
          severity: "warn",
          message: [
            `“${w.word}” at ${formatTimeTenths(w.startTime)} of the recording is stored as ${lasts.toFixed(1)}s long, more than a word can be`,
            ...heard,
            ...(kept ? ["kept as stored: shorter, a clip would lose or gain the word"] : []),
          ].join("; "),
          subject: { is: "recording", id: ref.id },
          which: `word ${i}`,
          fixable: !kept,
          data: { word: w.word, start: asRef(w.startTime), end: asRef(w.endTime), kept, plays },
        });
      }
    }
    return issues;
  },
});
