/**
 * Rule: track-clip-unproven (assertion; document only)
 *
 * A track holds a clip that is struck through (`isBlocked`) or plays at a speed. Nobody has seen
 * what the app does with either ON A TRACK: it strikes and speeds up the clips of a composition,
 * and no document we have holds one on a track. Our two answers disagree: the track clock gives a
 * struck clip its length and divides by speed (`STRUCK_ON`, lib/coordinate-clock.ts), the port of the
 * app's roll-up does neither (`rollupInputs`, lib/resolve-formatted-words.ts). So everything after
 * such a clip may be placed wrong on the sequence: words, cuts, silences, findings.
 *
 * One finding per track, so that the first real document is noticed and the question can be
 * settled by looking at it. Never fixed.
 */

import { defineRule, type Issue } from "../types.js";
import { isSpedSegment, trackTauStarts } from "../../coordinate-clock.js";
import type { SeqT } from "../../clock-types.js";
import { formatTimeTenths } from "../../utils.js";

export interface TrackClipUnprovenPayload {
  sceneId: string;
  /** how many of the track's clips are struck, and how many play at a speed */
  struck: number;
  sped: number;
  /** the first of them, and where our clock starts it */
  tauId: string;
  seqStart: SeqT;
}

export const trackClipUnprovenRule = defineRule({
  name: "track-clip-unproven",
  description:
    "A track holds a struck-through or sped-up clip. How the app times one on a track has never been observed, and our track clock and roll-up disagree, so words and cuts after it may be misplaced. Compare the project with the app before editing it.",
  class: "assertion",
  autoFix: false, // there is nothing to repair: the document may be right and our clock wrong

  check({ doc }) {
    const issues: Issue<"track-clip-unproven">[] = [];
    for (const scene of doc.sequenceScenes ?? []) {
      const taus = scene.timeline?.superTau?.taus ?? [];
      const struck = taus.filter((t) => t.isBlocked), sped = taus.filter((t) => t.audioSegment && isSpedSegment(t.audioSegment));
      const first = taus.findIndex((t) => struck.includes(t) || sped.includes(t));
      if (first < 0) continue;
      const seqStart = trackTauStarts(taus)[first];
      const what = [struck.length ? `${struck.length} struck` : "", sped.length ? `${sped.length} sped-up` : ""].filter(Boolean).join(" and ");
      issues.push({
        rule: "track-clip-unproven",
        severity: "warn",
        message: `${what} clip(s) on this track, the first at sequence ${formatTimeTenths(seqStart)}: how the app times one there is not known, so words and cuts after it may be misplaced here`,
        location: `track "${scene.name ?? scene.id}"`,
        fixable: false,
        data: { sceneId: scene.id, struck: struck.length, sped: sped.length, tauId: taus[first].id, seqStart },
      });
    }
    return issues;
  },
});
