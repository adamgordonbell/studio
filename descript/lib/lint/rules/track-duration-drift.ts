/**
 * Rule: track-duration-drift (pure geometry, no audio)
 *
 * INVARIANT: a track clip's duration is never a hair UNDER a tenth of a second.
 *
 * The APP's roll-up lays each track clip's energy out in whole tenths
 * (`Math.trunc(duration * 10)`; docs/app-rollup.md "Energy"). A clip of 37.6 s has 376
 * samples. The same clip written as 37.599999999999994, which is what `end - offset` gives
 * when an edit splits a clip and joins it again, has 375, and every later energy value on
 * that track sits 0.1 s ahead of its words the next time the app re-rolls the text. The merge
 * then compares loudness from the wrong moment and keeps different words: on a 28,000-word
 * sequence, 98 such clips moved 289 words in and out of the sequence text, with nothing else
 * about the tracks changed. (Our own roll-up places energy at its true time and does not
 * care; the drift also means the clip is not the one it was, which the undo self-check sees.)
 *
 * A duration that is exactly a tenth never truncates low, and a duration cut at a word
 * boundary lands within a millionth under a tenth about once in 100,000 clips. So a clip in
 * that band is arithmetic drift, not a cut.
 *
 * WARN. No auto-fix here: the right duration is the one the clip had, and this rule cannot
 * know it. Edits that re-join a clip restore the recorded duration (AppliedLane.host).
 */

import { defineRule, type Issue } from "../types.js";
import { clipSubject } from "../subject.js";

export interface TrackDurationDriftPayload {
  tauId: string;
  duration: number;
  /** The tenth it sits just under (seconds). */
  nearest: number;
}

/** `d` is within a millionth of a second UNDER a whole tenth. */
export const driftsUnderGrid = (d: number): boolean => {
  const x = d * 10;
  const up = Math.round(x) - x;
  return up > 0 && up <= 1e-5;
};

export const trackDurationDriftRule = defineRule({
  name: "track-duration-drift",
  description:
    "A track clip's duration sits a hair under a tenth of a second (float drift from an edit that split and re-joined it). The app's roll-up truncates clip durations to tenths, so when it re-rolls the text the track's energy runs 0.1 s ahead of its words from that clip on and the sequence text is merged from the wrong loudness.",
  docReads: "sequences", // reads no composition (lint/reuse.ts)

  check({ doc }) {
    const issues: Issue<"track-duration-drift">[] = [];
    for (const scene of doc.sequenceScenes ?? []) {
      const taus = scene.timeline?.superTau?.taus ?? [];
      for (let i = 0; i < taus.length; i++) {
        const d = taus[i].audioSegment?.duration;
        if (d == null || !driftsUnderGrid(d)) continue;
        const nearest = Math.round(d * 10) / 10;
        issues.push({
          rule: "track-duration-drift",
          severity: "warn",
          message: `track scene "${scene.name ?? scene.id}" clip ${i}: duration ${d} is a hair under ${nearest} — the app's roll-up gives it one energy sample too few, and the rest of the track runs 0.1 s ahead there`,
          subject: clipSubject(taus[i].id, { is: "track", id: scene.id }),
          fixable: false,
          data: { tauId: taus[i].id, duration: d, nearest },
        });
      }
    }
    return issues;
  },
});
