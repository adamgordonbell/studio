/**
 * doc-helpers.ts — Correct-by-construction helpers for Descript document objects.
 *
 * makeTau() and makeTrack() eliminate the class of bugs where inline object
 * literals forget required fields (text.attributes, effects, etc.).
 * assertMediaRefsExist() catches dangling mediaRefId references at build time.
 */

// crypto shim: Web Crypto globals only, so this module bundles browser-clean with no
// node:* import (the FST client imports it). See migration-research/12 A0.
// NOTE `crypto.randomUUID` is SECURE-CONTEXT-ONLY in browsers — absent on plain-HTTP
// custom hosts like http://tools.example/audio-editor/ (it silently broke every optimistic edit there,
// 2026-07-18). `getRandomValues` has no such restriction, so uuid() falls back to a
// hand-rolled v4. Same for `crypto.subtle` — see lib/hash-doc.ts.
import type { Tau, TrackComponent, DescriptDocument, Timeline, ResolvedProject, ResolvedSequence, ResolvedTrack, ResolvedComposition, ResolvedVoiceMap, MediaRef, FormattedWord, Composition, SequenceScope } from "./types.js";
import { scopeDrops } from "./sequence-twins.js";
import { renderFormattedWords } from "./text/formatted-word.js";
import { asRef, type RefT } from "./clock-types.js";
import { renderedDuration } from "./coordinate-clock.js";
import { formattedWordsForTrack, formattedWordsForSequence, sequenceWordsFromStored, trackClipWords } from "./resolve-formatted-words.js";
import { asRawWords, type CompWord, type RawWord, type RefWords, type TrackWord, type SeqWord } from "./text-layer.js";
import { compClipWords, formattedWordsForComposition } from "./comp-words.js";
import { ORDERED_TRACKS, sortTrackComponents, type OrderedTrack } from "./component-order.js";

/** crypto.randomUUID where available, spec-shaped v4 via getRandomValues elsewhere
 *  (insecure contexts). These ids are transient in the FST apply path — apply-edits
 *  overwrites new-tau ids with deterministicId() for client/server hash parity. */
export function uuid(): string {
  const c = globalThis.crypto;
  if (typeof c.randomUUID === "function") return c.randomUUID();
  const b = new Uint8Array(16);
  c.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
}

// ─── makeTau ─────────────────────────────────────────────────────────────────

interface MakeTauOpts {
  text: string;
  mediaRefId?: string;
  offset?: number;
  duration: number;
  gain?: number;
  speed?: number;
  suppressAutoMerge?: boolean;
  isScriptClip?: boolean;
  effects?: import("./types.js").Effect[];
}

/**
 * Build a valid Tau. Always includes text.attributes:[], always has an id.
 * Produces audioSegment when mediaRefId or duration > 0.
 */
export function makeTau(opts: MakeTauOpts): Tau {
  const tau: Tau = {
    id: uuid(),
    text: { string: opts.text, attributes: [] },
    ignoreAlignment: false,
    isBlocked: false,
    isScriptClip: opts.isScriptClip ?? false,
  };

  tau.audioSegment = {
    offset: asRef(opts.offset ?? 0), // a clip's offset is on its own clip clock
    duration: opts.duration,
    gain: opts.gain ?? 1,
    speed: opts.speed ?? 1,
    suppressAutoMerge: opts.suppressAutoMerge ?? false,
    effects: opts.effects ?? [],
    ...(opts.mediaRefId ? { mediaRefId: opts.mediaRefId } : {}),
  };

  return tau;
}

// ─── formattedWordsToTau ─────────────────────────────────────────────────────

/** Build a Tau from a group of FormattedWords. Derives text, offset, and
 *  duration from the words. Bridges the text layer (FormattedWord) and
 *  the document model (Tau). */
export function formattedWordsToTau(
  words: FormattedWord[],
  mediaRefId: string,
  opts?: { blocked?: boolean; suppressAutoMerge?: boolean },
): Tau {
  const text = renderFormattedWords(words);
  const tau = makeTau({
    text,
    mediaRefId,
    offset: words[0].startTime,
    duration: words[words.length - 1].endTime - words[0].startTime,
    suppressAutoMerge: opts?.suppressAutoMerge ?? false,
  });
  if (opts?.blocked) tau.isBlocked = true;
  return tau;
}

// ─── makeTrack ───────────────────────────────────────────────────────────────

/**
 * Build a valid TrackComponent. Always has id and components array.
 */
export function makeTrack(type: string, components?: TrackComponent["components"]): TrackComponent {
  return {
    type,
    id: uuid(),
    components: components ?? [],
  };
}

// ─── assertMediaRefsExist ────────────────────────────────────────────────────

/**
 * Throw if any tau references a mediaRefId not in the given set.
 * Call after building/mutating taus, before adding to document.
 */
export function assertMediaRefsExist(taus: Tau[], mediaRefIds: Set<string>): void {
  for (const tau of taus) {
    const mrid = tau.audioSegment?.mediaRefId;
    if (mrid && !mediaRefIds.has(mrid)) {
      throw new Error(
        `Tau ${tau.id.substring(0, 8)} references mediaRefId ${mrid.substring(0, 8)} ` +
        `which does not exist in mediaLibrary (${mediaRefIds.size} known refs)`
      );
    }
  }
}

// ─── Marker re-anchoring ─────────────────────────────────────────────────────

const ANCHOR_TRACK_NAMES = ["noAudioTrack", "cards", "pins", "cues", "LEGACY_voiceoverMetadataTrack"] as const;

// ─── Source-time re-anchoring (batch) ────────────────────────────────────────
//
// An anchor (marker, card boundary) is a tau id + a character offset, so tau surgery strands
// it. The pair below carries it across a batch on the CLIP'S OWN clock: saved as the time,
// in the media the tau cites, of the word it sits on (via the tau's alignment), and re-placed
// on whichever surviving tau covers that time. That clock is the one thing a batch does not
// move — silence/continuer trims never remove speech, so the anchored word survives and
// lands correctly, mapping through removed intervals for free. (The first version saved a
// position along the timeline instead; a silence pass shortens the timeline, so every anchor
// landed on later content — the ratchet that pinned "The Bitter Pill" onto the last tau.)
// They run ONCE per edit batch (save before the first splice, reanchor
// after the last), so no intermediate shrunk timeline can ratchet.

