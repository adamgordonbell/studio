/**
 * merge-clips.ts — two clips the tape says one after the other become one.
 *
 * In: the clips by the transcript's times, and the level of each recording. Out: the clips after the
 * joins, and each stretch between two of them that now plays, as a `bridge`. Knows nothing of tiles,
 * tracks or slides: where a surviving cut lands is place-edges.ts.
 */

import type { AssemblyDeviation } from "./assembly-verify.js";
import { isUnmarked, joinClips, playOn, type AudioClip, type BuildClip, type Unmarked } from "./build-clip.js";
import type { RecordingSound, TrackE } from "./edge-inputs.js";

/** s — the most sound between two lines' words that is played through instead of cut out. */
const BRIDGE_SPEECH = 0.5;
/** s — the same where nobody makes a sound. */
const BRIDGE_SILENCE = 1.5;

/** True if the source energy across [t0,t1] never rises above the threshold. */
function allSilent(e: TrackE, t0: number, t1: number): boolean {
  const a = Math.max(0, Math.floor(t0 * e.hz));
  const b = Math.min(e.rms.length - 1, Math.ceil(t1 * e.hz));
  for (let i = a; i <= b; i++) if (e.rms[i] >= e.threshold) return false;
  return true;
}

/** What two clips in a row are to each other. */
type Seam =
  /** The tape between them is left out. */
  | { kind: "cut" }
  /** One stretch of tape, and one clip. */
  | { kind: "one"; a: AudioClip; b: Unmarked }
  /** One stretch of tape, and two clips: a heading or an ellipsis piece starts at the second. */
  | { kind: "plays-on"; a: AudioClip; b: AudioClip };

/**
 * They are one stretch when the second goes on forward in the same recording, after a little sound
 * (BRIDGE_SPEECH) or a pause (BRIDGE_SILENCE). The gap is between their WORDS: a clip's end runs to
 * just shy of the next word of the recording, so between the clips themselves it is about 0 however
 * long the pause (two lines 50 s apart once played the 50 s). A recording with no level is all cuts.
 */
function seamOf(a: BuildClip, b: BuildClip, recordings: ReadonlyMap<string, RecordingSound>): Seam {
  if (a.kind !== "audio" || b.kind !== "audio" || a.mediaRefId !== b.mediaRefId || b.offset <= a.offset) return { kind: "cut" };
  const level = recordings.get(a.mediaRefId)?.mix;
  if (!level) return { kind: "cut" };
  const gap = b.first.onset - a.last.end;
  if (gap > BRIDGE_SPEECH && !(gap <= BRIDGE_SILENCE && allSilent(level, a.last.end, b.first.onset))) return { kind: "cut" };
  return isUnmarked(b) ? { kind: "one", a, b } : { kind: "plays-on", a, b };
}

export function mergeClips(clips: readonly BuildClip[], recordings: ReadonlyMap<string, RecordingSound>): { clips: BuildClip[]; bridged: AssemblyDeviation[] } {
  const out: BuildClip[] = [];
  const bridged: AssemblyDeviation[] = [];
  for (const next of clips) {
    const last = out.at(-1);
    const seam: Seam = last ? seamOf(last, next, recordings) : { kind: "cut" };
    if (seam.kind !== "cut") {
      const { a, b } = seam;
      const aEnd = a.offset + a.duration;
      // what is between the two now plays: said here, so the assembly check knows it is on purpose
      if (b.offset - aEnd > 0.001) bridged.push({ mediaRefId: a.mediaRefId, t0: aEnd, t1: b.offset, kind: "bridge" });
    }
    switch (seam.kind) {
      case "cut":
        out.push(next);
        break;
      case "one":
        out[out.length - 1] = joinClips(seam.a, seam.b);
        break;
      case "plays-on":
        out[out.length - 1] = playOn(seam.a, seam.b);
        out.push(seam.b);
        break;
    }
  }
  return { clips: out, bridged };
}
