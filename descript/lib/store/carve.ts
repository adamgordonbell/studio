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
import type { AlignmentWord, FormattedWord, ResolvedProject, Tau, TextAttribute } from "../types.js";
import { BLANK, clipTextOf, endingOf, isBlank, printClipText } from "../text-of-clip.js";
import { wordSliceIndex } from "../word-slice.js";
import { mediaWords, spanText } from "./clip-text.js";
import { isRecordingSpec, type RecordingSpec, type TauSpec } from "./types.js";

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
  // — every element read a proxy trap that also mints a child draft.
  // `current` hands back the plain array with the same values: the untouched base itself
  // when the draft is unmodified (O(1), the usual case), else a one-off plain copy. The
  // carve only reads it. (240 silenced words on a ~28k-word episode spent ~9 s of a 15 s
  // share-path batch in those traps; the clone path, plain all along, took 4 s.)
  return plainOf(alignment);
}

/**
 * One text per piece the clip becomes.
 *
 * A piece's words are those its media has in its own span, which can reach past the clip (an edge
 * trimmed outward, a take swapped to other spans): the recording's raw words say which, as the
 * app's own check pairs a text with them. Each is spelt as the clip spells it, else as the media's
 * words do, else raw. The separators are the clip's own, its ending included, but where the
 * clip's last word is now followed by another: a paragraph the clip ended is not one there unless
 * the media's words have it too. What stood before the clip's first word stays before it.
 */
export function carveText(from: CarveSource, clip: Tau, specs: TauSpec[]): string[] {
  const seg = clip.audioSegment;
  const text = clip.text?.string ?? "";
  // Paired as if audible: a struck clip's words are still its own. A composition clip's are paired
  // alone: its media can play twice in the composition, spelt two ways.
  const { lead, words } = clipTextOf<FormattedWord>(text, carveClipWords(from, { ...clip, isBlocked: false }) ?? []);
  const own = new Map(words.map((w, i) => [w.startTime, i]));
  // Each piece reads the media's words: one index, not a scan per piece.
  const refWords = wordSliceIndex<FormattedWord>(from.refWords), rawWords = wordSliceIndex(from.raw);

  const piece = (offset: RefT, duration: number): string => {
    if (!seg) return BLANK;
    const end = plus(offset, duration), endsClip = end >= plus(seg.offset, seg.duration) - 1e-6;
    const theirs = inRaw(refWords(offset, end), rawWords(offset, end));
    // a clip with nothing said in it: its blank, which can be a paragraph's end, stays with the first piece
    if (theirs.length === 0) return isBlank(text) && offset <= seg.offset + 1e-6 ? text || BLANK : BLANK;
    const at = theirs.map((w) => own.get(w.startTime));
    const said = theirs.map((their, i) => {
      const k = at[i], mine = k === undefined ? their : words[k];
      if (i === theirs.length - 1) return words.length === 0 && endsClip ? { ...mine, trailing: endingOf(text) || BLANK } : mine; // the clip's text does not pair: its ending is still its own
      if (k !== undefined && at[i + 1] === k + 1) return mine;
      const breaks = mine.trailing.includes("\n") && !their.trailing.includes("\n");
      return { ...mine, trailing: (breaks ? their.trailing : mine.trailing || their.trailing) || BLANK };
    });
    return printClipText({ lead: at[0] === 0 ? lead : "", words: said });
  };
  // A silence plays no media, so it has no words, whatever its own offset. The words of other media
  // are worked out only for a spec that does not say its text: an undo's always does.
  return specs.map(({ mediaRefId, offset = asRef(0), duration = 0, text: given }) =>
    !mediaRefId ? BLANK : mediaRefId === seg?.mediaRefId ? piece(offset, duration) : given ?? spanText(from.wordsOf(mediaRefId), offset, duration));
}

/** The raw words, each one's formatted twin where there is one. The formatted ones are those a
 *  track PLAYS: a piece grown over audio that was silenced has words there they lack. */
function inRaw(formatted: FormattedWord[], raw: AlignmentWord[]): FormattedWord[] {
  if (raw.length === 0 || (raw.length === formatted.length && raw.every((w, i) => Math.abs(w.startTime - formatted[i].startTime) < 1e-6))) return formatted;
  const at = (w: { startTime: number }) => Math.round(w.startTime * 1e6);
  const twins = new Map(formatted.map((w) => [at(w), w]));
  return raw.map((w) => twins.get(at(w)) ?? rawStandIns([w])[0]);
}

/**
 * The highlights each piece keeps, as the app's own steps leave them: a trim moves the clip's
 * edges in one step, and each split cuts one end off what is left (lib/text-attributes.ts).
 */
export function carveAttributes(from: CarveSource, clip: Tau, specs: TauSpec[], texts: string[], trim: boolean | undefined): TextAttribute[][] {
  const a = clip.audioSegment;
  const isPiece = (s: TauSpec): s is RecordingSpec => !!a?.mediaRefId && isRecordingSpec(s, a.mediaRefId);
  const pieces = specs.filter(isPiece);
  if (!a || !clip.text?.attributes?.length || pieces.length === 0) return specs.map(() => []);
  const textOf = (span: TauSpec) => carveText(from, clip, [span])[0];
  const near = (x: number, y: number) => Math.abs(x - y) < 1e-6;
  const span = (from: RefT, to: RefT): TauSpec => ({ mediaRefId: a.mediaRefId, offset: from, duration: to - from });
  let whole: Tau["text"] = clip.text;
  let end: RefT = plus(a.offset, a.duration);
  if (trim) {
    const from = pieces.map((s) => s.offset).reduce(earlier), to = pieces.map((s) => plus(s.offset, s.duration)).reduce(later);
    const string = textOf(span(from, to));
    whole = { string, attributes: attributesOfPiece(whole, string, near(to, end) ? "end" : "start") };
    end = to;
  }
  return specs.map((spec, i) => {
    if (!isPiece(spec)) return [];
    const rest = near(spec.offset + spec.duration, end) ? texts[i] : textOf(span(spec.offset, later(end, plus(spec.offset, spec.duration))));
    const left = { string: rest, attributes: attributesOfPiece(whole, rest, "end") };
    return attributesOfPiece(left, spec.text ?? texts[i], "start");
  });
}