/** A marker/card-boundary position saved in SOURCE coordinates before a batch
 *  of tau surgery. `component`/`timeline` are live references into the doc being
 *  edited; the batch mutates the doc in place, so these stay valid across the
 *  edit list and re-resolves. */
export interface SavedSourceAnchor {
  component: Record<string, unknown>;
  timeline: Timeline;
  /** Which kind of timeline: a composition's (its clips' words are CompWords) or a track's
   *  scene (TrackWords). */
  layer: AnchorLayer;
  trackName: string;
  /** The tau the anchor was on. When it survives the batch (e.g. an in-place
   *  edit, or the first keep of a split which reuses the id) it breaks ties
   *  between taus whose source windows overlap — cut/paste/repeat comps
   *  reference the same source-time from several taus. */
  originalTauId: string;
  /** The timeline's tau ids in order BEFORE the batch (one shared array per
   *  timeline) and the anchor tau's index in it. When the anchored word is gone
   *  the anchor is re-placed within its COMPOSITION-order neighbourhood — between
   *  the nearest surviving old predecessor and successor — never by source-time
   *  proximity across the whole timeline (see reanchorSourceAnchors). */
  oldOrder: string[];
  oldIndex: number;
  /** The media ref the anchor's tau cites, and the anchored word's time ON THAT REF'S
   *  CLOCK (sequence time for a composition clip, track time for a clip of a track's
   *  scene) — the preferred re-anchor key. */
  mediaRefId?: string;
  sourceTime?: RefT;
  /** Fallback, for when the word can't be resolved on its ref (blocked/script-clip tau, or
   *  text/alignment drift): how many seconds of clip material lie before the anchor, each
   *  clip counted at its full `duration` with speed IGNORED. This is deliberately not
   *  composition time (which divides by speed): a batch that only re-speeds clips leaves
   *  this number where it was, and would move a composition time. It is only ever compared
   *  with the same sum over the new tau list (placeByMaterialBefore). */
  materialBefore: number;
  /** Where the component sat when saved — its timeline's owner (a composition or a sequence
   *  scene, by id), anchor track and index — so a batch that spans several copy-on-write
   *  applies can find the same component in a later document (`rebindSourceAnchors`). */
  owner: { layer: AnchorLayer; id: string };
  componentIndex: number;
}

/** All timelines that can carry marker/card anchors: every composition plus
 *  every sequence scene. Over-covering is safe — an untouched timeline's taus
 *  are unchanged, so source-time re-anchoring is idempotent there. */
type AnchorLayer = "comp" | "track";

function anchorTimelines(project: ResolvedProject): { timeline: Timeline; layer: AnchorLayer; id: string }[] {
  const tls: { timeline: Timeline; layer: AnchorLayer; id: string }[] = [];
  for (const comp of project.doc.compositions ?? []) {
    if (comp.timeline) tls.push({ timeline: comp.timeline, layer: "comp", id: comp.id });
  }
  for (const scene of project.doc.sequenceScenes ?? []) {
    if (scene.timeline) tls.push({ timeline: scene.timeline, layer: "track", id: scene.id });
  }
  return tls;
}

/** Each track ref's words, as `sequenceWordsById` holds them for track refs (the last sequence
 *  over a recording wins there too). Memoised per project. */
const trackWordsMemo = new WeakMap<ResolvedProject, Map<string, TrackWord[]>>();
function trackWordsByRef(project: ResolvedProject): Map<string, TrackWord[]> {
  let m = trackWordsMemo.get(project);
  if (!m) {
    m = new Map();
    for (const seq of project.sequences) for (const t of seq.tracks) m.set(t.mediaRef.id, t.formattedWords);
    trackWordsMemo.set(project, m);
  }
  return m;
}

/** A clip's words on an anchor timeline, by its layer: a composition clip's text paired with the
 *  words of the ref it cites, a track clip's with its track's words. */
function anchorClipWords(project: ResolvedProject, layer: AnchorLayer, tau: Tau, mediaRefId: string): CompWord[] | TrackWord[] | undefined {
  if (layer === "comp") {
    const ref = project.sequenceWordsById.get(mediaRefId);
    return ref && compClipWords(tau, ref);
  }
  const ref = trackWordsByRef(project).get(mediaRefId);
  return ref && trackClipWords(tau, ref);
}

/** Map a char `location` in a tau's rendered text to the source-time of the
 *  word occupying it. `renderFormattedWords` composes each word as
 *  `formatted + trailing`, so word char-spans tile the text in order. A
 *  location past the end maps to the last word's endTime. */
function locationToSourceTime(words: FormattedWord[], location: number): RefT | undefined {
  if (words.length === 0) return undefined;
  let cursor = 0;
  for (const w of words) {
    const len = w.formatted.length + w.trailing.length;
    if (location < cursor + len) return asRef(w.startTime); // the words are the cited ref's own, so their times are on its clock
    cursor += len;
  }
  return asRef(words[words.length - 1].endTime);
}

/** Inverse: char offset in a tau's rendered text of the word covering (or, when
 *  no word covers, nearest to) `sourceTime`. A time at/after the last word's end
 *  maps to end-of-text (`textLen`). */
function sourceTimeToLocation(words: FormattedWord[], sourceTime: RefT, textLen: number): number {
  if (words.length === 0) return 0;
  const last = words[words.length - 1];
  if (sourceTime >= last.endTime) return textLen;
  let cursor = 0;
  let best = 0;
  let bestDist = Infinity;
  for (const w of words) {
    if (sourceTime >= w.startTime && sourceTime < w.endTime) return cursor;
    const dist = Math.min(Math.abs(sourceTime - w.startTime), Math.abs(sourceTime - w.endTime));
    if (dist < bestDist) { bestDist = dist; best = cursor; }
    cursor += w.formatted.length + w.trailing.length;
  }
  return best;
}

