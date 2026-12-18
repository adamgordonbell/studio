/**
 * text-layer.ts — which layer a word's TEXT belongs to, as a type (docs/document-format.md →
 * "Words carry their layer"). The text analogue of clock-types.ts.
 *
 * FormattedWord<C> already says which clock a word's times are on. It does not say whose text
 * (`formatted`, `trailing`) the word carries, and the layers differ:
 *
 *   TrackWord   a track clip's text paired with the recording's alignment. `trailing` is the
 *               track's own spacing — a "\n" is a break the track text has (or the clip's end).
 *   SeqWord     the sequence's combined text: the stored combined transcript paired with the
 *               combined alignment, or a roll-up of the tracks. Its "\n" includes the
 *               speaker-change breaks the roll-up writes; those belong to this layer only.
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
 *   track → sequence  the roll-up: formattedWordsForSequence / appRollupForSequence
 *                     (lib/resolve-formatted-words.ts)
 *   sequence → track  seqWordToTrack (lib/clean-into-descript.ts), used by distributeToTracks
 * Words are first branded in two places: formattedWordsForTrack (a track's clips) and
 * sequenceWordsFromStored (a sequence's stored transcript), both in resolve-formatted-words.ts.
 * The mints are for those, the two converters, and test fixtures; test/text-layer-marks.test.ts
 * keeps it that way.
 */
import type { SeqT, TrackT } from "./clock-types.js";
import type { FormattedWord } from "./types.js";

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
