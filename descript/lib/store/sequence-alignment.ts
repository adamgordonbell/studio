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
 *   4. each comp tau's text referencing this sequence  ← rendered slice
 *
 * Code that writes any of these directly without updating the others trips
 * the underline UI globally. This module is the only sanctioned site for
 * direct write of `combinedRef.voiceover.metadata.alignment` (other than
 * fresh-project construction in cli/create-project.ts and the in-place
 * endTime clamp in doc-helpers.ts which preserves word count/content).
 */

import { current, isDraft } from "immer";
import type { ResolvedProject, ResolvedSequence, AlignmentWord, FormattedWord, AudioEnergies, Tau, DescriptDocument } from "../types.js";
import type { StoredTrailing } from "./types.js";
import { formattedWordsForTrack, rollUpTracks, remapToSequenceTime } from "../resolve-formatted-words.js";
import { sliceFormattedWords, wordsToAlignment } from "../text/resolve-formatted-words.js";
import { resolveAll, outEnd, type Slot } from "../coordinate-clock.js";
import { renderFormattedWords } from "../text/formatted-word.js";
import type { SeqT } from "../clock-types.js";
import { asRawWords, type RawWord, type RefWords, type TrackWord, type SeqWord } from "../text-layer.js";

/**
 * Per-track read inputs for the rebuild, gathered off a PLAIN twin doc.
 *
 * The rebuild's cost is the ~28k-word pairing + owner scan; over an immer draft every
 * alignment/tau read is a proxy trap (~490ms vs ~130ms plain). A track's SOURCE alignment
 * and energies are never mutated by an edit, so they can be read straight off the plain
 * twin (`formattedWordsFrom`); only the scene taus change (a splice), so those are
 * snapshotted out of the draft with immer `current()`. Values are identical to reading the
 * draft — this only relocates WHERE the arrays are read, so the rebuilt structures (and the
 * committed delta) are byte-identical to the pure-draft path.
 */
export interface TrackReadInputs {
  sceneId: string;
  taus: Tau[];
  alignment: RawWord[];
  energies?: AudioEnergies;
}

function plainTrackInputs(seq: ResolvedSequence, wordsDoc: DescriptDocument): TrackReadInputs[] {
  const refs = new Map((wordsDoc.mediaLibrary?.mediaRefs || []).map((r) => [r.id, r]));
  return seq.tracks.map((t) => {
    const rawTaus = t.scene.timeline.superTau.taus;
    return {
      sceneId: t.scene.id,
      // Snapshot the (possibly spliced) draft taus to plain; unmutated tracks are identical.
      taus: isDraft(rawTaus) ? current(rawTaus) : rawTaus,
      alignment: asRawWords(refs.get(t.mediaRef.id)?.voiceover?.metadata?.alignment ?? t.alignment),
      energies: refs.get(t.mediaRef.id)?.audio?.energies ?? t.mediaRef.audio?.energies,
    };
  });
}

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
function wordsEq(a: AlignmentWord, b: AlignmentWord): boolean {
  return (
    a.word === b.word &&
    Math.abs(a.startTime - b.startTime) < 1e-6 &&
    Math.abs(a.endTime - b.endTime) < 1e-6 &&
    a.speaker?.speakerId === b.speaker?.speakerId
  );
}

