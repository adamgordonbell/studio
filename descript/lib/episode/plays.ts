/**
 * lib/episode/plays.ts — what a composition plays, as one stream of words in playing order.
 *
 * A clip of a source plays a run of the tape's words. Every other clip that has words is `apart`,
 * and says why. Nothing is skipped without a word: a clip's words are in one list or the other.
 */

import { isActiveAudioTau } from "../coordinate-clock.js";
import type { ResolvedProject, Tau } from "../types.js";
import { wordKeys } from "../word-key.js";
import { wordsIn, type Tape } from "./tape.js";

/**
 * Why a clip's words are not the tape's:
 *   text        it has no audio: a line waiting for its tape
 *   struck      it is skipped on playback
 *   recording   it plays a source's recording directly, not through the sequence
 *   no source   it plays something else: an AI voice's patch, a recording added by hand
 */
export type ApartWhy = "text" | "struck" | "recording" | "no source";

export interface Apart {
  why: ApartWhy;
  tau: string;
  /** its text, runs of white space as one */
  text: string;
  /** the voice it is set to, lower case, when it has one */
  voice?: string;
}

/** Is it heard? The rest is in the composition as text only. */
export const isHeard = (a: Apart): boolean => a.why === "recording" || a.why === "no source";

/** One clip: the tape words it plays, or what it is instead. */
export type Played = { tau: string; toks: number[] } | Apart;

export const isApart = (p: Played): p is Apart => "why" in p;

export function playsOf(project: ResolvedProject, taus: readonly Tau[], tape: Tape): Played[] {
  const tracks = new Set<string>(tape.sources.flatMap((s) => s.seq?.tracks.map((t) => t.mediaRef.id) ?? []));
  const out: Played[] = [];
  for (const tau of taus) {
    const text = (tau.text?.string ?? "").replace(/\s+/g, " ").trim();
    const source = isActiveAudioTau(tau) ? tape.sources.find((s) => s.seq?.mediaRef.id === tau.audioSegment.mediaRefId) : undefined;
    if (source && isActiveAudioTau(tau)) {
      const { offset, duration } = tau.audioSegment;
      out.push({ tau: tau.id, toks: wordsIn(tape, source, offset, offset + duration) });
      continue;
    }
    if (!wordKeys(text).length) continue;
    const why: ApartWhy = isActiveAudioTau(tau) ? (tracks.has(tau.audioSegment.mediaRefId) ? "recording" : "no source") : tau.isBlocked ? "struck" : "text";
    const voice = project.voiceMap.byId.get(tau.defaultSpeaker?.speakerId ?? "")?.toLowerCase();
    out.push({ why, tau: tau.id, text, ...(voice ? { voice } : {}) });
  }
  return out;
}

/** The tape words a composition plays, in order, without the clips apart from it. */
export const tapePlayed = (project: ResolvedProject, taus: readonly Tau[], tape: Tape): number[] => playsOf(project, taus, tape).flatMap((p) => (isApart(p) ? [] : p.toks));
