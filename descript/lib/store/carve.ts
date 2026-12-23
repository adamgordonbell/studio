/**
 * carve.ts — what each piece of a cut clip keeps of the clip's text and highlights.
 *
 *   in      the clip, the pieces it becomes, and the words of the media it plays (`carveSource`)
 *   out     a text and a list of highlights for each piece, in order
 *   owns    which words a piece has (the media's, over the piece's own span) and where each one's
 *           spelling comes from (the clip's text, else the media's words, else the stored alignment)
 *   not     the document: nothing is written; ids, anchors, the piece's other fields
 *           (lib/clip-piece.ts)
 */
import { earlier, later, plus, asRef } from "../clock-types.js";
import type { RefT } from "../clock-types.js";
import { asTrackTau } from "../coordinate-clock.js";
import { compClipWords } from "../comp-words.js";
import { plainOf } from "../plain.js";
import { trackClipWords } from "../resolve-formatted-words.js";
import { attributesOfPiece } from "../text-attributes.js";
import { rawStandIns, type CompWord, type RefWords, type TrackWord } from "../text-layer.js";
import { renderFormattedWords } from "../text/formatted-word.js";
import { sliceFormattedWords } from "../text/resolve-formatted-words.js";
import type { AlignmentWord, FormattedWord, ResolvedProject, Tau, TextAttribute } from "../types.js";
import { wordsInSpan } from "../word-slice.js";
import { mediaWords, spanText } from "./clip-text.js";
import type { TauSpec } from "./types.js";

/**
 * Look up source words (sequence or track) for the tau's mediaRefId.
 *
 * For composition-located taus we deliberately do NOT use the composition's
 * pre-paired `formattedWords`. Composition taus can reference overlapping
 * source-time ranges (cut/paste/repeats), and the composition's pre-paired
 * array is per-tau-then-concatenated, so source-time slicing across the whole
 * array would pull in the same words twice. Sequence/track formattedWords
 * are unique per source time → safe to slice.
 *
 * Track-located taus return the per-track words (taus on a track don't
 * overlap in source time within the track).
 *
 * What a clip is carved from, by the kind of timeline it is on: a composition clip's text pairs
 * with the words of the ref it cites (CompWord), a track clip's with its track's words
 * (TrackWord). `refWords` are the cited ref's words either way, `raw` the same media's alignment
 * as it is stored. `wordsOf`: the words of any other media, for a piece that plays something else.
 */
export type CarveSource = { raw: AlignmentWord[]; wordsOf: (mediaRefId: string) => FormattedWord[] } & (
  | { layer: "comp"; refWords: RefWords }
  | { layer: "track"; refWords: TrackWord[] }
);

/** The clip's own words, paired from its source — composition or track words, as the layer says. */
const carveClipWords = (from: CarveSource, tau: Tau): CompWord[] | TrackWord[] | undefined =>
  from.layer === "comp" ? compClipWords(tau, from.refWords) : trackClipWords(asTrackTau(tau), from.refWords);

/** What `tau` is carved from, `on` naming the timeline it is on: a composition, or the track with that
 *  scene. Not the track of that recording: two sequences can each have one, cut differently. */
export function carveSource(project: ResolvedProject, on: "comp" | { trackScene: string }, tau: Tau): CarveSource {
  const refId = tau.audioSegment?.mediaRefId;
  const raw = rawAlignmentOf(project, refId);
  const wordsOf = (id: string) => mediaWords(project, id);
  if (on === "comp") return { layer: on, raw, wordsOf, refWords: refId ? mediaWords(project, refId) : [] };
  const track = project.tracks.find((t) => t.scene.id === on.trackScene);
  return { layer: "track", raw, wordsOf, refWords: track?.formattedWords ?? [] };
}

/** The ref's RAW alignment — the immutable word list under `containerWords`. Last-resort
 *  text source for a span the formatted words don't cover: `containerWords` only hold the
 *  track's ACTIVE ranges, so a piece that extends over cut audio has words here and nowhere
 *  else. (A drifted clip's own words are no longer missing — formattedWordsForTrack keeps
 *  them raw rather than skipping the clip.) */
function rawAlignmentOf(project: ResolvedProject, refId: string | undefined): AlignmentWord[] {
  if (!refId) return [];
  const alignment = project.mediaRefById.get(refId)?.voiceover?.metadata?.alignment ?? [];
  // Share path: the alignment is an immer draft, and carving scans it once per piece
  // (wordsInSpan) — every element read a proxy trap that also mints a child draft.
  // `current` hands back the plain array with the same values: the untouched base itself
  // when the draft is unmodified (O(1), the usual case), else a one-off plain copy. The
  // carve only reads it. (240 silenced words on a ~28k-word episode spent ~9 s of a 15 s
  // share-path batch in those traps; the clone path, plain all along, took 4 s.)
  return plainOf(alignment);
}

