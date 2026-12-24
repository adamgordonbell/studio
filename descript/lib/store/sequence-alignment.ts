/**
 * sequence-alignment.ts — Single transactional helper for writing a
 * combined sequence's alignment + parallel structures together.
 *
 * The four parallel structures of a combined sequence MUST stay byte-aligned
 * for Descript's per-tau lJ pairing to pass (see docs/validity-and-drift.md):
 *
 *   1. combinedRef.voiceover.metadata.alignment        ← merged words
 *   2. combinedRef.voiceover.metadata.alignmentSource  ← per-word origin
 *   3. combined Transcript's tau text                   ← rendered merged
 *   4. the text of each clip that plays this sequence   ← rendered slice (clip-text.ts)
 *
 * Code that writes any of these directly without updating the others trips
 * the underline UI globally. This module is the only sanctioned site for
 * direct write of `combinedRef.voiceover.metadata.alignment` (other than
 * fresh-project construction in cli/create-project.ts and the in-place
 * endTime clamp in lib/load-heals.ts which preserves word count/content).
 */

import { plus, refAsSeq, type SeqT } from "../clock-types.js";
import { sequenceLabel, storedSequenceAlignment, storeWords } from "../doc-helpers.js";
import { recordingWords } from "../recording-words.js";
import { plainOf } from "../plain.js";
import type { ResolvedProject, ResolvedSequence, AlignmentWord, FormattedWord } from "../types.js";
import type { StoredAround, StoredTrailing } from "./types.js";
import { formattedWordsForTrack, rollUpTracks } from "../resolve-formatted-words.js";
import { wordsToAlignment } from "../text/resolve-formatted-words.js";
import { wordSliceIndex } from "../word-slice.js";
import { renderFormattedWords } from "../text/formatted-word.js";
import type { SeqWord } from "../text-layer.js";
import { alignmentSourceFor } from "./alignment-source.js";
import { spanText, pairsWith, refreshClips } from "./clip-text.js";
import { onTodaysClock, spliceRebuild, trackWordsInSeqTime, type PartialRebuildBase } from "./partial-rebuild.js";
import { restoreStoredAround } from "./stored-around.js";
import { trackReads, type TrackReads } from "./track-reads.js";

/**
 * Return an array equal IN VALUE to `next`, but reusing `prev`'s element objects
 * for the longest value-equal common prefix and suffix. Only the changed middle
 * band gets `next`'s fresh objects.
 *
 * This is a deliberate identity-preservation optimization for the commit diff
 * (see the call site in writeSequenceAlignment). The combined alignment is fully
 * re-derived on every redact/continuer, but a length-preserving edit changes
 * only one contiguous band — prefix+suffix captures the rest exactly, in O(n)
 * with no LCS. A scattered change (the one-time re-derivation when a
 * never-rebuilt Descript doc is first edited) leaves a large fresh middle —
 * identical cost to a plain `next`, never worse.
 *
 * Correctness: an element is reused only when it is value-equal (deep) to the
 * corresponding `next` element, so the result is byte-identical to `next`.
 *
 * Localized-only guard: this pays off when the change is one contiguous band
 * (a length-preserving edit). When the change is SCATTERED — the one-time
 * re-derivation that reconciles a never-rebuilt Descript doc to our roll-up, a
 * few % of words changing all across the timeline — prefix/suffix capture almost
 * nothing, the middle is the whole array anyway, and reusing a handful of
 * shifted tail objects only muddies the commit delta (turning a clean positional
 * diff into scattered array-moves) for no benefit. In that case return `next`
 * verbatim — byte-for-byte the pre-optimization behavior.
 */
const MAX_RECONCILE_BAND = 2000; // entries; a length-preserving edit touches far fewer

/** Equality for reconcile purposes: same word/speaker, times within 1µs. The
 *  source→sequence remap re-derives every time on each rebuild, and after a tau
 *  split the float accumulation order changes — words hundreds of seconds from
 *  the edit wobble in their last ulp. Treating those as changed exploded the
 *  reconcile band (thousands of "changed" words per redact → 100k+ commit
 *  deltas). Sub-µs time drift is far below audio addressability; reusing the
 *  committed prev object keeps both the value and the reference stable. */
export function wordsEq(a: AlignmentWord, b: AlignmentWord): boolean {
  return (
    a.word === b.word &&
    Math.abs(a.startTime - b.startTime) < 1e-6 &&
    Math.abs(a.endTime - b.endTime) < 1e-6 &&
    a.speaker?.speakerId === b.speaker?.speakerId &&
    // the word's flags: a word whose filler mark changed is a changed word
    a.attrs === b.attrs && sameValue(a.tag, b.tag) && sameValue(a.extra, b.extra)
  );
}

