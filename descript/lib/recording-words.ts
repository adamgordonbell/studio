/**
 * recording-words.ts — writing a recording's words: every `setTrackWords` edit is built here.
 *
 * The edit replaces the recording's whole stored word list, and a track's `formattedWords` are
 * only the words its clips PLAY. The rest (under a silence, past the clips' ends) are in the
 * stored list and nowhere else, and a restore reads them back from it. So a write that listed
 * the played words alone would lose every silenced word for good. The builders below take
 * the track itself and put those words in, so no caller has to remember them.
 */
import type { ResolvedTrack } from "./types.js";
import type { Edit } from "./store/types.js";
import { plainOf } from "./plain.js";
import { asTrackWords, rawStandIns, type TrackWord } from "./text-layer.js";
import { formattedWordsForTrack } from "./resolve-formatted-words.js";

/** What a track says of its recording. */
type RecordingOf = Pick<ResolvedTrack, "alignment" | "formattedWords"> & Partial<Pick<ResolvedTrack, "transcript">>;

/** Which word of a recording: its text and its times to the bit, as the one document holds them. */
export const recordedWordKey = (w: { bare: string; startTime: number; endTime: number }): string => `${w.bare}|${w.startTime}|${w.endTime}`;
const key = recordedWordKey;
const byStart = (a: TrackWord, b: TrackWord) => a.startTime - b.startTime;

/** `words` in time order. A track's last played word has no separator after it; where a word the
 *  track does not play now follows, it needs one, or the Transcript is written with the two as one. */
const inOrder = (words: TrackWord[]): TrackWord[] =>
  words.sort(byStart).map((w, i) => (w.trailing === "" && i < words.length - 1 ? { ...w, trailing: " " } : w));

/**
 * The recording's words that no clip of this track plays, exactly as stored. Their text is the
 * recording's own transcript's, which the write renders again.
 */
export function unplayedWords(track: RecordingOf): TrackWord[] {
  const played = new Set(track.formattedWords.map(key));
  const alignment = plainOf(track.alignment); // not through a draft's proxies: every word is read
  const left = asTrackWords(rawStandIns(alignment)).filter((w) => !played.has(key(w)));
  if (left.length === 0) return [];
  const own = new Map(formattedWordsForTrack(plainOf(track.transcript?.timeline?.superTau?.taus ?? []), alignment).map((w) => [key(w), w]));
  return left.map((w) => own.get(key(w)) ?? w);
}

/** Every word of the track's recording, in time order: the ones its clips play, as the track
 *  spells them, and the ones they don't. */
export function recordingWords(track: RecordingOf): TrackWord[] {
  return inOrder([...track.formattedWords, ...unplayedWords(track)]);
}

/** A `setTrackWords` edit from the words a track plays (`words`, corrected, re-timed or added
 *  to). The words it does not play stay in the recording as stored. The words must be the track's
 *  own (lib/text-layer.ts); a sequence's words are put back with `patchRecordingEdit`. */
export function setTrackWordsEdit(track: ResolvedTrack, words: TrackWord[]): Edit {
  const have = new Set(words.map(key));
  const newWords = inOrder([...words, ...unplayedWords(track).filter((w) => !have.has(key(w)))]);
  return { type: "setTrackWords", trackMediaRefId: track.mediaRef.id, newWords };
}

/** A `setTrackWords` edit that replaces some of a recording's words (`patch`: by `recordedWordKey`, what
 *  stands in the word's place) and leaves every other as it is. A word two clips play is one word. */
export function patchRecordingEdit(track: ResolvedTrack, patch: ReadonlyMap<string, readonly TrackWord[]>): Edit {
  const once = new Map(recordingWords(track).map((w) => [key(w), w]));
  return { type: "setTrackWords", trackMediaRefId: track.mediaRef.id, newWords: [...once].flatMap(([k, w]) => patch.get(k) ?? [w]) };
}

/** A `setTrackWords` edit giving `track`'s recording every word of `from`'s, played there or
 *  not, each through `carry`: another project's transcription of the same audio. None of the
 *  target's own words stay (the two transcriptions would mix). */
export function carryRecordingWordsEdit(track: ResolvedTrack, from: ResolvedTrack, carry: (w: TrackWord) => TrackWord): Edit {
  return { type: "setTrackWords", trackMediaRefId: track.mediaRef.id, newWords: recordingWords(from).map(carry) };
}
