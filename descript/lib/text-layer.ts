/**
 * text-layer.ts — which layer a word's TEXT belongs to, as a type (docs/document-format.md →
 * "Words carry their layer"). The text analogue of clock-types.ts.
 *
 * FormattedWord<C> already says which clock a word's times are on. It does not say whose text
 * (`formatted`, `trailing`) the word carries, and the layers differ:
 *
 *   RawWord     a recording's own alignment word (layer 1): STT output, no text formatting.
 *   TrackWord   a track clip's text paired with the recording's alignment. `trailing` is the
 *               track's own spacing — a "\n" is a break the track text has (or the clip's end).
 *   SeqWord     the sequence's combined text: the stored combined transcript paired with the
 *               combined alignment, or a roll-up of the tracks. Its "\n" includes the
 *               speaker-change breaks the roll-up writes; those belong to this layer only.
 *   CompWord    a composition clip's own text paired with the words its media ref serves
 *               (RefWords: sequence or track words), on the clip's clock (layer 4).
 *
 * Track words moved onto the sequence clock (remapToSequenceTime) are still track words:
 * TrackWord<SeqT>. Same clock as a SeqWord, different text — the pair the clock brand alone
 * cannot tell apart.
 *
 * The brand is a required phantom property: a TrackWord is never a SeqWord, and a bare
 * FormattedWord becomes either only through a mint below. Both are assignable to plain
 * FormattedWord, so code that only reads bare words, times or speakers stays untyped.
 *
 * Crossing between the layers goes through the named converters, never a cast:
 *   track → sequence  the roll-up: formattedWordsForSequence / sequenceRollup
 *                     (lib/resolve-formatted-words.ts)
 *   sequence → track  pickedWords (lib/resolve-formatted-words.ts): the track word each one is
 *   ref → composition compClipWords / formattedWordsForComposition (lib/comp-words.ts)
 * Raw words become track words only by pairing (formattedWordsForTrack, over
 * pairTextWithAlignment), or — where a clip's text does not pair — as named stand-ins
 * (rawStandIns). Track words go back to raw words only through trackWordsToRaw (setTrackWords).
 * Where a composition clip's text does not pair, its ref's words stand in: refWordsStandIn.
 * Words are first branded where the document is read (asRawWords, resolve-project.ts and
 * store/clip-text.ts) and where they are first paired: formattedWordsForTrack,
 * sequenceWordsFromStored and trackClipWords (one track clip re-paired against its track's
 * words; trackClipWordsOrSlice falls back to the track's own words for the span), all in
 * resolve-formatted-words.ts, and compClipWords (comp-words.ts).
 * Code that handles both kinds of timeline (the carve in store/carve.ts, anchor re-placement
 * in store/anchors.ts) is told the layer by its caller (a "comp" | "track" tag) and pairs with
 * compClipWords or trackClipWords to match, so no site keeps loosely typed words.
 * The mints are for those, the converters, and test fixtures; the lint rules mint-words
 * and cast-words (eslint-rules.ts) keep it that way.
 */
import type { RefT, SeqT, TrackT } from "./clock-types.js";
import type { AlignmentWord, FormattedWord } from "./types.js";
import { wordsToAlignment } from "./text/resolve-formatted-words.js";
import { wordFlags } from "./text/formatted-word.js";

declare const textLayer: unique symbol;

/** A track's word: its clip's text, on clock `C` (the track's own by default; SeqT after
 *  remapToSequenceTime). */
export type TrackWord<C extends number = TrackT> = FormattedWord<C> & { readonly [textLayer]: "track" };
/** A sequence's word: the combined text, on the sequence clock. */
export type SeqWord = FormattedWord<SeqT> & { readonly [textLayer]: "sequence" };

/** One media ref's words, for code that serves whatever a composition clip cites: a sequence
 *  ref gives its SeqWords, a track ref (duplicate-audio cameras, a clip spliced from a raw
 *  track) its TrackWords. Each array holds one layer; which one depends on the ref. */
export type RefWords = (SeqWord | TrackWord)[];

/** Mint: words paired from a track's clips. */
export const asTrackWords = <C extends number = TrackT>(words: FormattedWord<number>[]): TrackWord<C>[] => words as TrackWord<C>[];
/** Mint: words paired from a sequence's stored transcript, or produced by a roll-up. */
export const asSeqWords = (words: FormattedWord<number>[]): SeqWord[] => words as SeqWord[];

// ─── Layer 1: the recording's raw words ─────────────────────────────────────

/** A word of a recording's own alignment (layer 1): the STT output, unformatted, on the
 *  recording's clock. `ResolvedTrack.alignment`, and what a `setTrackWords` edit writes.
 *  Structurally it is not a FormattedWord (no `bare`/`formatted`/`trailing`), so the two never
 *  pass for each other; the brand also keeps the COMBINED alignment of a sequence (plain
 *  AlignmentWord, sequence time) from passing for a recording's. */
export type RawWord = AlignmentWord & { readonly startTime: TrackT; readonly endTime: TrackT; readonly [textLayer]: "raw" };

/** Mint: a recording's alignment as read from its media ref. */
export const asRawWords = (words: AlignmentWord[]): RawWord[] => words as RawWord[];

/** The drift fallback, named: alignment words standing in for formatted words where a clip's
 *  text does not pair. The raw spelling is the text, each word followed by a space — no
 *  punctuation, no paragraph break. The caller says which layer the stand-ins join. */
export function rawStandIns<C extends number>(words: readonly AlignmentWord<C>[]): FormattedWord<C>[] {
  return words.map((w) => {
    const flags = wordFlags(w);
    return { bare: w.word, formatted: w.word, startTime: w.startTime, endTime: w.endTime, speaker: w.speaker, trailing: " ", ...(flags ? { flags } : {}) };
  });
}

/** Track words written back as the recording's alignment (the `setTrackWords` edit): the
 *  text drops away, the bare word, times and speaker stay. */
export function trackWordsToRaw(words: readonly TrackWord[]): RawWord[] {
  return asRawWords(wordsToAlignment(words));
}

// ─── Layer 4: a composition clip's words ────────────────────────────────────

/** A composition clip's word (layer 4): the clip's own text — composition formatting — paired
 *  with the words its media ref serves, on the clip's clock. `ResolvedComposition.formattedWords`.
 *  Made by compClipWords (lib/comp-words.ts). */
export type CompWord = FormattedWord<RefT> & { readonly [textLayer]: "comp" };

/** Mint: a composition clip's text paired with its ref's words (lib/comp-words.ts). */
export const asCompWords = (words: FormattedWord<number>[]): CompWord[] => words as CompWord[];

/** The composition drift fallback, named: where a clip's text does not pair, the words its ref
 *  serves (sequence or track text, unchanged) stand in for the clip's own. The same objects. */
export const refWordsStandIn = (words: RefWords): CompWord[] => words as unknown as CompWord[];
