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
import type { StoredAround, StoredTrailing } from "./types.js";
import { formattedWordsForTrack, rollUpTracks, rollupTracksOf, remapToSequenceTime } from "../resolve-formatted-words.js";
import { sliceFormattedWords, wordsToAlignment, wordSliceIndex } from "../text/resolve-formatted-words.js";
import { resolveAll, outEnd, type Slot } from "../coordinate-clock.js";
import { renderFormattedWords, pairTextWithAlignment } from "../text/formatted-word.js";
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
    a.speaker?.speakerId === b.speaker?.speakerId &&
    // the word's flags: a word whose filler mark changed is a changed word
    a.attrs === b.attrs && a.tag === b.tag && JSON.stringify(a.extra) === JSON.stringify(b.extra)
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
  opts: { preserveCompText?: boolean; reads?: TrackReadInputs[]; prevAlignment?: AlignmentWord[]; prevWords?: SeqWord[]; storedAround?: StoredAround[] } = {},
): void {
  const metadata = seq.mediaRef.voiceover?.metadata;
  if (!metadata) {
    throw new Error(`writeSequenceAlignment: sequence mediaRef has no voiceover.metadata`);
  }
  // `prevAlignment` — the reconcile base (plain twin of metadata.alignment, unmutated at this
  // point). Reading the ~28k prev entries off the plain array avoids the draft proxy trap and,
  // because those entries ARE the committed base objects, gives the diff ideal identity reuse.
  const prevAlignment = opts.prevAlignment ?? metadata.alignment ?? [];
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
  //
  // Only the runs around words that changed are rebuilt: the stored entries elsewhere stay as
  // they were (spliceAlignmentSource). The app builds its entries from every step of its merge,
  // placeholders included, so its runs are finer than ours, and rebuilding all of them on every
  // edit rewrote hundreds of entries nowhere near it.
  metadata.alignmentSource = spliceAlignmentSource(seq, prevSource, prevAlignment, metadata.alignment ?? [], buildAlignmentSource(seq, metadata.alignment ?? [], opts.reads), opts.reads);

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
  if (opts.preserveCompText) {
    restoreStoredAround(project, seq, merged, metadata, opts.storedAround);
    return;
  }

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
  // Every clip slices the same few word lists (none of them changes in this loop): through one
  // index each rather than a scan of the whole list per clip.
  const slicers = new Map<readonly FormattedWord[], (start: number, end: number) => FormattedWord[]>();
  const sliceOf = (words: FormattedWord[], offset: number, duration: number): FormattedWord[] => {
    let slice = slicers.get(words);
    if (!slice) slicers.set(words, (slice = wordSliceIndex(words)));
    return slice(offset, offset + duration);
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
      const sliced = sliceOf(cited, seg.offset, seg.duration);
      // A sequence clip whose words did not change keeps its own text, which can carry the
      // composition's own case and punctuation: re-rendering every clip flattened all of them
      // on every edit. It is re-rendered when its words changed or its text no longer pairs.
      if (isSeqRef && opts.prevWords && sameSlice(sliceOf(opts.prevWords, seg.offset, seg.duration), sliced) && pairsWith(tau.text.string, sliced)) continue;
      const trailing = tau.text.string.match(/(\s*)$/)?.[1] || " ";
      const newText = sliced.length > 0
        ? renderFormattedWords(sliced).trimEnd() + trailing
        : "\n";
      taus[i] = { ...tau, text: { ...tau.text, string: newText } };
    }
  }
  restoreStoredAround(project, seq, merged, metadata, opts.storedAround);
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

/** Does a clip's text pair word for word with these words? */
function pairsWith(text: string, words: readonly FormattedWord[]): boolean {
  try {
    pairTextWithAlignment(text, words.map((w) => ({ word: w.bare, startTime: w.startTime, endTime: w.endTime })));
    return true;
  } catch {
    return false;
  }
}

