/** episode-walk-edits.ts — what a person does to a sequence, drawn at random, beside the edits of a draft and of a composition (lib/episode/walk-edits.ts). */
import { EDITS, onClip, pick, projectOf, type Step } from "../lib/episode/walk-edits.js";
import { openSeam, pushTranscript, sync } from "./episode-walk-harness.js";

/** Followed by `descript sync`, which carries the sequence's text into the transcript and the draft. */
export const SEQUENCE: Record<string, Step> = {
  ...Object.fromEntries(Object.entries<Step>(EDITS.sync).map(([name, step]): [string, Step] => [name, (ep, r) => sync(step(ep, r))])),
  "correct a word": (ep, r) => {
    const source = pick(r, ep.sources);
    const words = [...source.transcript.matchAll(/\b[a-z]{4,}\b/g)];
    if (!words.length) return ep;
    const { index, 0: word } = pick(r, words), at = index + word.length;
    try {
      return sync(pushTranscript(ep, source, `${source.transcript.slice(0, at)}s${source.transcript.slice(at)}`));
    } catch (e) {
      if (/unsupported cell/.test(String(e))) return ep; // the command refuses: the transcript has a word the tracks lack, until a spread rolls it up
      throw e;
    }
  },
  "spread a crosstalk": onClip(1, (ep, t) => {
    const interview = projectOf(ep).sequences.find((s) => s.mediaRef.id === t.audioSegment.mediaRefId);
    return interview && interview.tracks.length > 1 ? sync(openSeam(ep, t.audioSegment.offset)) : ep;
  }),
};