function reconcilePreservingEnds<T>(prev: T[], next: T[], eqFn?: (a: T, b: T) => boolean): T[] {
  const eq = eqFn ?? ((a: T, b: T) => JSON.stringify(a) === JSON.stringify(b));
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
 *  `preserveCompText: true` skips step 4 — leaves comp tau text alone (e.g.
 *  when the cascade has already updated comp text from resolved alignment and
 *  re-rendering from `merged` would clobber paragraph-level formatting that
 *  doesn't survive the FormattedWord round-trip). Safe iff comp text equals
 *  the slice of `merged` over each comp tau's range, which is true after the
 *  track→comp cascade has run with current per-track resolved alignment. */
export function writeSequenceAlignment(
  project: ResolvedProject,
  seq: ResolvedSequence,
  merged: SeqWord[],
  opts: { preserveCompText?: boolean; reads?: TrackReadInputs[]; prevAlignment?: AlignmentWord[] } = {},
): void {
  const metadata = seq.mediaRef.voiceover?.metadata;
  if (!metadata) {
    throw new Error(`writeSequenceAlignment: sequence mediaRef has no voiceover.metadata`);
  }
  // `prevAlignment` — the reconcile base (plain twin of metadata.alignment, unmutated at this
  // point). Reading the ~28k prev entries off the plain array avoids the draft proxy trap and,
  // because those entries ARE the committed base objects, gives the diff ideal identity reuse.
  const prevAlignment = opts.prevAlignment ?? metadata.alignment ?? [];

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
  const newAlignment: AlignmentWord[] = wordsToAlignment(merged);
  metadata.alignment = reconcilePreservingEnds(prevAlignment, newAlignment, wordsEq);

  // (2) alignmentSource — contiguous {offset, duration, sceneId, tauId}
  // intervals partitioning combined time by owning track tau. Descript's
  // "Shorten word gaps" reverse-attribution (chunk 854634 `xk`) consumes this
  // RAW — it binary-searches the intervals and passes sceneId/tauId straight
  // to getTrackData/getTauData with no validation, so a wrong-schema or
  // empty-id entry crashes the editor ("no track for id"). The previous
  // implementation here wrote a {index, offset: 0, mediaRefId} shape on the
  // belief the field was advisory and auto-regenerated; it is not.
  metadata.alignmentSource = buildAlignmentSource(seq, metadata.alignment ?? [], opts.reads);

  // (3) Combined transcript tau text — rendered from the same merged source.
  const combinedTranscriptTaus = seq.transcript.timeline?.superTau?.taus ?? [];
  if (combinedTranscriptTaus.length > 0) {
    combinedTranscriptTaus[0].text = {
      ...combinedTranscriptTaus[0].text,
      string: renderFormattedWords(merged),
    };
  }

  // (4) Composition tau text — for every tau referencing this sequence OR one
  // of its tracks, slice and render directly. Do NOT use formattedWordsForTau
  // (it would re-pair against stale comp text and silently keep the old word
  // count). Track-ref taus (a clip hand-spliced from a raw track in the
  // Descript UI) live in the TRACK's source time, so they slice that track's
  // own formatted words — the merged sequence words are in sequence time and
  // would slice wrong.
  //
  // CONTRACT: a track-ref tau's words are the track's TIMELINE-FILTERED
  // formatted words — the same source resolveProject puts in sequenceWordsById
  // and validateDrift/dump slice — NOT the raw alignment. So the refresh here
  // and the drift gate agree by construction, including when the clip's span
  // overlaps a track-timeline cut (the words under the cut drop out of the
  // text even though the clip still plays that raw audio).
  if (opts.preserveCompText) return;

  const seqRefId = seq.mediaRef.id;
  const trackByRef = new Map<string, { t: ResolvedSequence["tracks"][number]; i: number }>(seq.tracks.map((t, i) => [t.mediaRef.id, { t, i }]));
  const trackWordsCache = new Map<string, TrackWord[]>();
  const wordsForTrackRef = (refId: string): TrackWord[] => {
    let words = trackWordsCache.get(refId);
    if (!words) {
      const { t, i } = trackByRef.get(refId)!;
      // Plain reads (unmutated alignment + snapshot taus) when available, else the draft.
      const r = opts.reads?.[i];
      words = formattedWordsForTrack(r?.taus ?? t.scene.timeline.superTau.taus, r?.alignment ?? t.alignment);
      trackWordsCache.set(refId, words);
    }
    return words;
  };
  for (const rc of project.compositions) {
    const taus = rc.composition.timeline.superTau.taus;
    for (let i = 0; i < taus.length; i++) {
      const tau = taus[i];
      const seg = tau.audioSegment;
      if (!seg?.mediaRefId) continue;
      const isSeqRef = seg.mediaRefId === seqRefId;
      if (!isSeqRef && !trackByRef.has(seg.mediaRefId)) continue;
      if (tau.isScriptClip || tau.isBlocked) continue;
      // A clip renders the words of whatever it cites: sequence words for the sequence ref, track words for a track ref.
      const cited: RefWords = isSeqRef ? merged : wordsForTrackRef(seg.mediaRefId);
      const sliced = sliceFormattedWords(cited, seg.offset, seg.duration);
      const trailing = tau.text.string.match(/(\s*)$/)?.[1] || " ";
      const newText = sliced.length > 0
        ? renderFormattedWords(sliced).trimEnd() + trailing
        : "\n";
      taus[i] = { ...tau, text: { ...tau.text, string: newText } };
    }
  }
}

export interface AlignmentSourceEntry {
  offset: number;    // combined-media seconds, contiguous partition from 0
  duration: number;
  sceneId: string;   // owning SequenceScene id
  tauId: string;     // owning audio tau id within that scene
}

/**
 * Build Descript-schema alignmentSource intervals from the persisted combined
 * alignment words + per-track data. Mirrors Descript's own builder semantics
 * (chunk 854634): group consecutive words into runs by owning (sceneId, tauId),
 * place run boundaries at the midpoint between adjacent runs' words, first
 * entry starts at 0 and the last extends to the media duration. Every emitted
 * entry has defined ids — a word whose owner can't be resolved inherits the
 * previous run (never emit empty sceneId/tauId; that is the crash shape).
 */
export function buildAlignmentSource(
  seq: ResolvedSequence,
  words: AlignmentWord[],
  reads?: TrackReadInputs[],
): AlignmentSourceEntry[] {
  const mediaDuration = seq.mediaRef.audio?.duration ?? (words.length ? words[words.length - 1].endTime : 0);

  // Per-track alignment + scene taus + scene id — read off the plain twin (`reads`) when
  // provided (identical values, no draft proxy trap), else straight off the resolved seq.
  const trackAlignment = (ti: number) => reads?.[ti]?.alignment ?? seq.tracks[ti].alignment;
  const trackTaus = (ti: number) => reads?.[ti]?.taus ?? seq.tracks[ti].scene.timeline.superTau.taus;
  const trackSceneId = (ti: number) => reads?.[ti]?.sceneId ?? seq.tracks[ti].scene.id;

  // Per-track word lookup: "startTime:word" → track. Track-source time equals
  // combined time in our layouts (scene taus tile combined time identically);
  // where that assumption fails, the speakerId fallback below still routes.
  const wordOwner = new Map<string, number>();
  const trackBySpeaker = new Map<string, number>();
  seq.tracks.forEach((_t, ti) => {
    for (const w of trackAlignment(ti)) {
      wordOwner.set(`${w.startTime}:${w.word}`, ti);
      const sp = w.speaker?.speakerId;
      if (sp && !trackBySpeaker.has(sp)) trackBySpeaker.set(sp, ti);
    }
  });

  // Per-scene audio-tau tiling in combined time: [start, end, tauId].
  // resolveAll owns the cumulative math (spacers advance time, speed divides,
  // blocked/script taus are gaps).
  const sceneTilings = seq.tracks.map((_t, ti) =>
    resolveAll(trackTaus(ti))
      .filter((s): s is Extract<Slot, { kind: "audio" }> => s.kind === "audio")
      .map((s) => ({ start: s.seg.outStart, end: outEnd(s.seg), tauId: s.tau.id })),
  );
  const tauAt = (ti: number, time: number): string | undefined => {
    const spans = sceneTilings[ti];
    let best: { d: number; tauId: string } | undefined;
    for (const s of spans) {
      if (s.start <= time && time < s.end) return s.tauId;
      const d = time < s.start ? s.start - time : time - s.end;
      if (!best || d < best.d) best = { d, tauId: s.tauId };
    }
    return best?.tauId; // nearest audio tau as fallback
  };

  // Runs of consecutive words with the same owner (sceneId, tauId).
  interface Run { sceneId: string; tauId: string; firstStart: number; lastEnd: number }
  const runs: Run[] = [];
  for (const w of words) {
    const ti =
      wordOwner.get(`${w.startTime}:${w.word}`) ??
      (w.speaker?.speakerId ? trackBySpeaker.get(w.speaker.speakerId) : undefined);
    let sceneId: string | undefined;
    let tauId: string | undefined;
    if (ti !== undefined) {
      sceneId = trackSceneId(ti);
      tauId = tauAt(ti, (w.startTime + w.endTime) / 2);
    }
    if (!sceneId || !tauId) {
      // Unresolvable word — inherit the previous run rather than emit empties.
      if (runs.length === 0) continue;
      runs[runs.length - 1].lastEnd = Math.max(runs[runs.length - 1].lastEnd, w.endTime);
      continue;
    }
    const prev = runs[runs.length - 1];
    if (prev && prev.sceneId === sceneId && prev.tauId === tauId) {
      prev.lastEnd = Math.max(prev.lastEnd, w.endTime);
    } else {
      runs.push({ sceneId, tauId, firstStart: w.startTime, lastEnd: w.endTime });
    }
  }
  if (runs.length === 0) return [];

  // Boundaries at midpoints between adjacent runs, clamped monotonic.
  const entries: AlignmentSourceEntry[] = [];
  let boundary = 0;
  for (let i = 0; i < runs.length; i++) {
    const start = boundary;
    const next = runs[i + 1];
    let end = next ? (runs[i].lastEnd + next.firstStart) / 2 : mediaDuration;
    if (end < start) end = start;
    boundary = end;
    if (end > start) entries.push({ offset: start, duration: end - start, sceneId: runs[i].sceneId, tauId: runs[i].tauId });
  }
  return entries;
}

/**
 * Re-derive the ENTIRE combined sequence from its per-track transcripts and
 * write all four parallel structures. This is a FULL rebuild, not a patch:
 *
 *   per-track FormattedWords  →  remap to sequence time  →  merge + cross-talk
 *   dedup (formattedWordsForSequence / mergeFormattedWords)  →  combined words.
 *
 * The merge step is load-bearing, NOT cosmetic: when both speakers talk at once
 * their tracks both carry words over the same span, and Descript's combined
 * alignment keeps only the louder track's word per region (energy dedup — see
 * deduplicateOverlappingSpeakers in lib/text/formatted-word.ts). Skipping it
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
  opts: { preserveCompText?: boolean; formattedWordsFrom?: DescriptDocument; base?: PartialRebuildBase; spans?: [number, number][]; storedTrailing?: StoredTrailing[] } = {},
): SeqWord[] {
  // `formattedWordsFrom` — a plain twin doc whose source alignment/energies are identical to
  // (and un-proxied vs) the draft being edited. Reading the ~28k-word pairing inputs off it
  // instead of the draft cuts the rebuild ~490ms → ~130ms; the result is byte-identical.
  const reads = opts.formattedWordsFrom ? plainTrackInputs(seq, opts.formattedWordsFrom) : undefined;
  const prevAlignment = opts.formattedWordsFrom
    ? opts.formattedWordsFrom.mediaLibrary?.mediaRefs?.find((r) => r.id === seq.mediaRef.id)?.voiceover?.metadata?.alignment
    : undefined;

  const merged = rollUpTracks(reads ?? seq.tracks.map((t) => ({
    taus: t.scene.timeline.superTau.taus,
    alignment: t.alignment,
    energies: t.mediaRef.audio?.energies,
  })));
  const out = opts.base ? spliceRebuild(opts.base, merged, trackWordsInSeqTime(seq, reads), opts.spans, opts.storedTrailing) : merged;
  writeSequenceAlignment(project, seq, out, { preserveCompText: opts.preserveCompText, reads, prevAlignment });
  return out;
}

// ─── Partial rebuild ────────────────────────────────────────────────────────
//
// A rebuild re-merges only where the batch changed track words, and keeps the stored combined
// words everywhere else. Written (2026-10-24) when our merge differed from the app's (~450 words
// on a real episode), so a full re-merge after a local edit flipped every app choice. The roll-up is now
// the app's own (lib/text/app-rollup.ts), so a full re-merge of an app-written sequence gives
// back what is stored; the partial path stays as the smaller diff, and it leaves words a
// project's older roll-up (ours, pre-2026-10-25) chose outside the edit alone.

/** The state a partial rebuild diffs against: snapshotted before the batch runs. */
export interface PartialRebuildBase {
  /** The stored combined words (sequence time). */
  stored: SeqWord[];
  /** Each track's active words, remapped to sequence time. */
  tracks: TrackWord<SeqT>[][];
}

/** Padding around a changed word before re-merging (seconds). */
const SPLICE_PAD = 0.5;

/** Each track's active words in sequence time — what the merge consumes. */
export function trackWordsInSeqTime(seq: ResolvedSequence, reads?: TrackReadInputs[]): TrackWord<SeqT>[][] {
  return seq.tracks.map((t, i) => {
    const taus = reads?.[i]?.taus ?? t.scene.timeline.superTau.taus;
    return remapToSequenceTime(formattedWordsForTrack(taus, reads?.[i]?.alignment ?? t.alignment), taus);
  });
}

export function partialRebuildBase(seq: ResolvedSequence): PartialRebuildBase | undefined {
  if (!seq.formattedWords?.length) return undefined;
  return { stored: seq.formattedWords.map((w) => ({ ...w })), tracks: trackWordsInSeqTime(seq) };
}

/** A word's name in a StoredTrailing: `bare|start|end`, sequence seconds to the millisecond. */
export const storedWordKey = (w: { bare: string; startTime: number; endTime: number }) => `${w.bare}|${w.startTime.toFixed(3)}|${w.endTime.toFixed(3)}`;

/**
 * What the stored combined text has after the words a track silence is about to remove, and
 * after the stored word just before each run of them: enough to put that text back exactly
 * when the silence is undone. `removed` are the track's words in the silenced bands, on the
 * recording's clock; `taus` the track's clips (to place them in sequence time). A removed word
 * the stored text does not hold (the merge left it out) records nothing.
 */
export function storedTrailingFor(seq: ResolvedSequence, taus: Tau[], removed: FormattedWord[]): StoredTrailing[] {
  const stored = seq.formattedWords ?? [];
  if (stored.length === 0 || removed.length === 0) return [];
  const gone = new Set(remapToSequenceTime(removed, taus).map(storedWordKey));
  const keep = new Set<number>();
  stored.forEach((w, i) => {
    if (!gone.has(storedWordKey(w))) return;
    keep.add(i);
    if (i > 0) keep.add(i - 1);
  });
  return [...keep].sort((a, b) => a - b).map((i) => ({
    at: storedWordKey(stored[i]),
    ...(stored[i + 1] ? { next: storedWordKey(stored[i + 1]) } : {}),
    trailing: stored[i].trailing,
  }));
}

/** Stored words outside the spans where track words changed, freshly merged words inside.
 *  `pins` (an undo of a track silence): the stored trailing recorded for words the silence
 *  removed and the word before them. Those words come back "touched" and would take the fresh
 *  merge's trailing (the track's); each one beside its recorded next word takes the record's. */
export function spliceRebuild(base: PartialRebuildBase, fresh: SeqWord[], after: TrackWord<SeqT>[][], seed: [number, number][] = [], pins: StoredTrailing[] = []): SeqWord[] {
  // formatted + trailing too: a punctuation or paragraph-break correction on a track must flow up
  const key = (w: FormattedWord) => `${w.bare}|${w.formatted}|${w.trailing}|${w.startTime.toFixed(3)}|${w.endTime.toFixed(3)}`;
  // `seed`: spans to re-merge though no track word changed there (a repair at known spots).
  let spans: [number, number][] = seed.map(([a, b]) => [a, b]);
  // the track words the batch changed (added, removed, or re-spelt/re-spaced), by position
  const at = (w: FormattedWord) => `${w.bare}|${w.startTime.toFixed(3)}|${w.endTime.toFixed(3)}`;
  const touched = new Set<string>();
  const n = Math.max(base.tracks.length, after.length);
  for (let i = 0; i < n; i++) {
    const b = base.tracks[i] ?? [], a = after[i] ?? [];
    const kb = new Set(b.map(key)), ka = new Set(a.map(key));
    for (const w of a) if (!kb.has(key(w))) { spans.push([w.startTime - SPLICE_PAD, w.endTime + SPLICE_PAD]); touched.add(at(w)); }
    for (const w of b) if (!ka.has(key(w))) { spans.push([w.startTime - SPLICE_PAD, w.endTime + SPLICE_PAD]); touched.add(at(w)); }
  }
  if (spans.length === 0) return base.stored.map((w) => ({ ...w }));

  // Grow each span until no word (stored, fresh, or on any track) straddles its edge, so an
  // overlap cluster is decided as a whole, by one rule.
  const all = [...base.stored, ...fresh, ...after.flat(), ...base.tracks.flat()];
  for (let changed = true; changed; ) {
    changed = false;
    spans.sort((x, y) => x[0] - y[0]);
    const merged: [number, number][] = [];
    for (const sp of spans) {
      const last = merged[merged.length - 1];
      if (last && sp[0] <= last[1]) last[1] = Math.max(last[1], sp[1]);
      else merged.push([sp[0], sp[1]]);
    }
    for (const sp of merged) {
      for (const w of all) {
        if (w.startTime < sp[0] && w.endTime > sp[0]) { sp[0] = w.startTime; changed = true; }
        if (w.startTime < sp[1] && w.endTime > sp[1]) { sp[1] = w.endTime; changed = true; }
      }
    }
    spans = merged;
  }
  const inSpan = (w: FormattedWord) => {
    const m = (w.startTime + w.endTime) / 2;
    return spans.some(([a, b]) => m >= a && m <= b);
  };
  const storedNext = new Map<FormattedWord, FormattedWord | undefined>(base.stored.map((w, i) => [w, base.stored[i + 1]]));
  const picked = [...base.stored.filter((w) => !inSpan(w)), ...fresh.filter(inSpan)].sort((x, y) => x.startTime - y.startTime);
  const out = picked.map((w) => ({ ...w }));
  const wordId = (w: FormattedWord) => `${w.speaker?.speakerId ?? ""}|${w.bare}|${w.startTime.toFixed(3)}|${w.endTime.toFixed(3)}`;
  const freshAt = new Map(fresh.map((w, i) => [wordId(w), i]));
  const storedAt = new Map(base.stored.map((w, i) => [wordId(w), i]));
  // A speaker change always breaks the paragraph (as mergeFormattedWords writes it). A stored
  // word whose neighbour changed in the splice drops a lone "\n" that marked a speaker change
  // no longer there (e.g. the continuer that split the paragraph was cut). Every other
  // trailing — including a stored paragraph break inside one speaker's run — is kept.
  for (let i = 0; i < out.length; i++) {
    const next = out[i + 1];
    if (!next) { out[i].trailing = ""; break; }
    const change = !!out[i].speaker?.speakerId && !!next.speaker?.speakerId && out[i].speaker!.speakerId !== next.speaker.speakerId;
    // A freshly merged word that is a stored word the batch did not touch, beside the same
    // neighbour as before, keeps the stored trailing: it is in the span only for being near a
    // change. The stored text need not be what a full rebuild writes (a project's older roll-up
    // left out paragraph breaks its tracks carry), and taking the fresh trailing there wrote
    // those breaks into words no edit changed, which the undo could not take back out.
    const s = storedAt.get(wordId(out[i]));
    if (s !== undefined && !storedNext.has(picked[i]) && !touched.has(at(out[i])) && base.stored[s + 1] && wordId(base.stored[s + 1]) === wordId(next)) {
      out[i].trailing = base.stored[s].trailing;
      continue;
    }
    // Only a STORED word can carry such a leftover. Any other freshly merged word (one the batch
    // changed, or with a new neighbour) keeps what the full rebuild writes: the track's own
    // spacing, paragraph breaks included. A stored word's neighbour is compared by word, not
    // by object: the stored word after it may sit in the span and come back as its fresh twin.
    const sn = storedNext.get(picked[i]);
    const neighbourChanged = storedNext.has(picked[i]) && (!sn || wordId(sn) !== wordId(next));
    // …and where the full rebuild has the same two words side by side, its trailing is the
    // answer for a stored word too (the break may be the track's own, which stays, or it may
    // come back when the word that was removed after it is restored).
    const f = neighbourChanged ? freshAt.get(wordId(picked[i])) : undefined;
    if (f !== undefined && fresh[f + 1] && wordId(fresh[f + 1]) === wordId(picked[i + 1])) out[i].trailing = fresh[f].trailing;
    else if (change && !out[i].trailing.includes("\n")) out[i].trailing = "\n";
    else if (!change && neighbourChanged && out[i].trailing === "\n") out[i].trailing = " ";
    else if (out[i].trailing === "") out[i].trailing = " ";
  }
  if (pins.length > 0) {
    const pin = new Map(pins.map((p) => [p.at, p]));
    for (let i = 0; i < out.length; i++) {
      const p = pin.get(storedWordKey(out[i]));
      const next = out[i + 1] ? storedWordKey(out[i + 1]) : undefined;
      if (p && p.next === next) out[i].trailing = p.trailing;
    }
  }
  return out;
}