/**
 * Save every marker/card anchor across the project as a source-time position.
 * Call once before a batch of tau surgery. Falls back to comp-time for anchors
 * whose word can't be resolved to source coords.
 */
export function saveSourceAnchors(project: ResolvedProject): SavedSourceAnchor[] {
  const saved: SavedSourceAnchor[] = [];

  for (const { timeline, layer, id } of anchorTimelines(project)) {
    const taus = timeline.superTau?.taus ?? [];
    if (taus.length === 0) continue;

    // tauId → { tau, startTime } for word lookup + comp-time fallback.
    const tauInfo = new Map<string, { tau: Tau; startTime: number; index: number }>();
    const oldOrder = taus.map((t) => t.id);
    let cursor = 0;
    taus.forEach((tau, index) => {
      tauInfo.set(tau.id, { tau, startTime: cursor, index });
      cursor += tau.audioSegment?.duration ?? 0;
    });

    for (const trackName of ANCHOR_TRACK_NAMES) {
      const track = timeline[trackName];
      if (!track?.components) continue;

      for (const [componentIndex, c] of track.components.entries()) {
        const anchor = (c as { tauAnchor?: { tauId: string; location: number } }).tauAnchor;
        if (!anchor) continue;
        const info = tauInfo.get(anchor.tauId);
        if (!info) continue; // already dangling — skip

        const dur = info.tau.audioSegment?.duration ?? 0;
        const textLen = info.tau.text?.string?.length ?? 0;
        const materialBefore = info.startTime + (textLen > 0 ? anchor.location / textLen : 0) * dur;

        let mediaRefId: string | undefined;
        let sourceTime: RefT | undefined;
        const mrid = info.tau.audioSegment?.mediaRefId;
        if (mrid) {
          const words = anchorClipWords(project, layer, info.tau, mrid);
          if (words && words.length > 0) {
            const st = locationToSourceTime(words, anchor.location);
            if (st !== undefined) {
              // Clamp into the tau's OWN source window: a 50%-occupancy boundary
              // word can start just before `offset` (or end just past the tail),
              // which would otherwise miss this tau on the covering lookup and
              // snap to a wrong repeat instance. Sub-word nudge; keeps source
              // semantics.
              const lo = info.tau.audioSegment!.offset;
              const hi = lo + dur;
              mediaRefId = mrid;
              sourceTime = asRef(Math.min(Math.max(st, lo), Math.max(lo, hi - 1e-6)));
            }
          }
        }

        saved.push({
          component: c as Record<string, unknown>,
          timeline,
          layer,
          trackName,
          originalTauId: anchor.tauId,
          oldOrder,
          oldIndex: info.index,
          mediaRefId,
          sourceTime,
          materialBefore,
          owner: { layer, id },
          componentIndex,
        });
      }
    }
  }

  return saved;
}

/**
 * Point anchors saved against an EARLIER document at the same components in `project.doc`.
 * Saved anchors are live references; a copy-on-write apply (immer `share`) hands the next call
 * new objects for every touched timeline, so anchors saved before a multi-call batch would
 * re-place components of a document nobody reads any more. Rebinding goes by where each
 * component sat (owner id, anchor track, index). Valid only when nothing between the save and
 * now added, removed or reordered anchor components — which is what deferring the anchor pass
 * guarantees (applyEdits `anchorsLater` skips the one step that does: the re-place, with its
 * dangler clean and sort). Throws rather than guess when a component is not where it was.
 */
export function rebindSourceAnchors(project: ResolvedProject, saved: readonly SavedSourceAnchor[]): SavedSourceAnchor[] {
  const byOwner = new Map(anchorTimelines(project).map((t) => [`${t.layer}:${t.id}`, t.timeline]));
  return saved.map((s) => {
    const timeline = byOwner.get(`${s.owner.layer}:${s.owner.id}`);
    const component = (timeline?.[s.trackName as (typeof ANCHOR_TRACK_NAMES)[number]]?.components?.[s.componentIndex]) as Record<string, unknown> | undefined;
    const was = s.component.id;
    if (!timeline || !component || (was !== undefined && component.id !== was)) {
      throw new Error(`rebindSourceAnchors: ${s.trackName}[${s.componentIndex}] of ${s.owner.layer} ${s.owner.id} is not the component that was saved`);
    }
    return { ...s, timeline, component };
  });
}

/** Place one anchor by source-time onto the tau (same mediaRef) whose source
 *  window covers it, or — when the word is genuinely gone (e.g. a strike) — the
 *  nearest surviving tau (unless `coverOnly`). Returns false if there is no target. */
function placeBySourceTime(
  project: ResolvedProject,
  layer: AnchorLayer,
  taus: Tau[],
  anchor: { tauId: string; location: number },
  mediaRefId: string,
  sourceTime: RefT,
  originalTauId: string,
  coverOnly = false,
): boolean {
  let covering: Tau | undefined;
  let nearest: Tau | undefined;
  let nearestDist = Infinity;
  for (const tau of taus) {
    const as = tau.audioSegment;
    if (!as || as.mediaRefId !== mediaRefId) continue;
    const start = as.offset;
    const end = as.offset + as.duration;
    if (sourceTime >= start && sourceTime < end) {
      // Prefer the surviving original tau when several windows overlap this
      // source-time (repeat/cut-paste comps); otherwise take the first cover.
      if (tau.id === originalTauId) { covering = tau; break; }
      if (!covering) covering = tau;
      continue;
    }
    const dist = sourceTime < start ? start - sourceTime : sourceTime - end;
    if (dist < nearestDist) { nearestDist = dist; nearest = tau; }
  }

  const target = covering ?? (coverOnly ? undefined : nearest);
  if (!target) return false;

  const words = anchorClipWords(project, layer, target, mediaRefId);
  anchor.tauId = target.id;
  anchor.location = words && words.length > 0
    ? sourceTimeToLocation(words, sourceTime, target.text?.string?.length ?? 0)
    : 0;
  return true;
}

