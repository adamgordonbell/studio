/**
 * component-order.ts — the order Descript requires of the components anchored to a timeline's
 * clips (cards, pins, markers): the one statement of the rule, for the check that reports a
 * violation (lib/app-validate.ts, the lint comp-components-unordered), the edit that repairs one
 * (sortCompositionComponents) and the re-anchor pass that must never leave one behind.
 *
 *   in      a track's components, and the scene's clips (lib/app-clips.ts)
 *   out     each component's key, whether one may follow another, the track sorted
 *   owns    which tracks are ordered, what a component is ordered by
 *   not     where an anchor should be (lib/store/anchors.ts), how a clip's time is worked out
 *
 * [672559 `g4`, 283234 `aU`, 657115 `gP`; web build 157.0.13] Components ascend by TIME: the start
 * of the word they stand on plus their nudge divided by the clip's speed. Within one sample of
 * each other they go by clip index, then location, then nudge, then a strictly greater tiebreaker;
 * and no tiebreaker is lower than the one before it. A violation makes the whole document invalid
 * ("Components are in incorrect order") and every later edit in the app fails.
 *
 * PURE and browser-clean (the FST client bundles apply-edits, which imports this).
 */

import { clipsOf, componentTime, near, type AppClip, type RawComponent, type RawScene, type RefOf } from "./app-clips.js";
import type { RecDur } from "./clock-types.js";
import type { Timeline, TrackComponentEntry } from "./types.js";

/** The tracks of a timeline whose components sit on clips. */
export const ANCHOR_TRACK_NAMES = ["noAudioTrack", "cards", "pins", "cues", "LEGACY_voiceoverMetadataTrack"] as const;

/** The tracks whose components must be in order. Cues are not among them. */
export const ORDERED_TRACKS = ["LEGACY_voiceoverMetadataTrack", "noAudioTrack", "pins", "cards"] as const;
export type OrderedTrack = (typeof ORDERED_TRACKS)[number];

/** A scene, as far as the order of its components goes. */
export interface OrderedScene { type?: string; timeline: Timeline }

interface AnchoredComponent {
  id?: string;
  type?: string;
  text?: string;
  tauAnchor?: { tauId: string; location: number };
  offsetFromBaseTime?: RecDur;
  sortTiebreaker?: number;
}

export type ClipIndex = ReadonlyMap<string, AppClip>;
export const clipIndex = (scene: OrderedScene, refOf: RefOf): ClipIndex =>
  new Map(clipsOf(scene as unknown as RawScene, refOf).map((c) => [c.tau.id, c]));

/** What Descript compares two components by. */
export interface OrderKey {
  /** the anchor's time on the scene's clock */
  t: number;
  /** index of the anchor's clip */
  idx: number;
  loc: number;
  off: number;
  /** NaN when the component has none: it is then before and after nothing at the same place */
  tb: number;
}

/** The component's order key; undefined when it has no place: no anchor, an anchor on a clip that
 *  is gone, or a location that is not a whole number. */
export function orderKey(c: TrackComponentEntry | RawComponent, clips: ClipIndex): OrderKey | undefined {
  const { tauAnchor: anchor, offsetFromBaseTime: off = 0, sortTiebreaker: tb = NaN } = c as AnchoredComponent;
  const clip = anchor && clips.get(anchor.tauId);
  if (!clip || !(Number.isInteger(anchor.location) || clip.tau.isBlocked)) return undefined;
  return { t: componentTime(clip, { tauAnchor: anchor, offsetFromBaseTime: off }), idx: clip.index, loc: anchor.location, off, tb };
}

/** Negative when `a` belongs before `b`, positive after; 0 (or NaN, without tiebreakers) on an
 *  exact tie, which the app treats as out of order. */
export function compareOrderKeys(a: OrderKey, b: OrderKey): number {
  if (!near(a.t, b.t)) return a.t - b.t;
  return a.idx - b.idx || a.loc - b.loc || a.off - b.off || a.tb - b.tb;
}

/** May `cur` directly follow `prev`? */
export function inOrder(prev: OrderKey, cur: OrderKey): boolean {
  return compareOrderKeys(prev, cur) < 0 && !(cur.tb < prev.tb);
}

export interface OrderViolation {
  /** array index of the component that may not follow its predecessor */
  index: number;
  prev: OrderKey;
  cur: OrderKey;
  /** the offending component's text / type / id, for messages */
  label: string;
}

/** Every adjacent pair of anchored components that Descript would reject, in array order. */
export function findOrderViolations(
  components: TrackComponentEntry[],
  clips: ClipIndex,
): OrderViolation[] {
  const out: OrderViolation[] = [];
  let prev: OrderKey | null = null;
  components.forEach((c, i) => {
    const key = orderKey(c, clips);
    if (!key) return;
    if (prev && !inOrder(prev, key)) {
      const comp = c as AnchoredComponent;
      out.push({ index: i, prev, cur: key, label: (comp.text ?? comp.type ?? comp.id ?? "").slice(0, 30) });
    }
    prev = key;
  });
  return out;
}

/**
 * Put one track's components into Descript's order — a stable sort by `compareOrderKeys`, so
 * exact ties keep their array order for the tiebreaker pass to separate. Anchorless or
 * dangling components (no key) keep their slots. Every component keeps its anchor; only array
 * position changes. Tiebreakers are NOT touched here — run `ensureComponentTiebreakers`
 * after (a sort can put a lower tiebreaker after a higher one, which `gP` also rejects).
 *
 * Returns the number of components whose position changed; 0 means the array was untouched
 * (nothing is reassigned when already in order, so an immer draft stays clean).
 */
export function sortTrackComponents({ timeline }: OrderedScene, track: OrderedTrack, clips: ClipIndex): number {
  const held = timeline[track], components = held?.components;
  if (!components || components.length < 2) return 0;
  const keyed: { c: TrackComponentEntry; key: OrderKey; slot: number }[] = [];
  components.forEach((c, slot) => {
    const key = orderKey(c, clips);
    if (key) keyed.push({ c, key, slot });
  });
  const sorted = [...keyed].sort((a, b) => compareOrderKeys(a.key, b.key) || 0);
  let moved = 0;
  for (let i = 0; i < sorted.length; i++) if (sorted[i] !== keyed[i]) moved++;
  if (moved === 0) return 0;
  const next = [...components];
  for (let i = 0; i < sorted.length; i++) next[keyed[i].slot] = sorted[i].c;
  held.components = next;
  return moved;
}