/** A fingerprint of the alignment words whose middle lies in [from, to): count and a 53-bit
 *  hash of each word, its times, speaker and flags. StoredAround.words. */
export function sequenceWordsPrint(words: readonly AlignmentWord[], from: number, to: number): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57, n = 0;
  for (const w of words) {
    const m = (w.startTime + w.endTime) / 2;
    if (m < from || m >= to) continue;
    n++;
    const str = `${w.word}|${w.startTime}|${w.endTime}|${w.speaker?.speakerId ?? ""}|${w.attrs ?? ""}|${w.tag ?? ""}|${JSON.stringify(w.extra) ?? ""};`;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 2654435761);
      h2 = Math.imul(h2 ^ c, 1597334677);
    }
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${n}:${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)}`;
}

/**
 * What a track silence must record for its undo to put the sequence back exactly
 * (StoredAround): the stored alignmentSource entries over the clip it splits (the silence
 * re-owns the clip's later words, so all of the clip's runs can change), a fingerprint of the
 * stored words they cover, and the text of each composition clip citing the sequence that
 * overlaps the words it removes. Undefined when the sequence has no alignmentSource and no
 * such composition clip.
 */
export function storedAroundFor(project: ResolvedProject, seq: ResolvedSequence, trackTaus: Tau[], hostId: string, removed: readonly FormattedWord[]): StoredAround | undefined {
  const meta = seq.mediaRef.voiceover?.metadata;
  const stored = (meta?.alignmentSource ?? []) as AlignmentSourceEntry[];
  const slot = resolveAll(trackTaus).find((x) => x.kind === "audio" && x.tau.id === hostId);
  if (!slot || slot.kind !== "audio") return undefined;
  const s0 = slot.seg.outStart, s1 = outEnd(slot.seg);
  const source = stored.filter((e) => e.offset < s1 && e.offset + e.duration > s0).map((e) => ({ offset: e.offset, duration: e.duration, sceneId: e.sceneId, tauId: e.tauId }));
  const words = source.length ? sequenceWordsPrint(meta?.alignment ?? [], ...entriesSpan(source)) : "";
  // the removed words in sequence time: the host clip plays its source at outStart
  const toSeq = (t: number) => slot.seg.outStart + (t - slot.seg.srcStart) / slot.seg.speed;
  const w0 = removed.length ? toSeq(Math.min(...removed.map((w) => w.startTime))) : s0;
  const w1 = removed.length ? toSeq(Math.max(...removed.map((w) => w.endTime))) : s1;
  const comps: StoredAround["comps"] = [];
  for (const rc of project.compositions) {
    for (const t of rc.composition.timeline.superTau.taus) {
      const a = t.audioSegment;
      if (!a || a.mediaRefId !== seq.mediaRef.id || t.isBlocked || t.isScriptClip) continue;
      if (t.text?.string !== undefined && a.offset < w1 && a.offset + a.duration > w0) comps.push({ tauId: t.id, offset: a.offset, duration: a.duration, text: t.text.string });
    }
  }
  if (source.length === 0 && comps.length === 0) return undefined;
  return { source, words, comps };
}

/** The span of a run of alignmentSource entries. */
const entriesSpan = (es: readonly AlignmentSourceEntry[]): [number, number] => [es[0].offset, es[es.length - 1].offset + es[es.length - 1].duration];

/**
 * Put back what a silence's lane recorded around it (StoredAround), where the undo's merge gave
 * back the same words: the alignmentSource entries over the recorded window, and each recorded
 * composition clip's text where the clip spans the same stretch and the text pairs with the
 * words there. Records are applied in order, so a later one (an older row's) wins.
 */
function restoreStoredAround(project: ResolvedProject, seq: ResolvedSequence, merged: SeqWord[], metadata: NonNullable<NonNullable<ResolvedSequence["mediaRef"]["voiceover"]>["metadata"]>, records: StoredAround[] | undefined): void {
  if (!records?.length) return;
  for (const rec of records) {
    const now = metadata.alignmentSource as AlignmentSourceEntry[] | undefined;
    if (rec.source.length > 0 && now?.length) {
      const [r0, r1] = entriesSpan(rec.source);
      if (sequenceWordsPrint(metadata.alignment ?? [], r0, r1) === rec.words) {
        const out: AlignmentSourceEntry[] = [];
        for (const e of now) {
          const e1 = e.offset + e.duration;
          if (e1 <= r0 || e.offset >= r1) { out.push(e); continue; }
          if (e.offset < r0) out.push({ ...e, duration: r0 - e.offset });
          if (e1 > r1) out.push({ ...e, offset: r1, duration: e1 - r1 });
        }
        out.push(...rec.source.map((e) => ({ ...e })));
        out.sort((a, b) => a.offset - b.offset);
        metadata.alignmentSource = out;
      }
    }
    for (const c of rec.comps) {
      for (const rc of project.compositions) {
        const taus = rc.composition.timeline.superTau.taus;
        const i = taus.findIndex((t) => t.id === c.tauId);
        if (i < 0) continue;
        const seg = taus[i].audioSegment;
        if (!seg || seg.mediaRefId !== seq.mediaRef.id || seg.offset !== c.offset || seg.duration !== c.duration) continue;
        if (taus[i].text.string === c.text || !pairsWith(c.text, sliceFormattedWords(merged, seg.offset, seg.duration))) continue;
        taus[i] = { ...taus[i], text: { ...taus[i].text, string: c.text } };
      }
    }
  }
}

/**
 * The alignmentSource to write: the stored entries, with only the runs around changed words
 * taken from `fresh` (our builder over the new words). A word changed when it is new, gone, or
 * now owned by another clip (a silence splits its clip, and the clip's later words move to the
 * new piece). Each changed word's region runs from the start of the stored entry holding its
 * start to the end of the one holding its end, so stored entries are kept or replaced whole and
 * the partition stays contiguous. `fresh` is returned whole when the stored entries are not a
 * valid partition naming this sequence's clips (the schema lint's case, or none stored).
 */
export function spliceAlignmentSource(
  seq: ResolvedSequence,
  prev: unknown[] | undefined,
  prevWords: readonly AlignmentWord[],
  nextWords: readonly AlignmentWord[],
  fresh: AlignmentSourceEntry[],
  reads?: TrackReadInputs[],
): AlignmentSourceEntry[] {
  if (!prev?.length || fresh.length === 0) return fresh;
  // where each clip of the sequence plays now, in sequence time
  const spans = new Map<string, [number, number]>();
  seq.tracks.forEach((t, ti) => {
    const sceneId = reads?.[ti]?.sceneId ?? t.scene.id;
    for (const slot of resolveAll(reads?.[ti]?.taus ?? t.scene.timeline.superTau.taus)) {
      if (slot.kind === "audio") spans.set(`${sceneId}|${slot.tau.id}`, [slot.seg.outStart, outEnd(slot.seg)]);
    }
  });
  const old = prev as AlignmentSourceEntry[];
  let at = 0;
  for (const e of old) {
    if (typeof e?.offset !== "number" || typeof e.duration !== "number" || !e.sceneId || !e.tauId || Math.abs(e.offset - at) > 1e-6) return fresh;
    at = e.offset + e.duration;
  }
  const entryAt = (t: number): number => {
    let lo = 0, hi = old.length - 1;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (old[m].offset <= t) lo = m; else hi = m - 1;
    }
    return lo;
  };
  const wk = (w: AlignmentWord) => `${w.word}|${w.startTime}|${w.endTime}|${w.speaker?.speakerId ?? ""}`;
  const prevKeys = new Set(prevWords.map(wk));
  const nextKeys = new Set(nextWords.map(wk));
  const replace = new Array<boolean>(old.length).fill(false);
  const touch = (a: number, b: number) => { for (let i = entryAt(a); i <= entryAt(b); i++) replace[i] = true; };
  // a word that came or went
  for (const w of nextWords) if (!prevKeys.has(wk(w))) touch(w.startTime, w.endTime);
  for (const w of prevWords) if (!nextKeys.has(wk(w))) touch(w.startTime, w.endTime);
  // a word whose stored entry names a clip that no longer plays it (the silence split it off)
  for (const w of nextWords) {
    const m = (w.startTime + w.endTime) / 2;
    const e = old[entryAt(m)];
    const sp = spans.get(`${e.sceneId}|${e.tauId}`);
    if (!sp || m < sp[0] - 1e-6 || m > sp[1] + 1e-6) touch(w.startTime, w.endTime);
  }
  // an entry naming a clip that is gone
  old.forEach((e, i) => { if (!spans.has(`${e.sceneId}|${e.tauId}`)) replace[i] = true; });
  if (!replace.some(Boolean)) return old;
  const out: AlignmentSourceEntry[] = [];
  for (let i = 0; i < old.length; ) {
    if (!replace[i]) { out.push(old[i]); i++; continue; }
    let j = i;
    while (j + 1 < old.length && replace[j + 1]) j++;
    // the last entry's region runs on to the end of the fresh partition
    const lo = old[i].offset, hi = j === old.length - 1 ? Infinity : old[j].offset + old[j].duration;
    for (const e of fresh) {
      const a = Math.max(lo, e.offset), b = Math.min(hi, e.offset + e.duration);
      if (b > a) out.push({ ...e, offset: a, duration: b - a });
    }
    i = j + 1;
  }
  return out;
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
  opts: { preserveCompText?: boolean; formattedWordsFrom?: DescriptDocument; base?: PartialRebuildBase; spans?: [number, number][]; storedTrailing?: StoredTrailing[]; storedAround?: StoredAround[] } = {},
): SeqWord[] {
  // `formattedWordsFrom` — a plain twin doc whose source alignment/energies are identical to
  // (and un-proxied vs) the draft being edited. Reading the ~28k-word pairing inputs off it
  // instead of the draft cuts the rebuild ~490ms → ~130ms; the result is byte-identical.
  const reads = opts.formattedWordsFrom ? plainTrackInputs(seq, opts.formattedWordsFrom) : undefined;
  const prevAlignment = opts.formattedWordsFrom
    ? opts.formattedWordsFrom.mediaLibrary?.mediaRefs?.find((r) => r.id === seq.mediaRef.id)?.voiceover?.metadata?.alignment
    : undefined;

  const merged = rollUpTracks(reads ?? rollupTracksOf(seq));
  const out = opts.base ? spliceRebuild(opts.base, merged, trackWordsInSeqTime(seq, reads), opts.spans, opts.storedTrailing) : merged;
  writeSequenceAlignment(project, seq, out, { preserveCompText: opts.preserveCompText, reads, prevAlignment, prevWords: seq.formattedWords, storedAround: opts.storedAround });
  return out;
}

// ─── Partial rebuild ────────────────────────────────────────────────────────
//
// A rebuild re-merges only where the batch changed track words, and keeps the stored combined
// words everywhere else. Stored text need not be what a full re-merge writes (the app's rule,
// an older rule of ours), and a local edit must not re-pick words far from itself: so an edit
// and its undo change only the spans around the words they touch.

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

/** `plainDoc`: the un-drafted base the draft was made from (applyEdits' share path). Taken
 *  before the batch mutates anything, so its tracks are the draft's: reading them plain skips
 *  the immer proxy trap on every word (plainTrackInputs). */
export function partialRebuildBase(seq: ResolvedSequence, plainDoc?: DescriptDocument): PartialRebuildBase | undefined {
  if (!seq.formattedWords?.length) return undefined;
  return { stored: seq.formattedWords.map((w) => ({ ...w })), tracks: trackWordsInSeqTime(seq, plainDoc && plainTrackInputs(seq, plainDoc)) };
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

/** Sort and merge spans that overlap or touch (in place on fresh pairs). */
function mergeSpans(spans: [number, number][]): [number, number][] {
  spans.sort((x, y) => x[0] - y[0]);
  const merged: [number, number][] = [];
  for (const sp of spans) {
    const last = merged[merged.length - 1];
    if (last && sp[0] <= last[1]) last[1] = Math.max(last[1], sp[1]);
    else merged.push([sp[0], sp[1]]);
  }
  return merged;
}

/** The splice spans, merged and grown until no word straddles an edge (starts before it and
 *  ends after it): the least such superset of the spans, so how it is reached does not change
 *  it. Returned sorted and disjoint. This is the plain form — every span edge against every
 *  word, per pass — kept for lists with a non-finite time and as the test oracle. */
export function growSplicedSpansScan(spans: [number, number][], all: readonly { startTime: number; endTime: number }[]): [number, number][] {
  for (let changed = true; changed; ) {
    changed = false;
    const merged = mergeSpans(spans);
    for (const sp of merged) {
      for (const w of all) {
        if (w.startTime < sp[0] && w.endTime > sp[0]) { sp[0] = w.startTime; changed = true; }
        if (w.startTime < sp[1] && w.endTime > sp[1]) { sp[1] = w.endTime; changed = true; }
      }
    }
    spans = merged;
  }
  return spans;
}

/** `growSplicedSpansScan` by index (a batch silence's few hundred spans × ~110k words was the
 *  bulk of a partial rebuild). Words sorted by start with a running max of their ends: of the
 *  words starting before an edge x, one straddles x iff that running max exceeds x; the first
 *  index where it does is the straddler with the smallest start (the left edge's next stop),
 *  and the max itself is the straddler with the largest end (the right edge's). Each step adds
 *  exactly a straddling word's extent, as the scan does, so both reach the same least span set. */
export function growSplicedSpans(spans: [number, number][], all: readonly { startTime: number; endTime: number }[]): [number, number][] {
  const finite = (x: number) => Number.isFinite(x);
  if (!spans.every(([a, b]) => finite(a) && finite(b)) || !all.every((w) => finite(w.startTime) && finite(w.endTime))) {
    return growSplicedSpansScan(spans, all);
  }
  const order = all.map((w) => w).sort((x, y) => x.startTime - y.startTime);
  const n = order.length;
  const starts = new Float64Array(n);
  const maxEnd = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    starts[i] = order[i].startTime;
    maxEnd[i] = i === 0 ? order[i].endTime : Math.max(maxEnd[i - 1], order[i].endTime);
  }
  /** How many words start before x. */
  const below = (x: number): number => {
    let lo = 0, hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (starts[mid] < x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const leftStop = (x: number): number => {
    const k = below(x);
    let lo = 0, hi = k; // first i < k with maxEnd[i] > x
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (maxEnd[mid] > x) hi = mid;
      else lo = mid + 1;
    }
    return lo < k ? starts[lo] : x;
  };
  const rightStop = (x: number): number => {
    const k = below(x);
    return k > 0 && maxEnd[k - 1] > x ? maxEnd[k - 1] : x;
  };
  for (let changed = true; changed; ) {
    changed = false;
    const merged = mergeSpans(spans);
    for (const sp of merged) {
      for (let x = leftStop(sp[0]); x < sp[0]; x = leftStop(sp[0])) { sp[0] = x; changed = true; }
      for (let x = rightStop(sp[1]); x > sp[1]; x = rightStop(sp[1])) { sp[1] = x; changed = true; }
    }
    spans = merged;
  }
  return spans;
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
  spans = growSplicedSpans(spans, [...base.stored, ...fresh, ...after.flat(), ...base.tracks.flat()]);
  const inSpan = (w: FormattedWord) => {
    const m = (w.startTime + w.endTime) / 2;
    // spans are sorted and disjoint: only the last one starting at or before m can hold it
    let lo = 0, hi = spans.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (spans[mid][0] <= m) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 && m <= spans[lo - 1][1];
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