/** Fallback placement for anchors without a resolvable position on their ref
 *  (script-clip / blocked taus, or text-alignment drift). When the original tau
 *  still exists — which includes every untouched timeline — the anchor stays put
 *  (idempotent; only its location is clamped). Otherwise it goes to the tau holding the
 *  same amount of clip material before it (SavedSourceAnchor.materialBefore — speed
 *  ignored on both sides), clamped to the end of the last tau. */
function placeByMaterialBefore(
  taus: Tau[],
  anchor: { tauId: string; location: number },
  materialBefore: number,
  originalTauId: string,
): boolean {
  if (taus.length === 0) return false;

  const original = taus.find((t) => t.id === originalTauId);
  if (original) {
    anchor.tauId = original.id;
    anchor.location = Math.min(anchor.location, original.text?.string?.length ?? 0);
    return true;
  }

  let cursor = 0;
  const ranges = taus.map((tau) => {
    const dur = tau.audioSegment?.duration ?? 0;
    const r = { tau, start: cursor, end: cursor + dur, dur, textLen: tau.text?.string?.length ?? 0 };
    cursor += dur;
    return r;
  });

  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    if (materialBefore >= r.start && (materialBefore < r.end || i === ranges.length - 1)) {
      anchor.tauId = r.tau.id;
      const frac = r.dur > 0 ? Math.max(0, Math.min(1, (materialBefore - r.start) / r.dur)) : 0;
      anchor.location = Math.round(frac * r.textLen);
      return true;
    }
  }

  const last = ranges[ranges.length - 1];
  anchor.tauId = last.tau.id;
  anchor.location = last.textLen;
  return true;
}

/**
 * Where a saved anchor's tau used to sit, expressed in the NEW timeline: the index of the
 * nearest old predecessor that survived (`prev`), of the nearest old successor that survived
 * (`next`), and the slice of new taus strictly between them — the anchor's own tau if it
 * survived, the pieces it was split into, or nothing when it was deleted outright.
 */
function neighbourhood(
  s: SavedSourceAnchor,
  newIndex: Map<string, number>,
  count: number,
): { prev?: number; next?: number; lo: number; hi: number } {
  let prev: number | undefined;
  for (let i = s.oldIndex - 1; i >= 0 && prev === undefined; i--) prev = newIndex.get(s.oldOrder[i]);
  let next: number | undefined;
  for (let i = s.oldIndex + 1; i < s.oldOrder.length && next === undefined; i++) next = newIndex.get(s.oldOrder[i]);
  return { prev, next, lo: prev === undefined ? 0 : prev + 1, hi: next === undefined ? count - 1 : next - 1 };
}

/**
 * Re-anchor saved positions after a batch of tau surgery. Prefers source-time
 * placement (correct across removed intervals); falls back to comp-time when the
 * anchor had no resolvable source position. Cleans danglers, restores component
 * order and enforces tiebreakers on every touched timeline. Returns anchors re-placed.
 *
 * Source-time placement is confined to the anchor's COMPOSITION-order neighbourhood
 * (`neighbourhood`): the taus between its nearest surviving old neighbours. A
 * composition assembled from retakes plays the source out of order, so "the nearest
 * surviving tau by source time" across the whole timeline is not "the tau next to
 * where this was" — on a real video project (2026-09-25) an edit removed the
 * paragraph the heading "5. Definition" sat on (a take from src 265 s), and the
 * fallback picked src 464 s, a paragraph of the NEXT section, over the true
 * neighbour at src 2009 s. The heading landed after that section's own heading and
 * Descript rejected the document ("Components are in incorrect order"). Within the
 * neighbourhood the same source-time rules apply (covering tau, else nearest — the
 * struck-word case); when the neighbourhood holds nothing usable the anchor moves to
 * the surviving successor's start (a deleted first paragraph hands its heading to the
 * next one), else to the surviving predecessor's end, and only with no surviving
 * neighbour at all does the whole timeline count.
 */
export function reanchorSourceAnchors(project: ResolvedProject, saved: SavedSourceAnchor[]): number {
  let reanchored = 0;
  const indexes = new Map<Timeline, Map<string, number>>();

  for (const s of saved) {
    const anchor = (s.component as { tauAnchor?: { tauId: string; location: number } }).tauAnchor;
    if (!anchor) continue;
    const taus = s.timeline.superTau?.taus ?? [];
    if (taus.length === 0) continue;

    let placed = false;
    if (s.mediaRefId !== undefined && s.sourceTime !== undefined) {
      let newIndex = indexes.get(s.timeline);
      if (!newIndex) indexes.set(s.timeline, (newIndex = new Map(taus.map((t, i) => [t.id, i]))));
      const n = neighbourhood(s, newIndex, taus.length);
      const within = n.hi >= n.lo ? taus.slice(n.lo, n.hi + 1) : [];
      placed = within.length > 0 && placeBySourceTime(project, s.layer, within, anchor, s.mediaRefId, s.sourceTime, s.originalTauId);
      // A neighbour that now COVERS the word absorbed the anchor's tau (a contiguous merge
      // widens the head over it): the word is there, so the anchor goes on it.
      if (!placed) {
        const sides = [n.prev, n.next].filter((i): i is number => i !== undefined).map((i) => taus[i]);
        placed = sides.length > 0 && placeBySourceTime(project, s.layer, sides, anchor, s.mediaRefId, s.sourceTime, s.originalTauId, true);
      }
      if (!placed && n.next !== undefined) {
        anchor.tauId = taus[n.next].id;
        anchor.location = 0;
        placed = true;
      } else if (!placed && n.prev !== undefined) {
        anchor.tauId = taus[n.prev].id;
        anchor.location = taus[n.prev].text?.string?.length ?? 0;
        placed = true;
      }
      if (!placed) placed = placeBySourceTime(project, s.layer, taus, anchor, s.mediaRefId, s.sourceTime, s.originalTauId);
    }
    if (!placed) {
      placed = placeByMaterialBefore(taus, anchor, s.materialBefore, s.originalTauId);
    }
    if (placed) reanchored++;
  }

  // Danglers/ties can only arise on timelines we touched; clean every one.
  for (const { timeline } of anchorTimelines(project)) {
    cleanDanglingAnchors(timeline);
    restoreComponentOrder(timeline);
    pinStartCard(timeline);
    ensureComponentTiebreakers(timeline);
  }

  return reanchored;
}

