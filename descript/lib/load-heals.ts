/**
 * load-heals.ts — what reading a document repairs: a copy of it (`healed`), or in place the one a
 * batch of edits is writing (`healDocument`).
 *
 *   in      a raw document, as the app or an older build of ours left it
 *   out     the document with two kinds of bad value replaced: words that end too late, and
 *           places in a clip's text that are not whole numbers
 *   owns    which values those are
 *   not     anything the app would refuse for: a document it accepts, it still accepts
 *
 * Running it again changes nothing.
 */
import type { Composition, DescriptDocument } from "./types.js";
import { ANCHOR_TRACK_NAMES } from "./component-order.js";
import { PLAYING_SCENES, documentScenes, type SceneKind } from "./doc-scenes.js";
import { getOrMake } from "./maps.js";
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

/** The repairs a document needs, by place: media ref → word → its end; composition → track →
 *  component → its place in the text. Empty for nearly every document. */
interface Repairs {
  ends: Map<number, Map<number, number>>;
  places: Map<number, Map<AnchorTrack, Map<number, number>>>;
}

/** The words of every recording and sequence that end too late, where no clip's words change: by the
 *  place of its media ref, each word's index and its end. */
export function endRepairs(doc: DescriptDocument): Repairs["ends"] {
  const out: Repairs["ends"] = new Map();
  let spans: Map<string, { start: number; end: number }[]> | undefined;
  for (const [i, ref] of (doc.mediaLibrary?.mediaRefs ?? []).entries()) {
    const alignment = ref.voiceover?.metadata?.alignment;
    if (!alignment || lateEnds(plainOf(alignment)).size === 0) continue;
    spans ??= clipSpans(doc);
    const ends = safeEnds(plainOf(alignment), spans.get(ref.id) ?? []);
    if (ends.size > 0) out.set(i, ends);
  }
  return out;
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

/** A place in a clip's text that is not a whole number, and the whole one it stands for. */
export interface FractionalPlace {
  track: AnchorTrack;
  /** the component's, in its track */
  index: number;
  was: number;
  now: number;
}

/** The components of a composition that stand at no whole character. Descript asserts whole ones
 *  (chunk-5007/76768 → ../143948 `j` comparator → `getTimeOffsetForTextOffset`). An earlier
 *  re-anchoring here wrote time fractions in 0..1, so a fraction is read as one of the clip's text.
 *  Not one on a clip that is gone: there is no text to have a place in. */
export function fractionalPlaces(comp: Composition): FractionalPlace[] {
  const length = new Map<string, number>((comp.timeline?.superTau?.taus ?? []).map((t) => [t.id, t.text?.string?.length ?? 0]));
  return ANCHOR_TRACK_NAMES.flatMap((track) => componentsOf(comp, track).flatMap(({ tauAnchor: anchor }, index) => {
    const textLen = anchor && length.get(anchor.tauId);
    if (textLen === undefined || typeof anchor?.location !== "number" || Number.isInteger(anchor.location)) return [];
    return [{ track, index, was: anchor.location, now: Math.max(0, Math.min(textLen, Math.round(anchor.location * textLen))) }];
  }));
}

function placeRepairs(doc: DescriptDocument): Repairs["places"] {
  const out: Repairs["places"] = new Map();
  for (const [ci, comp] of (doc.compositions ?? []).entries()) {
    for (const { track, index, now } of fractionalPlaces(comp)) {
      const of = getOrMake(out, ci, () => new Map<AnchorTrack, Map<number, number>>());
      getOrMake(of, track, () => new Map<number, number>()).set(index, now);
    }
  }
  return out;
}

type AnchorTrack = (typeof ANCHOR_TRACK_NAMES)[number];
interface Anchored { tauAnchor?: { tauId: string; location: number } }

const componentsOf = (comp: Composition, track: AnchorTrack): Anchored[] => {
  const components = (comp.timeline as unknown as Partial<Record<AnchorTrack, { components?: unknown }>> | undefined)?.[track]?.components;
  return Array.isArray(components) ? (components as Anchored[]) : [];
};

const repairsOf = (doc: DescriptDocument): Repairs => ({ ends: endRepairs(doc), places: placeRepairs(doc) });

/** Every repair, in place: only for a document that is the caller's own to write. */
export function healDocument(doc: DescriptDocument): void {
  const { ends, places } = repairsOf(doc);
  for (const [r, words] of ends) {
    const alignment = doc.mediaLibrary.mediaRefs[r].voiceover?.metadata?.alignment;
    if (alignment) for (const [i, end] of words) alignment[i].endTime = end;
  }
  for (const [c, tracks] of places) {
    for (const [track, at] of tracks) {
      const components = componentsOf(doc.compositions[c], track);
      for (const [i, location] of at) {
        const anchor = components[i].tauAnchor;
        if (anchor) anchor.location = location;
      }
    }
  }
}

/** The document repaired: the same object when it needs nothing, else one that shares with it all
 *  but what was repaired. `doc` itself is left as it is. */
export function healed(doc: DescriptDocument): DescriptDocument {
  const { ends, places } = repairsOf(doc);
  if (ends.size === 0 && places.size === 0) return doc;
  // copy the way down to each thing healDocument will write, then let it write there
  const out = { ...doc };
  if (ends.size > 0) {
    out.mediaLibrary = { ...doc.mediaLibrary, mediaRefs: doc.mediaLibrary.mediaRefs.map((ref, r) => {
      const words = ends.get(r), { voiceover } = ref;
      if (!words || !voiceover?.metadata) return ref;
      const { metadata } = voiceover;
      return { ...ref, voiceover: { ...voiceover, metadata: { ...metadata, alignment: metadata.alignment?.map((w, i) => (words.has(i) ? { ...w } : w)) } } };
    }) };
  }
  if (places.size > 0) {
    out.compositions = doc.compositions.map((comp, c) => {
      const tracks = places.get(c);
      if (!tracks) return comp;
      const timeline = { ...comp.timeline };
      for (const [track, at] of tracks) {
        const components = componentsOf(comp, track).map((x, i) => (at.has(i) ? { ...x, tauAnchor: x.tauAnchor && { ...x.tauAnchor } } : x));
        Object.assign(timeline, { [track]: { ...timeline[track as keyof typeof timeline] as object, components } });
      }
      return { ...comp, timeline };
    });
  }
  healDocument(out);
  return out;
}