/** Two JSON values that say the same, in whatever order their keys were written. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false;
  const [x, y] = [new Map(Object.entries(a)), new Map(Object.entries(b))];
  return x.size === y.size && [...x].every(([k, v]) => y.has(k) && sameValue(v, y.get(k)));
}

function reconcilePreservingEnds<T>(prev: T[], next: T[], eq: (a: T, b: T) => boolean): T[] {
  let p = 0;
  while (p < prev.length && p < next.length && eq(prev[p], next[p])) p++;
  let s = 0;
  while (s < prev.length - p && s < next.length - p && eq(prev[prev.length - 1 - s], next[next.length - 1 - s])) s++;
  const band = next.length - p - s; // entries that genuinely changed (the contiguous middle)
  if (band > MAX_RECONCILE_BAND) return next; // scattered change (or first re-derivation) — don't reconcile
  if (p === 0 && s === 0) return next; // nothing reusable — skip the slice allocations
  return [...prev.slice(0, p), ...next.slice(p, next.length - s), ...prev.slice(prev.length - s)];
}

/** Write all four parallel structures from a single merged FormattedWord array.
 *  Caller is responsible for invalidateAlignment() and re-resolving the project.
 *
 *  `preserveCompText: true` skips step 4 — leaves clip texts alone. Safe only when they are
 *  already the slices of `merged` over the clips' spans, as when nothing but the
 *  `alignmentSource` is being repaired. */
export function writeSequenceAlignment(
  project: ResolvedProject,
  seq: ResolvedSequence,
  merged: SeqWord[],
  opts: { preserveCompText?: boolean; reads?: TrackReads[]; prevWords?: SeqWord[]; storedAround?: StoredAround[] } = {},
): void {
  const tracks = opts.reads ?? trackReads(seq);
  const metadata = seq.mediaRef.voiceover?.metadata;
  if (!metadata) {
    throw new Error(`writeSequenceAlignment: sequence mediaRef has no voiceover.metadata`);
  }
  // The reconcile base. Its entries, read plain, ARE the committed base's objects, which gives the
  // diff ideal identity reuse.
  const prevAlignment = plainOf(storedSequenceAlignment(seq.mediaRef));
  const prevSource = metadata.alignmentSource;

  // (1) Combined alignment — merged words as AlignmentWord shape.
  //
  // `merged` is a FULL re-derivation of the whole combined sequence (see
  // rebuildSequenceFromTracks): every word is a brand-new object. A
  // length-preserving edit (a redact / continuer gain:0 spacer) shifts NOTHING
  // in time, so these recomputed values are byte-identical to the existing ones
  // everywhere except the touched span — yet handing the commit a wholly-fresh
  // array would force jsondiffpatch (no objectHash → array items matched by
  // reference) to diff all ~28k entries positionally: multi-second, ~MB delta.
  // reconcilePreservingEnds keeps the EXISTING entry objects for the unchanged
  // head+tail, so on the share path they stay reference-identical to the
  // committed base and the diff short-circuits them — the delta collapses to the
  // changed band only (measured ~3.5M chars/784ms → ~1.8K chars/18ms for one
  // settled-doc redact). It only swaps object identity for value-equal entries,
  // so the committed VALUE is byte-identical to the fresh array (every
  // equivalence test still holds).
  const newAlignment: AlignmentWord<SeqT>[] = wordsToAlignment(merged);
  storeWords(metadata, { alignment: reconcilePreservingEnds(prevAlignment, newAlignment, wordsEq) });

  // (2) alignmentSource — contiguous {offset, duration, sceneId, tauId}
  // intervals partitioning combined time by owning track tau. Descript's
  // "Shorten word gaps" reverse-attribution (chunk 854634 `xk`) consumes this
  // RAW — it binary-searches the intervals and passes sceneId/tauId straight
  // to getTrackData/getTauData with no validation, so a wrong-schema or
  // empty-id entry crashes the editor ("no track for id"). The previous
  // implementation here wrote a {index, offset: 0, mediaRefId} shape on the
  // belief the field was advisory and auto-regenerated; it is not.
  //
  // Only the runs around words that changed are rebuilt: the stored entries elsewhere stay as
  // they were (alignment-source.ts). The app builds its entries from every step of its merge,
  // placeholders included, so its runs are finer than ours, and rebuilding all of them on every
  // edit rewrote hundreds of entries nowhere near it.
  storeWords(metadata, { alignmentSource: alignmentSourceFor(tracks, { entries: prevSource, words: prevAlignment }, storedSequenceAlignment(seq.mediaRef), seq.mediaRef.audio?.duration) });

  // (3) Combined transcript text — rendered from the same merged source: all of it on the one clip
  // there nearly always is, and of several, on each the words of its own span.
  const combinedTranscriptTaus = seq.transcript.timeline?.superTau?.taus ?? [];
  for (const tau of combinedTranscriptTaus) {
    const a = tau.audioSegment;
    const several = combinedTranscriptTaus.length > 1;
    if (several && !a?.mediaRefId) continue; // a silence has no words
    const string = several && a ? spanText(merged, a.offset, a.duration) : renderFormattedWords(merged);
    tau.text = { ...tau.text, string };
  }

  // (4) The text of every clip that plays this sequence OR one of its recordings (a clip
  // hand-spliced from a raw track, a duplicate-audio camera), pinned layers' included: sliced and
  // rendered, never re-paired against the old text, which would silently keep the old word count.
  // A recording's clip is on the recording's clock and has every word the recording has there,
  // the ones its track no longer plays too: that is what the app holds its text to.
  if (!opts.preserveCompText) {
    const words = new Map<string, () => FormattedWord[]>([[seq.mediaRef.id, () => merged]]);
    seq.tracks.forEach((t, i) => words.set(t.mediaRef.id, () => {
      const { taus, alignment } = tracks[i];
      return recordingWords({ alignment, transcript: t.transcript, formattedWords: formattedWordsForTrack(taus, alignment) });
    }));
    // A sequence clip whose words did not change keeps its own text, which can carry the
    // composition's own case and punctuation: re-rendering every clip flattened all of them on
    // every edit. It is re-rendered when its words changed or its text no longer pairs.
    const before = opts.prevWords && wordSliceIndex(opts.prevWords);
    refreshClips(project.doc, words, ({ audioSegment: a, text }, now) =>
      a.mediaRefId === seq.mediaRef.id && !!before && sameSlice(before(refAsSeq(a.offset), refAsSeq(plus(a.offset, a.duration))), now) && pairsWith(text.string, now));
  }
  restoreStoredAround(project.doc, seq, merged, opts.storedAround);
}