/**
 * Put a timeline's anchor tracks into Descript's component order (lib/component-order.ts):
 * a stable sort by resolved anchor time, then `ensureComponentTiebreakers` so a component
 * the sort carried past a higher tiebreaker gets a strictly greater one. Anchors are never
 * touched. Idempotent and a no-op on an ordered timeline. The last word after any pass that
 * moves anchors, and the body of the `sortCompositionComponents` edit.
 * Returns the number of components that changed position.
 */
export function restoreComponentOrder(timeline: Timeline, tracks: readonly OrderedTrack[] = ORDERED_TRACKS): number {
  let moved = 0;
  for (const track of tracks) moved += sortTrackComponents(timeline, track);
  ensureComponentTiebreakers(timeline);
  return moved;
}

/**
 * Pin a composition's START card back onto its first tau after re-anchoring.
 *
 * Descript's `oA` validator requires the first card boundary of every composition
 * to sit on taus[0] @ location 0 (see ensureCompositionStartCards). Source-time
 * placement above puts each card where its WORD now lives — correct for every
 * card except the start card when a split leaves wordless taus ahead of the
 * first word: speed-silence on a recording with 0.74s of leading silence
 * (2026-09-03, Beyond the Hyperscalers) split that lead into two pad/sped
 * slivers, the first word landed on piece 2, and the start card followed it
 * there — validateDocumentDeep then refused the save. The start card is
 * structural, not a word anchor: it always means "composition start".
 * Idempotent; a no-op when the card is already on taus[0] @ 0.
 */
function pinStartCard(timeline: Timeline): void {
  const taus = timeline.superTau?.taus ?? [];
  const first = timeline.cards?.components?.[0] as { tauAnchor?: { tauId: string; location: number } } | undefined;
  if (taus.length === 0 || !first?.tauAnchor) return;
  first.tauAnchor.tauId = taus[0].id;
  first.tauAnchor.location = 0;
}

// ─── ensureComponentTiebreakers ──────────────────────────────────────────────

/**
 * Defensive pass after re-anchoring: Descript's component-order validator
 * (getAreComponentsOrdered, 76768.js gP → 93399.js aU/N) treats two
 * components on the same (tauId, location, offsetFromBaseTime) with EQUAL
 * sortTiebreaker as unorderable → DocumentInvalidError at load, and every
 * subsequent UI edit fails. Reanchoring can produce exactly that tie: the
 * end-of-timeline fallback in reanchorPositions collapses multiple late
 * anchors onto the last tau, and components built with identical tiebreakers
 * (historical card boundaries were all 0.002) then tie exactly.
 *
 * Walks each anchor track in array order and bumps any component that shares
 * its predecessor's (tauId, location, offsetFromBaseTime) but does not have a
 * strictly greater sortTiebreaker. Also enforces gP's global requirement that
 * tiebreakers never DECREASE across the array.
 * Returns the number of components bumped.
 */
export function ensureComponentTiebreakers(timeline: Timeline): number {
  let bumped = 0;
  for (const trackName of ANCHOR_TRACK_NAMES) {
    const track = timeline[trackName];
    if (!track?.components) continue;
    let prev: { tauId?: string; location?: number; offset?: number; tb: number } | null = null;
    for (const c of track.components) {
      const comp = c as { tauAnchor?: { tauId: string; location: number }; offsetFromBaseTime?: number; sortTiebreaker?: number };
      const cur = {
        tauId: comp.tauAnchor?.tauId,
        location: comp.tauAnchor?.location,
        offset: comp.offsetFromBaseTime ?? 0,
        tb: comp.sortTiebreaker ?? 0,
      };
      if (prev) {
        const samePos = cur.tauId === prev.tauId && cur.location === prev.location && cur.offset === prev.offset;
        const needStrict = samePos && cur.tb <= prev.tb;
        const needMonotonic = cur.tb < prev.tb;
        if (needStrict || needMonotonic) {
          cur.tb = prev.tb + 0.001;
          comp.sortTiebreaker = cur.tb;
          bumped++;
        }
      }
      prev = cur;
    }
  }
  return bumped;
}

// ─── cleanDanglingAnchors ────────────────────────────────────────────────────

/**
 * Remove components whose tauAnchor references a tau that no longer exists.
 * Call after any mutation that splits/removes taus.
 * Returns the number of components removed.
 */
export function cleanDanglingAnchors(timeline: Timeline): number {
  const tauIds = new Set((timeline.superTau?.taus || []).map(t => t.id));
  let removed = 0;

  for (const trackName of ANCHOR_TRACK_NAMES) {
    const track = timeline[trackName];
    if (!track?.components) continue;

    const before = track.components.length;
    const kept = track.components.filter(c => {
      const anchor = (c as { tauAnchor?: { tauId: string } }).tauAnchor;
      return !anchor || tauIds.has(anchor.tauId);
    });
    // Reassign only when something went: an untouched array keeps its reference, so an immer
    // draft stays clean and the commit diff can match the timeline by reference (a sequence
    // delete otherwise rewrote every later track scene field by field into the one before it).
    if (kept.length === before) continue;
    track.components = kept;
    removed += before - kept.length;
  }

  return removed;
}

// ─── invalidateAlignment ─────────────────────────────────────────────────────

/**
 * Clear isAlignmentValid, so the document does not claim what an edit may have changed. The app
 * checks the text whatever the flag says (docs/document-format.md, "What the app checks").
 * Call after any mutation that changes tau text or offsets.
 */
export function invalidateAlignment(doc: DescriptDocument): void {
  if (doc.validity) {
    doc.validity.isAlignmentValid = false;
  }
}

// ─── resolveProject ─────────────────────────────────────────────────────────

