/**
 * component-order.ts — Descript's ordering rule for a timeline's anchor-track components
 * (cards, pins, cues, noAudioTrack), in one place for the three things that need it: the
 * lint rule that reports a violation (comp-components-unordered), the edit that repairs one
 * (sortCompositionComponents), and the re-anchor pass that must never leave one behind.
 *
 * Descript validates every composition at load with getAreComponentsOrdered
 * (chunk-5007/76768.js `gP` → 93399.js `aU`/`N`): components must ascend by resolved anchor
 * TIME (tau start + within-tau offset for the text location + offsetFromBaseTime/speed); on an
 * approx-equal time the same-tau tie order is (location, offsetFromBaseTime, sortTiebreaker)
 * with a STRICTLY increasing tiebreaker, and tiebreakers never decrease across the array. A
 * violation makes the whole document invalid ([initial-invalid-document] DocumentInvalidError:
 * "Components are in incorrect order") and every subsequent Descript-UI edit fails.
 *
 * Within-tau time for a text location is approximated char-proportionally
 * (location/textLen × rendered duration) — monotonic in location within a tau, which is what
 * the ordering needs; ties are compared exactly per `N`.
 *
 * PURE and browser-clean (the FST client bundles apply-edits, which imports this).
 */

import type { Tau, Timeline, TrackComponentEntry } from "./types.js";
import { renderedDuration } from "./coordinate-clock.js";

/** The tracks Descript's validator orders. (LEGACY_voiceoverMetadataTrack is not one of them.) */
export const ORDERED_TRACKS = ["cards", "pins", "cues", "noAudioTrack"] as const;
export type OrderedTrack = (typeof ORDERED_TRACKS)[number];

/** Two resolved times closer than one 44.1 kHz sample are "approx-equal" and fall to the tie order. */
export const TIME_EPS = 1 / 44100;

export interface TauTimeInfo {
  idx: number;
  /** composition-clock start of the tau (sum of rendered durations before it) */
  start: number;
  /** rendered duration: source duration ÷ speed */
  rendered: number;
  textLen: number;
  speed: number;
}

interface AnchoredComponent {
  id?: string;
  type?: string;
  text?: string;
  tauAnchor?: { tauId: string; location: number };
  offsetFromBaseTime?: number;
  sortTiebreaker?: number;
}

/** Composition-clock position of every tau, by id. */
export function indexTauTimes(taus: Tau[]): Map<string, TauTimeInfo> {
  const info = new Map<string, TauTimeInfo>();
  let cursor = 0;
  taus.forEach((t, idx) => {
    const speed = t.audioSegment?.speed || 1;
    const rendered = renderedDuration(t.audioSegment);
    info.set(t.id, { idx, start: cursor, rendered, textLen: t.text?.string?.length ?? 0, speed });
    cursor += rendered;
  });
  return info;
}

/** What Descript compares two components by. */
export interface OrderKey {
  /** resolved anchor time on the composition clock */
  t: number;
  /** index of the anchor tau */
  idx: number;
  loc: number;
  off: number;
  tb: number;
}

/** The component's order key — undefined when it has no anchor or the anchor tau is gone
 *  (dangling anchors are cleaned elsewhere; the validator never reaches them). */
export function orderKey(c: TrackComponentEntry, tauInfo: Map<string, TauTimeInfo>): OrderKey | undefined {
  const comp = c as AnchoredComponent;
  const anchor = comp.tauAnchor;
  if (!anchor) return undefined;
  const info = tauInfo.get(anchor.tauId);
  if (!info) return undefined;
  const frac = info.textLen > 0 ? Math.min(1, anchor.location / info.textLen) : 0;
  const off = comp.offsetFromBaseTime ?? 0;
  return {
    t: Math.max(0, info.start + frac * info.rendered + off / info.speed),
    idx: info.idx,
    loc: anchor.location,
    off,
    tb: comp.sortTiebreaker ?? 0,
  };
}

/** Descript's comparison (`aU`/`N`): negative when `a` belongs before `b`, positive after, 0 on an
 *  exact tie — same tau, location, offset AND tiebreaker — which the validator treats as unorderable. */
export function compareOrderKeys(a: OrderKey, b: OrderKey): number {
  if (Math.abs(a.t - b.t) > TIME_EPS) return a.t - b.t;
  if (a.idx !== b.idx) return a.idx - b.idx;
  if (a.loc !== b.loc) return a.loc - b.loc;
  if (a.off !== b.off) return a.off - b.off;
  return a.tb - b.tb;
}

/** True when `cur` may directly follow `prev`: strictly after per the comparison, and (`gP`) its
 *  tiebreaker has not decreased. */
export function inOrder(prev: OrderKey, cur: OrderKey): boolean {
  return compareOrderKeys(prev, cur) < 0 && cur.tb >= prev.tb;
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
  tauInfo: Map<string, TauTimeInfo>,
): OrderViolation[] {
  const out: OrderViolation[] = [];
  let prev: OrderKey | null = null;
  components.forEach((c, i) => {
    const key = orderKey(c, tauInfo);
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
export function sortTrackComponents(timeline: Timeline, track: OrderedTrack): number {
  const components = timeline[track]?.components;
  if (!components || components.length < 2) return 0;
  const tauInfo = indexTauTimes(timeline.superTau?.taus ?? []);
  const keyed: { c: TrackComponentEntry; key: OrderKey; slot: number }[] = [];
  components.forEach((c, slot) => {
    const key = orderKey(c, tauInfo);
    if (key) keyed.push({ c, key, slot });
  });
  const sorted = [...keyed].sort((a, b) => compareOrderKeys(a.key, b.key));
  let moved = 0;
  for (let i = 0; i < sorted.length; i++) if (sorted[i] !== keyed[i]) moved++;
  if (moved === 0) return 0;
  const next = [...components];
  for (let i = 0; i < sorted.length; i++) next[keyed[i].slot] = sorted[i].c;
  timeline[track]!.components = next;
  return moved;
}
