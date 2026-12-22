/**
 * clip-text.ts — the text of a clip: the words its media has in the clip's span.
 *
 *   in      the document, and the words of a sequence or a recording (`mediaWords`)
 *   out     the text of every clip that plays it, in compositions, pinned layers and restorable
 *           scenes alike
 *   owns    which clips follow a change of words, and what their text becomes
 *   not     what the words are, or when they changed
 */
import type { DescriptDocument, FormattedWord, ResolvedProject, Tau } from "../types.js";
import { holdsRecordedText } from "../coordinate-clock.js";
import { PLAYING_SCENES, documentScenes } from "../doc-scenes.js";
import { plainOf } from "../plain.js";
import { recordingWords } from "../recording-words.js";
import { asRawWords, type RefWords } from "../text-layer.js";
import { pairTextWithAlignment, renderFormattedWords } from "../text/formatted-word.js";
import { wordSliceIndex } from "../word-slice.js";

type MediaClip = Tau & { audioSegment: NonNullable<Tau["audioSegment"]> & { mediaRefId: string } };

/** Every clip that plays a sequence or recording `cites` names, with its place in its scene. */
export function* clipsCiting(doc: DescriptDocument, cites: (mediaRefId: string) => boolean): Generator<{ tau: MediaClip; taus: Tau[]; index: number }> {
  for (const { taus } of documentScenes(doc, PLAYING_SCENES)) {
    for (let index = 0; index < taus.length; index++) {
      const id = taus[index].audioSegment?.mediaRefId;
      if (id && cites(id)) yield { tau: taus[index] as MediaClip, taus, index };
    }
  }
}

/** Write a clip's text, the clip object a new one. */
export function setClipText(taus: Tau[], index: number, string: string): void {
  taus[index] = { ...taus[index], text: { ...taus[index].text, string } };
}

/** Does a clip's text pair word for word with these words? */
export function pairsWith(text: string, words: readonly FormattedWord[]): boolean {
  try {
    pairTextWithAlignment(text, words.map((w) => ({ word: w.bare, startTime: w.startTime, endTime: w.endTime })));
    return true;
  } catch {
    return false;
  }
}

/**
 * The words a composition's or a layer's clip of this sequence or recording is written from: the
 * sequence's, or every word of the recording. A recording that is no track's has its own
 * transcript's.
 */
export function mediaWords(project: ResolvedProject, mediaRefId: string): RefWords {
  const known = project.sequenceWordsById.get(mediaRefId);
  if (known) return known;
  const alignment = project.mediaRefById.get(mediaRefId)?.voiceover?.metadata?.alignment;
  if (!alignment) return [];
  const transcript = (project.doc.transcripts ?? []).find((t) => t.transcriptVoiceoverRefId === mediaRefId);
  return recordingWords({ alignment: asRawWords(plainOf(alignment)), transcript, formattedWords: [] });
}

/**
 * Give every clip that plays one of these refs the text of the words it now has, its own ending
 * (a paragraph break, a space) kept. A struck clip's text is kept true too. `keeps` says a clip's
 * own text still does, whatever its formatting.
 */
export function refreshClips(
  doc: DescriptDocument,
  words: ReadonlyMap<string, () => FormattedWord[]>,
  keeps: (tau: MediaClip, now: FormattedWord[]) => boolean = () => false,
): void {
  // Every clip slices the same few word lists: through one index each, not a scan per clip.
  const slicers = new Map<string, (start: number, end: number) => FormattedWord[]>();
  for (const { tau, taus, index } of clipsCiting(doc, (id) => words.has(id))) {
    if (!holdsRecordedText(tau)) continue;
    const { mediaRefId, offset, duration } = tau.audioSegment;
    let slice = slicers.get(mediaRefId);
    if (!slice) slicers.set(mediaRefId, (slice = wordSliceIndex(words.get(mediaRefId)!())));
    const now = tau.audioSegment.channels === "video" ? [] : slice(offset, offset + duration);
    if (keeps(tau, now)) continue;
    const old = tau.text.string;
    // A clip with nothing said in it keeps its blank text (a lone space, as the app writes it).
    if (now.length === 0 && !old.trim()) continue;
    const text = now.length > 0 ? renderFormattedWords(now).trimEnd() : "\n";
    if (text === old.trimEnd()) continue;
    setClipText(taus, index, now.length > 0 ? text + (old.match(/\s*$/)![0] || " ") : text);
  }
}