/** Maximum allowed duration for a single alignment word. Real STT words are
 *  well under 1s; anything larger is corrupt data (typically the recognizer
 *  failed to terminate the word boundary across a pause/cross-talk and the
 *  word's endTime jumped to the next word's start). */
export const MAX_WORD_DURATION = 2.0;

/** Where an alignment word really ends at the latest, whatever its stored end says. */
export const clampedEnd = (w: { startTime: number; endTime: number }): number => Math.min(w.endTime, w.startTime + MAX_WORD_DURATION);

/** Clamp degenerate alignment word endTimes in place. Two clamps:
 *  1. Cap any word's duration at MAX_WORD_DURATION (catches corrupt STT data
 *     where a word's endTime jumped far past its real boundary — e.g. across
 *     a long cross-talk pause where the recognizer never terminated cleanly).
 *  2. Ensure endTime never exceeds the next word's startTime.
 *  Idempotent.
 *
 *  SAFE under the alignment-text invariant (validity-and-drift.md): only
 *  endTime values change; word count and content stay identical, so all
 *  paired text in transcripts/comp taus continues to lJ-pair correctly.
 *  Verified on this project's per-track transcripts via per-track-lj-check
 *  scratch script. */
function clampAlignmentEndTimes(alignment: { startTime: number; endTime: number }[]): void {
  for (let i = 0; i < alignment.length; i++) {
    const w = alignment[i];
    if (w.endTime - w.startTime > MAX_WORD_DURATION) {
      w.endTime = w.startTime + MAX_WORD_DURATION;
    }
    if (i + 1 < alignment.length && w.endTime > alignment[i + 1].startTime) {
      w.endTime = alignment[i + 1].startTime;
    }
  }
}

/** Would `clampAlignmentEndTimes` write anything? Read-only: true when some word trips either
 *  test. When none does, the clamp is a no-op (each write is guarded by its own test, and the
 *  first never fires, so the second sees the original values). */
