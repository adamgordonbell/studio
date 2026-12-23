/**
 * load-heals.ts — what reading a document repairs in it, in place.
 *
 *   in      a raw document, as the app or an older build of ours left it
 *   out     the same document, two kinds of bad value written over: words that end too late, and
 *           places in a clip's text that are not whole numbers
 *   owns    the only writes a resolve makes
 *   not     anything the app would refuse for: a document it accepts, it still accepts
 *
 * Running it again changes nothing.
 */
import type { DescriptDocument } from "./types.js";
import { ANCHOR_TRACK_NAMES } from "./component-order.js";
import { PLAYING_SCENES, documentScenes, type SceneKind } from "./doc-scenes.js";
import { plainOf } from "./plain.js";
import { wordSliceIndex } from "./word-slice.js";

type Timed<T extends number = number> = { startTime: T; endTime: T };

/** Maximum allowed duration for a single alignment word. Real STT words are
 *  well under 1s; anything larger is corrupt data (typically the recognizer
 *  failed to terminate the word boundary across a pause/cross-talk and the
 *  word's endTime jumped to the next word's start). */
export const MAX_WORD_DURATION = 2.0;

/** Where an alignment word really ends at the latest, whatever its stored end says. */
export const clampedEnd = (w: Timed): number => Math.min(w.endTime, w.startTime + MAX_WORD_DURATION);

/** The words that end too late, by index, with where each should end: at most MAX_WORD_DURATION
 *  after it starts, and not after the next word starts. */
export function lateEnds<T extends number>(alignment: readonly Timed<T>[]): Map<number, T> {
  const ends = new Map<number, T>();
  for (let i = 0; i < alignment.length; i++) {
    const w = alignment[i];
    // subtracted, not compared with clampedEnd: a word already cut must not be cut again by rounding
    let end = w.endTime - w.startTime > MAX_WORD_DURATION ? ((w.startTime + MAX_WORD_DURATION) as T) : w.endTime;
    if (i + 1 < alignment.length && end > alignment[i + 1].startTime) end = alignment[i + 1].startTime;
    if (end !== w.endTime) ends.set(i, end);
  }
  return ends;
}

/**
 * `lateEnds` without the words whose clip would change. A clip holds a word when at least half of
 * the word is inside it (word-slice.ts), so a shorter word can fall to another clip, whose text
 * does not have it: the app then refuses the document. Such a word keeps its stored end.
 */
export function safeEnds(alignment: readonly Timed[], spans: readonly { start: number; end: number }[]): Map<number, number> {
  const ends = lateEnds(alignment);
  if (ends.size === 0) return ends;
  const indexed = (cut: boolean) => alignment.map((w, i) => ({ i, startTime: w.startTime, endTime: (cut ? ends.get(i) : undefined) ?? w.endTime }));
  const stored = wordSliceIndex(indexed(false));
  // Fewer words are cut each time round, so this ends.
  while (ends.size > 0) {
    const now = wordSliceIndex(indexed(true));
    const moved = new Set<number>();
    for (const { start, end } of spans) {
      const before = new Set(stored(start, end).map((w) => w.i)), after = new Set(now(start, end).map((w) => w.i));
      for (const i of before) if (!after.has(i)) moved.add(i);
      for (const i of after) if (!before.has(i)) moved.add(i);
    }
    if (moved.size === 0) break;
    // the word that changed hands was cut itself, or lies beside one that was
    const undo = [...moved].flatMap((i) => (ends.has(i) ? [i] : [i - 1, i + 1])).filter((i) => ends.has(i));
    if (undo.length === 0) ends.clear();
    for (const i of undo) ends.delete(i);
  }
  return ends;
}

const SPOKEN_SCENES: readonly SceneKind[] = [...PLAYING_SCENES, "transcript", "track"];

/** Cut the words of every recording and sequence that end too late, where no clip's words change. */
export function clampWordEnds(doc: DescriptDocument): void {
  let spans: Map<string, { start: number; end: number }[]> | undefined;
  for (const ref of doc.mediaLibrary?.mediaRefs ?? []) {
    const alignment = ref.voiceover?.metadata?.alignment;
    if (!alignment || lateEnds(plainOf(alignment)).size === 0) continue;
    spans ??= clipSpans(doc);
    for (const [i, end] of safeEnds(plainOf(alignment), spans.get(ref.id) ?? [])) alignment[i].endTime = end;
  }
}

/** Every span of every recording and sequence that a clip plays. */
function clipSpans(doc: DescriptDocument): Map<string, { start: number; end: number }[]> {
  const spans = new Map<string, { start: number; end: number }[]>();
  for (const { taus } of documentScenes(plainOf(doc), SPOKEN_SCENES)) {
    for (const { audioSegment: a } of taus) {
      if (!a?.mediaRefId) continue;
      const of = spans.get(a.mediaRefId);
      const span = { start: a.offset, end: a.offset + a.duration };
      if (of) of.push(span); else spans.set(a.mediaRefId, [span]);
    }
  }
  return spans;
}

/** Convert any non-integer `tauAnchor.location` values to integer character
 *  offsets. Descript asserts integer locations (chunk-5007/76768 →
 *  ../143948 `j` comparator → `getTimeOffsetForTextOffset`). Pre-fix,
 *  `reanchorPositions` wrote time fractions in 0..1 — this clamp recovers
 *  those by treating the fractional value as a fraction of textLen.
 *  Returns the number of components fixed. */
function clampComponentLocations(doc: DescriptDocument): number {
  let fixed = 0;
  const comps = doc.compositions || [];
  for (const comp of comps) {
    const tl = comp.timeline;
    if (!tl) continue;
    const taus = tl.superTau?.taus || [];
    const tauTextLen = new Map<string, number>();
    for (const t of taus) tauTextLen.set(t.id, t.text?.string?.length ?? 0);

    for (const trackName of ANCHOR_TRACK_NAMES) {
      const track = (tl as unknown as Record<string, unknown>)[trackName];
      if (!track || typeof track !== "object" || Array.isArray(track)) continue;
      const components = (track as { components?: unknown[] }).components;
      if (!Array.isArray(components)) continue;
      for (const c of components) {
        const anchor = (c as { tauAnchor?: { tauId: string; location: number } }).tauAnchor;
        if (!anchor || typeof anchor.location !== "number") continue;
        if (Number.isInteger(anchor.location)) continue;
        const textLen = tauTextLen.get(anchor.tauId) ?? 0;
        // Treat the legacy fractional value as a fraction of textLen.
        anchor.location = Math.max(0, Math.min(textLen, Math.round(anchor.location * textLen)));
        fixed++;
      }
    }
  }
  return fixed;
}

/** Every repair, in place. */
export function healDocument(doc: DescriptDocument): void {
  clampWordEnds(doc);
  clampComponentLocations(doc);
}