/**
 * Carve the original tau text across multiple new specs.
 *
 * For composition taus we cannot slice `containerWords` directly by the
 * original tau's source-time range, because the words come from the source
 * mediaRef and don't carry composition-level formatting. We re-pair the
 * original tau's text against the source-time slice (`carveClipWords`)
 * to recover composition formatting, then carve those per-tau words for each
 * new spec.
 *
 * Returns one text string per spec. Specs covering no words get "\n".
 *
 * A spec may reach PAST the original tau (a trim that extends an edge, a take swap to other
 * source spans). Its text must then pair with the whole new span, or Descript rejects the
 * document ("corrupt text/audio alignment data") and refuses every edit. So each spec's words
 * are the container slice for its OWN span, with the original tau's formatted words substituted
 * where they overlap (by start time), keeping composition-level formatting (case, punctuation,
 * corrected words). Carving only the original tau's words gave an extended tau its old text
 * and a swapped one "\n" — 12 drifted taus on a real video project, 2026-09-25.
 */
export function carveText(from: CarveSource, originalTau: Tau, specs: TauSpec[]): string[] {
  // A spacer piece (no mediaRefId) plays no media, so it has no words: it gets the no-words text
  // "\n" (the value the spacer test in apply-edits.test.ts pins). Carving it like a media piece
  // sliced the ref at the spacer's own [offset, offset+duration) — for the usual offset 0 the
  // recording's FIRST words — and wrote them onto the gap (found 2026-10-23 by the `descript beds`
  // smoke test).
  // A piece that plays other media than the clip did, a silence's included, is no piece of its words.
  const carved = carveMediaText(from, originalTau, specs);
  const clipRef = originalTau.audioSegment?.mediaRefId;
  // Its words are every word of its recording, so they are not worked out for a spec that says its text: an
  // undo's always does.
  return specs.map(({ mediaRefId, offset, duration, text }, i) =>
    !mediaRefId ? "\n" : mediaRefId === clipRef ? carved[i] : text ?? spanText(from.wordsOf(mediaRefId), offset ?? asRef(0), duration ?? 0, "\n"));
}

/**
 * The highlights each piece keeps, as the app's own steps leave them: a trim moves the clip's
 * edges in one step, and each split cuts one end off what is left (lib/text-attributes.ts).
 */
export function carveAttributes(from: CarveSource, clip: Tau, specs: TauSpec[], texts: string[], trim: boolean | undefined): TextAttribute[][] {
  const a = clip.audioSegment;
  const isPiece = (s: TauSpec) => !!a?.mediaRefId && s.mediaRefId === a.mediaRefId && s.offset !== undefined && s.duration !== undefined;
  const pieces = specs.filter(isPiece);
  if (!a || !clip.text?.attributes?.length || pieces.length === 0) return specs.map(() => []);
  const textOf = (span: TauSpec) => carveText(from, clip, [span])[0];
  const near = (x: number, y: number) => Math.abs(x - y) < 1e-6;
  const span = (from: RefT, to: RefT): TauSpec => ({ mediaRefId: a.mediaRefId, offset: from, duration: to - from });
  let whole: Tau["text"] = clip.text;
  let end: RefT = plus(a.offset, a.duration);
  if (trim) {
    const from = pieces.map((s) => s.offset!).reduce(earlier), to = pieces.map((s) => plus(s.offset!, s.duration!)).reduce(later);
    const string = textOf(span(from, to));
    whole = { string, attributes: attributesOfPiece(whole, string, near(to, end) ? "end" : "start") };
    end = to;
  }
  return specs.map((spec, i) => {
    if (!isPiece(spec)) return [];
    const rest = near(spec.offset! + spec.duration!, end) ? texts[i] : textOf(span(spec.offset!, later(end, plus(spec.offset!, spec.duration!))));
    const left = { string: rest, attributes: attributesOfPiece(whole, rest, "end") };
    return attributesOfPiece(left, spec.text ?? texts[i], "start");
  });
}

/** Plain text for a media span straight from the raw alignment: the words Descript's own
 *  pairing (`lJ`) expects to find there, so the piece pairs even though no formatted word
 *  covered it. "\n" only when the span truly holds no words. A piece that ends mid-clip
 *  (`endsClip` false) ends with a space, not a paragraph break (see carveMediaText). */
function rawTextForSpan(rawAlignment: AlignmentWord[], offset: RefT, duration: number, endsClip = true): string {
  const words = wordsInSpan(rawAlignment, offset, plus(offset, duration));
  return words.length > 0 ? words.map((w) => w.word).join(" ") + (endsClip ? "\n" : " ") : "\n";
}

/** The span's words as the raw alignment has them, each one's formatted twin from `sliced`
 *  where there is one. `containerWords` hold only a track's ACTIVE ranges, so a piece grown
 *  over audio that was silenced (a source-lane restore) has words there that the container
 *  lacks: slicing the container alone wrote text short of the alignment — new drift, and
 *  Descript refuses the clip (observed 2026-10-29: "I want" lost at a 353 s seam). The raw
 *  alignment is what the pairing check reads, so it decides WHICH words; formatting is kept
 *  wherever the container had the word. No raw alignment → `sliced` as it was. */