function alignmentNeedsClamp(alignment: readonly { startTime: number; endTime: number }[]): boolean {
  for (let i = 0; i < alignment.length; i++) {
    const w = alignment[i];
    if (w.endTime - w.startTime > MAX_WORD_DURATION) return true;
    if (i + 1 < alignment.length && w.endTime > alignment[i + 1].startTime) return true;
  }
  return false;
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

/**
 * Resolve a raw Descript document into typed structures.
 *
 * Returns pointers into the original doc (not copies) — mutations go straight
 * through to the underlying document.
 *
 * `opts.formattedWordsFrom` — compute every `formattedWords` array from the
 * (usually PLAIN) `wordsDoc`'s corresponding taus + alignment, looked up by id,
 * instead of from `doc`. The pairing walks the ~28k/54k-word alignment arrays and
 * reads tau bounds per word; over an immer draft each of those reads is a proxy
 * trap (~5× slower — resolveProject 94ms plain → 496ms drafted). When the caller
 * knows `doc` is an unmutated draft whose plain twin `wordsDoc` carries identical
 * alignment/taus (the entry resolve of an edit batch, before any splice), reading
 * the words off the plain twin yields a BYTE-IDENTICAL resolved project with none
 * of the proxy tax. Only valid while `doc` and `wordsDoc` agree on the words —
 * i.e. before mutation; never pass it for a post-edit re-resolve.
 */
/**
 * A sequence's user-facing name. Refs made in the app carry `name`; refs made by
 * create-project / add-media carry `displayName` (and the combined transcript's name).
 * Select sequences by this, never by `mediaRef.name` alone.
 */
export function sequenceLabel(s: ResolvedSequence): string {
  return s.mediaRef.name || (s.mediaRef as { displayName?: string }).displayName || s.transcript?.name || "";
}

/** The sequence with tracks a command names: by label, an exact match first, then the first
 *  whose label contains `name` (case ignored); without a name, the first sequence with tracks. */
export function sequenceWithTracks(project: ResolvedProject, name?: string): ResolvedSequence {
  const withTracks = project.sequences.filter((s) => s.tracks.length > 0);
  const q = name?.toLowerCase();
  const seq = q ? (withTracks.find((s) => sequenceLabel(s).toLowerCase() === q) ?? withTracks.find((s) => sequenceLabel(s).toLowerCase().includes(q))) : withTracks[0];
  if (!seq) throw new Error(q ? `no sequence with tracks matching "${name}"` : "no sequence with tracks");
  return seq;
}

/** Define `key` on `obj` as a value computed on first read (then cached). */
function lazyProp<T extends object, K extends keyof T>(obj: T, key: K, compute: () => T[K]): void {
  Object.defineProperty(obj, key, {
    enumerable: true,
    configurable: true,
    get() {
      const v = compute();
      Object.defineProperty(obj, key, { value: v, enumerable: true, configurable: true, writable: true });
      return v;
    },
    set(v) {
      Object.defineProperty(obj, key, { value: v, enumerable: true, configurable: true, writable: true });
    },
  });
}

/** A sequence scene's media is a track's source ref; a ref with trackSceneIds is a sequence's. */
const trackRef = (r: MediaRef): ResolvedTrack["mediaRef"] => r as ResolvedTrack["mediaRef"];
const seqRef = (r: MediaRef): ResolvedSequence["mediaRef"] => r as ResolvedSequence["mediaRef"];

/** A track's own alignment paired with its text: TRACK time, by definition of a track. */
const trackWordsOf = (taus: Tau[], alignment: RawWord[]): TrackWord[] =>
  formattedWordsForTrack(taus, alignment);

/** `lazyWords` — pair text with timing (formattedWords, for every track, sequence and
 *  composition) only when something reads it. That pairing is two thirds of a resolve on a
 *  long project, and a batch that makes many track edits before one rebuild (the spread batch)
 *  never reads it in between. */
export function resolveProject(
  doc: DescriptDocument,
  opts?: { formattedWordsFrom?: DescriptDocument; lazyWords?: boolean; scope?: SequenceScope },
): ResolvedProject {
  const lazyWords = !!opts?.lazyWords;
  // `scope`: resolve as if every twin of a chosen sequence were not there (lib/sequence-twins.ts).
  const scope = opts?.scope;
  const drops = scopeDrops(doc, scope);
  const mediaRefs = doc.mediaLibrary?.mediaRefs || [];
  const seqScenes = doc.sequenceScenes || [];
  const transcripts = doc.transcripts || [];

  // Plain-twin word source: id-keyed lookups into wordsDoc for the formattedWords
  // pairing inputs (see opts.formattedWordsFrom). Structure (which scenes/refs/comps
  // exist, and the returned node pointers) still comes from `doc`.
  const wordsDoc = opts?.formattedWordsFrom;
  const wScenes = wordsDoc ? new Map((wordsDoc.sequenceScenes || []).map((s) => [s.id, s])) : null;
  const wRefs = wordsDoc ? new Map((wordsDoc.mediaLibrary?.mediaRefs || []).map((r) => [r.id, r])) : null;
  const wComps = wordsDoc ? new Map((wordsDoc.compositions || []).map((c) => [c.id, c])) : null;
  const wTranscriptByRef = wordsDoc ? new Map<string, import("./types.js").Timeline["superTau"]["taus"]>() : null;
  if (wordsDoc && wTranscriptByRef) {
    for (const tr of wordsDoc.transcripts || []) {
      const rid = tr.timeline?.superTau?.taus?.find((x) => x.audioSegment?.mediaRefId)?.audioSegment?.mediaRefId;
      const taus = tr.timeline?.superTau?.taus;
      if (rid && taus) wTranscriptByRef.set(rid, taus);
    }
  }

  // Clean degenerate alignment data (corrupt word endTimes from upstream STT)
  // once at load time so all downstream consumers see sane bounds.
  // With a plain twin (same words, by the formattedWordsFrom contract) the clamp's no-op
  // verdict is read off the twin: the clamp writes nothing unless a word trips one of its two
  // tests, so a twin array that trips neither means the draft's walk — a proxy trap per read,
  // every word of every recording, on every batched apply — would change nothing.
  for (const ref of mediaRefs) {
    const a = ref.voiceover?.metadata?.alignment;
    if (!a || a.length === 0) continue;
    const twin = wRefs?.get(ref.id)?.voiceover?.metadata?.alignment;
    if (twin && twin !== a && twin.length === a.length && !alignmentNeedsClamp(twin)) continue;
    clampAlignmentEndTimes(a);
  }

  // Heal any non-integer tauAnchor.location values from legacy reanchor.
  clampComponentLocations(doc);

  // Build tracks: pair each sequenceScene with its transcript and mediaRef
  const tracks: ResolvedTrack[] = [];
  for (const scene of seqScenes) {
    if (drops.sceneIds.has(scene.id)) continue;
    // Non-co-timed tracks have a leading spacer before the first audio tau — use
    // the first tau that actually carries audio, not blindly taus[0].
    const refId = scene.timeline?.superTau?.taus
      ?.find((t) => t.audioSegment?.mediaRefId)?.audioSegment?.mediaRefId;
    if (!refId) continue;

    const mediaRef = mediaRefs.find((r) => r.id === refId);
    if (!mediaRef) continue;

    const alignment = mediaRef.voiceover?.metadata?.alignment;
    if (!alignment || alignment.length === 0) continue;

    const transcript = transcripts.find((t) => {
      const tRefId = t.timeline?.superTau?.taus?.find((tau) => tau.audioSegment?.mediaRefId)?.audioSegment?.mediaRefId;
      return tRefId === refId;
    });
    if (!transcript) continue;

    const taus = scene.timeline.superTau.taus;
    // formattedWords pairing off the plain twin when provided (identical values, no proxy tax).
    const wTaus = wScenes?.get(scene.id)?.timeline?.superTau?.taus ?? taus;
    // A source ref's alignment is the recording's own words (layer 1).
    const raw = asRawWords(alignment);
    const wAlign = asRawWords(wRefs?.get(mediaRef.id)?.voiceover?.metadata?.alignment ?? alignment);
    if (lazyWords) {
      const t = { scene, transcript, mediaRef: trackRef(mediaRef), alignment: raw } as ResolvedTrack;
      lazyProp(t, "formattedWords", () => trackWordsOf(wTaus, wAlign));
      tracks.push(t);
    } else {
      tracks.push({ scene, transcript, mediaRef: trackRef(mediaRef), alignment: raw, formattedWords: trackWordsOf(wTaus, wAlign) });
    }
  }

  // Find all sequences (combined refs): mediaRefs with audio.trackSceneIds
  const sequences: ResolvedSequence[] = [];
  const combinedRefs = mediaRefs.filter((r: MediaRef) => r.audio?.trackSceneIds && r.audio.trackSceneIds.length > 0 && !drops.seqRefIds.has(r.id));
  for (const combinedRef of combinedRefs) {
    const alignment = combinedRef.voiceover?.metadata?.alignment;
    const transcript = transcripts.find((t) => {
      const tRefId = t.timeline?.superTau?.taus?.[0]?.audioSegment?.mediaRefId;
      return tRefId === combinedRef.id;
    });
    if (transcript && alignment && alignment.length > 0) {
      // Resolve constituent tracks from trackSceneIds
      const trackSceneIds = new Set(combinedRef.audio!.trackSceneIds);
      const seqTracks = tracks.filter((t) => trackSceneIds.has(t.scene.id));
      // Prefer Descript's stored sequence alignment as the source for sequence
      // formattedWords. The transcript's taus carry the rendered text Descript
      // produced when it built that alignment, so pairing them is exact.
      // Falls back to merge-based dedup of per-track formattedWords when the
      // transcript can't be paired (drift in legacy projects).
      const transcriptTaus = transcript.timeline?.superTau?.taus || [];
      const wTranscriptTaus = wTranscriptByRef?.get(combinedRef.id) ?? transcriptTaus;
      const wCombinedAlign = wRefs?.get(combinedRef.id)?.voiceover?.metadata?.alignment ?? alignment;
      const seqWords = (): { words: SeqWord[]; derived: boolean } => {
        let seqFormattedWords = sequenceWordsFromStored(wTranscriptTaus, wCombinedAlign);
        // Pairing failed: the combined transcript text and the stored combined
        // alignment disagree. That is damage, not a normal state — measured across
        // 33 sequences of real project history it fired on exactly one, the
        // `122_roundtrip-lab` project whose editor-crash was root-caused in July.
        // The commit that added this path (6cab323) justified it as "drift in
        // legacy projects"; no healthy legacy project has ever hit it.
        //
        // We still roll up from the tracks rather than throwing, because
        // resolveProject is the loader for `lint` and `info` — the tools whose job
        // is to inspect exactly these projects. But the result is flagged, because
        // the previous behaviour silently handed a derived roll-up to callers that
        // believed they were reading stored state, which is the same failure that
        // let one episode's divergence hide behind a clean-looking `dump --sequence`.
        const wordsAreDerived = seqFormattedWords.length === 0;
        if (wordsAreDerived) {
          seqFormattedWords = formattedWordsForSequence(
            seqTracks.map(t => ({
              formattedWords: t.formattedWords,
              taus: (wScenes?.get(t.scene.id)?.timeline?.superTau?.taus ?? t.scene.timeline.superTau.taus),
              energies: (wRefs?.get(t.mediaRef.id)?.audio?.energies ?? t.mediaRef.audio?.energies),
              // The same doc as the clips: the twin's recording when there is one (plainTrackInputs).
              alignment: asRawWords(wRefs?.get(t.mediaRef.id)?.voiceover?.metadata?.alignment ?? t.alignment),
            })),
          );
        }
        return { words: seqFormattedWords, derived: wordsAreDerived };
      };
      if (lazyWords) {
        const sq = { mediaRef: seqRef(combinedRef), transcript, alignment, tracks: seqTracks } as ResolvedSequence;
        let memo: { words: SeqWord[]; derived: boolean } | null = null;
        const get = () => (memo ??= seqWords());
        lazyProp(sq, "formattedWords", () => get().words);
        lazyProp(sq, "wordsAreDerived", () => get().derived);
        sequences.push(sq);
      } else {
        const w = seqWords();
        sequences.push({ mediaRef: seqRef(combinedRef), transcript, alignment, tracks: seqTracks, formattedWords: w.words, wordsAreDerived: w.derived });
      }
    }
  }

  // Build voice map: voice.id and voice.speakerId both resolve to name
  const voices = doc.voices || [];
  const voiceById = new Map<string, string>();
  for (const v of voices) {
    voiceById.set(v.id, v.name);
    if (v.speakerId) voiceById.set(v.speakerId, v.name);
  }
  const voiceMap: ResolvedVoiceMap = { voices, byId: voiceById };

  // Build sequence words map for composition routing.
  // Combined refs → sequence formattedWords (sequence time).
  // Per-track refs → track formattedWords (source time), so composition taus
  // referencing per-track mediaRefs get words matching their source-time offsets.
  let wordsByIdMemo: Map<string, RefWords> | null = null;
  const wordsById = (): Map<string, RefWords> => {
    if (wordsByIdMemo) return wordsByIdMemo;
    const m = new Map<string, RefWords>();
    for (const seq of sequences) {
      m.set(seq.mediaRef.id, seq.formattedWords);
      for (const t of seq.tracks) {
        m.set(t.mediaRef.id, t.formattedWords);
      }
    }
    return (wordsByIdMemo = m);
  };

  // Build enriched compositions
  const mediaRefById = new Map(mediaRefs.map(r => [r.id, r]));
  // A composition that plays a left-out twin is left out with it.
  const inScope = (comp: Composition) =>
    drops.seqRefIds.size === 0 || !(comp.timeline?.superTau?.taus ?? []).some((t) => drops.seqRefIds.has(t.audioSegment?.mediaRefId ?? ""));
  const compositions: ResolvedComposition[] = (doc.compositions || []).filter(inScope).map(comp => {
    const taus = comp.timeline?.superTau?.taus || [];
    let duration = 0;
    const sourceRefs = new Map<string, MediaRef>();
    for (const tau of taus) {
      duration += renderedDuration(tau.audioSegment);
      const mrid = tau.audioSegment?.mediaRefId;
      if (mrid && !sourceRefs.has(mrid)) {
        const ref = mediaRefById.get(mrid);
        if (ref) sourceRefs.set(mrid, ref);
      }
    }
    const wCompTaus = wComps?.get(comp.id)?.timeline?.superTau?.taus ?? taus;
    if (lazyWords) {
      const rc = { composition: comp, taus, duration, sourceRefs } as ResolvedComposition;
      lazyProp(rc, "formattedWords", () => formattedWordsForComposition(wCompTaus, wordsById()));
      return rc;
    }
    const compFormattedWords = formattedWordsForComposition(wCompTaus, wordsById());
    return { composition: comp, taus, duration, sourceRefs, formattedWords: compFormattedWords };
  });

  // Standalone media: not part of any sequence, not a global asset
  const sequenceRefIds = new Set<string>();
  for (const seq of sequences) {
    sequenceRefIds.add(seq.mediaRef.id);
    for (const t of seq.tracks) sequenceRefIds.add(t.mediaRef.id);
  }
  const standaloneMedia = mediaRefs.filter(
    r => !sequenceRefIds.has(r.id) && !drops.seqRefIds.has(r.id) && (r.audio || r.video) && !r.isGlobalAsset
  );

  if (lazyWords) {
    const rp = { sequences, tracks, compositions, voiceMap, mediaRefById, standaloneMedia, doc, ...(scope ? { scope } : {}) } as ResolvedProject;
    lazyProp(rp, "sequenceWordsById", wordsById);
    return rp;
  }
  return {
    sequences,
    tracks,
    compositions,
    voiceMap,
    mediaRefById,
    sequenceWordsById: wordsById(),
    standaloneMedia,
    doc,
    ...(scope ? { scope } : {}),
  };
}
