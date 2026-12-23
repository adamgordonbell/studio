/**
 * clip-text.ts — the text of a clip: the words its media has in the clip's span.
 *
 *   in      the words of a sequence or a recording (`mediaWords`), and a span of it or the document
 *   out     the text of a new clip (`spanText`, `buildSpecText`); the text of every clip that plays
 *           those words, in compositions, pinned layers and restorable scenes alike
 *   owns    which clips follow a change of words, and what their text becomes
 *   not     what the words are, or when they changed; what the pieces of a cut clip keep of its
 *           text (carve.ts)
 */
import { plus } from "../clock-types.js";
import type { RefT, TrackT } from "../clock-types.js";
import type { DescriptDocument, FormattedWord, ResolvedProject, Tau, Transcript } from "../types.js";
import type { TauSpec } from "./types.js";
import { holdsRecordedText } from "../coordinate-clock.js";
import { PLAYING_SCENES, documentScenes } from "../doc-scenes.js";
import { plainOf } from "../plain.js";
import { recordingWords } from "../recording-words.js";
import { asRawWords, type RefWords } from "../text-layer.js";
import { normalizeWord, pairTextWithAlignment, renderFormattedWords } from "../text/formatted-word.js";
import { sliceFormattedWords } from "../text/resolve-formatted-words.js";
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
  return recordingWords({ alignment: asRawWords(plainOf(alignment)), transcript: transcript as Transcript<TrackT> | undefined, formattedWords: [] }); // not a sequence's: its clips cite the recording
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
  const slicers = new Map<string, (start: RefT, end: RefT) => FormattedWord[]>();
  for (const { tau, taus, index } of clipsCiting(doc, (id) => words.has(id))) {
    if (!holdsRecordedText(tau)) continue;
    const { mediaRefId, offset, duration } = tau.audioSegment;
    let slice = slicers.get(mediaRefId);
    if (!slice) slicers.set(mediaRefId, (slice = wordSliceIndex(words.get(mediaRefId)!())));
    const now = tau.audioSegment.channels === "video" ? [] : slice(offset, plus(offset, duration));
    if (keeps(tau, now)) continue;
    const old = tau.text.string;
    // A clip with nothing said in it keeps its blank text (a lone space, as the app writes it).
    if (now.length === 0 && !old.trim()) continue;
    const text = now.length > 0 ? renderFormattedWords(now).trimEnd() : "\n";
    if (text === old.trimEnd()) continue;
    setClipText(taus, index, now.length > 0 ? text + (old.match(/\s*$/)![0] || " ") : text);
  }
}

/** The words in a span, written out as they are formatted; `empty` when there are none. */
export function spanText(words: FormattedWord[], offset: RefT, duration: number, empty: string): string {
  const inside = sliceFormattedWords(words, offset, duration);
  return inside.length > 0 ? renderFormattedWords(inside) : empty;
}

/** Rewrite each audio tau's text from the words whose startTime lies in its source span. */
export function renderTrackClips(taus: Tau[], words: FormattedWord[]): void {
  for (const tau of taus) {
    // Only a clip of the recording carries alignment words (a struck one too: its text is kept
    // true). A silence spacer (usually offset 0) left in would scoop up every word in [0, duration].
    if (!holdsRecordedText(tau)) continue;
    const seg = tau.audioSegment;
    // Assign words by the SAME 50%-occupancy rule the read path uses
    // (formattedWordsForTrack → sliceFormattedWords), so write and read agree and no
    // boundary-straddling word is dropped on rollup. The old raw startTime-containment
    // filter disagreed with the read path and silently lost words on split/spacered tracks.
    const inTau = sliceFormattedWords(words, seg.offset, seg.duration);
    // A clip no word falls in has nothing to render: its text (a lone space, as the app writes
    // it) stays rather than becoming "".
    if (inTau.length === 0 && !(tau.text?.string ?? "").trim()) continue;
    tau.text = { ...tau.text, string: renderFormattedWords(inTau) };
  }
}

/**
 * The text addComposition gives an audio tau spec (the build's clips): the spec's own text, or its
 * formatted words rendered, then the paragraph rule (`continuesAsParagraph` drops the trailing
 * "\n", a paragraph-ending clip gets one) and `prependText`. Exported so a clip spliced into an
 * existing comp from a build plan (`descript swap`) carries exactly the text a rebuild would.
 */
export function buildSpecText(project: ResolvedProject, spec: TauSpec): string {
  // Derive text from formatted words when not provided by the caller.
  // sliceFormattedWords + renderFormattedWords produces properly formatted text
  // that matches the underlying alignment (no drift).
  const words = spec.mediaRefId ? mediaWords(project, spec.mediaRefId) : [];
  let text: string;
  if (spec.text) {
    text = spec.text;
    warnOfOtherWords(text, words, spec.offset!, spec.duration!);
  } else if (words.length > 0) {
    text = spanText(words, spec.offset!, spec.duration!, "\n");
  } else {
    throw new Error("addComposition: audio tau spec must include text or have formatted words");
  }

  if (spec.continuesAsParagraph && text.endsWith("\n")) {
    text = text.slice(0, -1);
  } else if (!spec.continuesAsParagraph && !text.endsWith("\n")) {
    // Paragraph-ending tau whose derived text lost its trailing newline:
    // the speaker-change `\n` in the formatted words sits on a word that was
    // cut from the draft (e.g. the host's kept line ends before the cut tail that
    // carried the boundary). Without it, a following different-speaker tau
    // renders inside the same block. Force the break the draft segment implies.
    text = text.replace(/[ \t]+$/, "") + "\n";
  }
  if (spec.prependText) {
    text = spec.prependText + text;
  }
  return text;
}

/**
 * Validate that provided text matches pre-computed formattedWords in the time range.
 * Warns but doesn't throw on mismatch.
 */
export function warnOfOtherWords(text: string, words: readonly FormattedWord[], offset: RefT, duration: number): void {
  const sliced = sliceFormattedWords(words as FormattedWord[], offset, duration);
  const alignNorms = sliced.map((w) => normalizeWord(w.bare)).filter(Boolean);

  // Extract text words and normalize
  const tokenRe = /\S+/g;
  const textTokens: string[] = [];
  let m;
  while ((m = tokenRe.exec(text)) !== null) {
    const norm = normalizeWord(m[0]);
    if (norm) textTokens.push(norm);
  }

  // Compare — warn but don't throw, since resolved alignment can differ
  // between sessions (e.g., after track edits change the active word set)
  if (textTokens.length !== alignNorms.length) {
    console.warn(
      `Text validation warning: text has ${textTokens.length} words but alignment has ${alignNorms.length} words in range [${offset}, ${offset + duration}]` +
      `\n  text: ${textTokens.slice(0, 8).join(" ")}${textTokens.length > 8 ? "…" : ""}` +
      `\n  align: ${alignNorms.slice(0, 8).join(" ")}${alignNorms.length > 8 ? "…" : ""}`,
    );
    return;
  }

  for (let i = 0; i < textTokens.length; i++) {
    if (textTokens[i] !== alignNorms[i]) {
      console.warn(
        `Text validation warning: word ${i} mismatch: text="${textTokens[i]}" vs alignment="${alignNorms[i]}"`,
      );
      return;
    }
  }
}