function fillFromRaw(sliced: FormattedWord[], rawAlignment: AlignmentWord[], offset: RefT, duration: number): FormattedWord[] {
  if (rawAlignment.length === 0) return sliced;
  const raw = wordsInSpan(rawAlignment, offset, plus(offset, duration));
  if (raw.length === sliced.length && raw.every((w, i) => Math.abs(w.startTime - sliced[i].startTime) < 1e-6)) return sliced;
  const byStart = new Map(sliced.map((w) => [Math.round(w.startTime * 1e6), w]));
  return raw.map((w) => byStart.get(Math.round(w.startTime * 1e6))
    ?? rawStandIns([w])[0]);
}

function carveMediaText(
  from: CarveSource,
  originalTau: Tau,
  specs: TauSpec[],
): string[] {
  const rawAlignment = from.raw;
  const seg = originalTau.audioSegment;
  if (!seg?.mediaRefId) return specs.map(() => "\n");
  // The ref's words, read only for times, bare words and formatting: either layer will do.
  const containerWords: FormattedWord[] = from.refWords;
  // No formatted words at all for this ref: carve from the raw alignment rather than
  // writing "\n" onto audio that has words (that text drifts — Descript's `lJ` pairs
  // each scene tau against the raw alignment, and a "\n" over 186 words fails it).
  // Only the piece that ends where the clip ended ends its paragraph (see the drift fallback).
  const endsClip = (off: number, dur: number): boolean => off + dur >= seg.offset + seg.duration - 1e-6;
  if (containerWords.length === 0) return specs.map((spec) => rawTextForSpan(rawAlignment, spec.offset ?? asRef(0), spec.duration ?? 0, endsClip(spec.offset ?? asRef(0), spec.duration ?? 0)));

  // The clip's own words (a composition clip's formatting recovered by re-pairing), by the
  // layer the caller named (carveClipWords). The pairing slices the ref's words to the tau's
  // range and re-pairs against the tau's text — so duplicate words from overlapping taus
  // elsewhere in the composition can't pollute the result.
  // A muted clip still holds its words, so it is paired as if audible: read as "no words", its
  // pieces took the ref's text and lost the clip's own punctuation and corrections.
  const tauWords = carveClipWords(from, { ...originalTau, isBlocked: false });
  if (!tauWords || tauWords.length === 0) {
    // Fallback: re-pairing failed (text/alignment drift on the original tau).
    // Slice containerWords directly by source-time as a last resort.
    // A piece whose span even that has nothing for falls through to the raw alignment: a
    // "\n" piece over spoken words is new drift, and every later split of it inherits the
    // blank (one episode lost 13k of one speaker's words that way, 2026-10-23, back when the resolver
    // skipped an unpairable clip outright). Raw alignment is the floor.
    const sliced = sliceFormattedWords(containerWords, seg.offset, seg.duration);
    return specs.map(spec => {
      const off = spec.offset ?? asRef(0);
      const dur = spec.duration ?? 0;
      const s = fillFromRaw(sliced.length > 0 ? sliceFormattedWords(sliced, off, dur) : [], rawAlignment, off, dur);
      const last = endsClip(off, dur);
      if (s.length === 0) return rawTextForSpan(rawAlignment, off, dur, last);
      // The piece that ends where the clip ended ends its paragraph, as the clip's text did. A
      // piece that ends mid-clip keeps the slice's own spacing, as the paired path below does:
      // forcing "\n" there wrote a paragraph break mid-sentence, which a later re-join of the
      // pieces (rejoinRestoredEdits joins texts end to end) kept for good.
      return last ? renderFormattedWords(s).replace(/\s+$/, "") + "\n" : renderFormattedWords(s);
    });
  }

  // Each spec's words = the container slice for its own span, the original tau's formatted
  // word standing in wherever one exists at the same source time.
  // Read by time and text only, so the layer's clock does not matter from here on.
  const own: FormattedWord[] = tauWords;
  const formattedAt = new Map(own.map((w) => [w.startTime, w]));
  const lastOriginal = own[own.length - 1];
  return specs.map(spec => {
    const offset = spec.offset ?? asRef(0);
    const duration = spec.duration ?? 0;
    const sliced = fillFromRaw(sliceFormattedWords(containerWords, offset, duration), rawAlignment, offset, duration).map((w) => formattedAt.get(w.startTime) ?? w);
    if (sliced.length === 0) return "\n";
    // The original's closing paragraph break belongs at the end of the tau, not mid-text when an
    // extension carries words past it. (Breaks inside the original are real paragraphs; kept.)
    const i = sliced.indexOf(lastOriginal);
    if (i >= 0 && i < sliced.length - 1 && lastOriginal.trailing.includes("\n")) sliced[i] = { ...lastOriginal, trailing: " " };
    return renderFormattedWords(sliced);
  });
}