/** Two slices of sequence words that render the same and name the same words. */
function sameSlice(a: readonly FormattedWord[], b: readonly FormattedWord[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    if (x.bare !== y.bare || x.formatted !== y.formatted || x.trailing !== y.trailing || x.startTime !== y.startTime || x.endTime !== y.endTime || x.speaker?.speakerId !== y.speaker?.speakerId) return false;
  }
  return true;
}

/** Why the sequence cannot be written from its tracks: one it lists is not among them, and has words. */
const trackMissing = (project: ResolvedProject, seq: ResolvedSequence): string | undefined => {
  const heard = new Set(seq.tracks.flatMap((t) => t.alignment.map((w) => w.speaker?.speakerId)));
  for (const id of seq.mediaRef.audio?.trackSceneIds ?? []) {
    if (seq.tracks.some((t) => t.scene.id === id)) continue;
    const x = project.leftOut.find((l) => l.kind === "track" && l.id === id);
    if (!x) return `it lists a track ${id.slice(0, 8)} that is not in the project`;
    if (x.wordless) continue;
    // never transcribed, and nobody the sequence has words of is missing from the other tracks
    if (x.recording && !x.recording.voiceover?.metadata?.alignment && seq.alignment.every((w) => !w.speaker?.speakerId || heard.has(w.speaker.speakerId))) continue;
    return `track "${x.name}" cannot be read: ${x.reason}`;
  }
  return undefined;
};

/**
 * Re-derive the ENTIRE combined sequence from its per-track transcripts and
 * write all four parallel structures. This is a FULL rebuild, not a patch:
 *
 *   per-track FormattedWords  →  remap to sequence time  →  merge + cross-talk
 *   pick (the roll-up, lib/text/app-rollup.ts)  →  combined words.
 *
 * The merge step is load-bearing, NOT cosmetic: when both speakers talk at once
 * their tracks both carry words over the same span, and Descript's combined
 * alignment keeps only one track's word per region (the roll-up's pick — see
 * lib/text/app-rollup.ts). Skipping it
 * would leave overlapping cross-talk in the combined alignment and break editing
 * in Descript. So a redact's effect on the combined alignment is NOT "delete the
 * redacted words" — silencing a track removes a dedup competitor, which can
 * SURFACE the other speaker's words (or HIDE nothing) in the touched span. That
 * is why the whole sequence is re-merged rather than spliced.
 *
 * Because it is a full re-derivation, this also reconciles the combined
 * alignment to OUR roll-up of the per-track STT the first time a Descript-native
 * project is touched (Descript's stored alignment comes from a separate
 * combined-audio STT run; the two differ in a few % of words). That divergence
 * is a one-time cost folded into the first rebuild-based edit; the rebuild is
 * idempotent thereafter. For a length-preserving edit nothing shifts in time, so
 * only the touched span genuinely changes — writeSequenceAlignment preserves
 * object identity for the rest so the commit diff stays small.
 */
export function rebuildSequenceFromTracks(
  project: ResolvedProject,
  seq: ResolvedSequence,
  opts: { preserveCompText?: boolean; base?: PartialRebuildBase; spans?: [number, number][]; storedTrailing?: StoredTrailing[]; storedAround?: StoredAround[] } = {},
): SeqWord[] {
  const missing = trackMissing(project, seq);
  if (missing) throw new Error(`the words of sequence "${sequenceLabel(seq)}" cannot be written again, for one of its speakers would be lost: ${missing}`);
  const reads = trackReads(seq);
  const merged = rollUpTracks(reads);
  const was = opts.base && onTodaysClock(opts.base, reads.map((t) => t.taus), merged);
  const out = was ? spliceRebuild(was.base, merged, trackWordsInSeqTime(reads), [...was.spans, ...(opts.spans ?? [])], opts.storedTrailing) : merged;
  writeSequenceAlignment(project, seq, out, { preserveCompText: opts.preserveCompText, reads, prevWords: was?.base.stored ?? seq.formattedWords, storedAround: opts.storedAround });
  return out;
}
