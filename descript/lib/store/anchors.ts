/**
 * anchors.ts — where markers, layers and cards sit, kept through a batch of edits.
 *
 *   in      the project before the batch (`saveSourceAnchors`) and after it (`reanchorSourceAnchors`)
 *   out     each component on the clip that now holds its word, every track in the app's order
 *   owns    what an anchor remembers, where it goes when its clip is cut, moved or gone, and the
 *           dropping of components with no clip left
 *   not     which edits ran, and what the order is (component-order.ts says)
 */
import { asTrackTau } from "../coordinate-clock.js";
import type { CardBoundaryComponent, DescriptDocument, FormattedWord, ResolvedProject, Tau, Timeline, TrackComponent } from "../types.js";
import { isAudioTau } from "../types.js";
import { refLookup, type RefOf } from "../app-clips.js";
import { asRef, type RefT } from "../clock-types.js";
import { compClipWords } from "../comp-words.js";
import { ANCHOR_TRACK_NAMES, ORDERED_TRACKS, clipIndex, sortTrackComponents, type OrderedScene, type OrderedTrack } from "../component-order.js";
import { ALL_SCENES, documentScenes } from "../doc-scenes.js";
import { pinnedSceneIds, unplayedPinScenes } from "../pinned-scenes.js";
import { trackClipWords } from "../resolve-formatted-words.js";
import type { CompWord, TrackWord } from "../text-layer.js";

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
  /** Set on a component the batch itself added: its clip as it was then. While the clip is still
   *  that, the component stays exactly where the edit put it. */
  addedOn?: { text: string; offset?: number; duration?: number };
}

/** All timelines that can carry marker/card anchors: every composition plus
 *  every sequence scene. Over-covering is safe — an untouched timeline's taus
 *  are unchanged, so source-time re-anchoring is idempotent there. */
type AnchorLayer = "comp" | "track";

function anchorTimelines(project: ResolvedProject): { type?: string; timeline: Timeline; layer: AnchorLayer; id: string }[] {
  const tls: { type?: string; timeline: Timeline; layer: AnchorLayer; id: string }[] = [];
  for (const comp of project.doc.compositions ?? []) {
    if (comp.timeline) tls.push({ type: "composition", timeline: comp.timeline, layer: "comp", id: comp.id });
  }
  for (const scene of project.doc.sequenceScenes ?? []) {
    if (scene.timeline) tls.push({ type: "sequence", timeline: scene.timeline, layer: "track", id: scene.id });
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
  return ref && trackClipWords(asTrackTau(tau), ref);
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
        if (isAudioTau(info.tau)) {
          const mrid = info.tau.audioSegment.mediaRefId;
          const words = anchorClipWords(project, layer, info.tau, mrid);
          if (words && words.length > 0) {
            const st = locationToSourceTime(words, anchor.location);
            if (st !== undefined) {
              // Clamp into the tau's OWN source window: a 50%-occupancy boundary
              // word can start just before `offset` (or end just past the tail),
              // which would otherwise miss this tau on the covering lookup and
              // snap to a wrong repeat instance. Sub-word nudge; keeps source
              // semantics.
              const lo = info.tau.audioSegment.offset;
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

const clipNow = (t: Tau): NonNullable<SavedSourceAnchor["addedOn"]> => ({ text: t.text?.string ?? "", offset: t.audioSegment?.offset, duration: t.audioSegment?.duration });

/** The anchors of components that are not among `saved`: those the batch has added since. */
export function saveNewAnchors(project: ResolvedProject, saved: readonly SavedSourceAnchor[]): SavedSourceAnchor[] {
  const key = (s: SavedSourceAnchor) => `${s.owner.id} ${s.trackName} ${s.component.id as string}`;
  const had = new Set(saved.map(key));
  return saveSourceAnchors(project)
    .filter((s) => !had.has(key(s)))
    .map((s) => ({ ...s, addedOn: clipNow(s.timeline.superTau.taus[s.oldIndex]) }));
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

    let newIndex = indexes.get(s.timeline);
    if (!newIndex) indexes.set(s.timeline, (newIndex = new Map(taus.map((t, i) => [t.id, i]))));
    const original: Tau | undefined = taus[newIndex.get(s.originalTauId) ?? -1];
    if (s.addedOn && original) {
      const { text, offset, duration } = clipNow(original);
      if (text === s.addedOn.text && offset === s.addedOn.offset && duration === s.addedOn.duration) continue;
    }

    let placed = false;
    if (s.mediaRefId !== undefined && s.sourceTime !== undefined) {
      // A clip that still holds the word keeps the component, wherever the clip was moved to. The
      // first card is the composition's start, not a place on its clip: the next clip takes it.
      const isStart = s.trackName === "cards" && s.componentIndex === 0;
      if (original && !isStart) placed = placeBySourceTime(project, s.layer, [original], anchor, s.mediaRefId, s.sourceTime, s.originalTauId, true);
      if (placed) {
        reanchored++;
        continue;
      }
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
  const refOf = refLookup(project.doc);
  const dropped: AnchoredComponent[] = [];
  for (const scene of anchorTimelines(project)) {
    const { timeline } = scene;
    dropped.push(...cleanDanglingAnchors(timeline));
    restoreComponentOrder(scene, refOf);
    pinStartCard(timeline);
    ensureComponentTiebreakers(timeline);
  }
  if (dropped.length > 0) forgetComponents(project.doc, dropped);

  return reanchored;
}

type AnchoredComponent = TrackComponent["components"][number];

/** Take out what still names components that are gone: a layer's place in the layer order, a layer's
 *  end on a card, the cues of a card's layers, and the scenes of layers that nothing plays now. */
function forgetComponents(doc: DescriptDocument, gone: readonly AnchoredComponent[]): void {
  const ids = new Set(gone.map((c) => c.id as string));
  const cardLayers = new Set(gone.flatMap((c) => (c as Partial<CardBoundaryComponent>).layers ?? []).map((l) => l.id));
  for (const { scene } of documentScenes(doc, ALL_SCENES)) {
    const { timeline } = scene as { timeline?: Timeline & { layerOrder?: string[] } };
    if (timeline?.layerOrder?.some((id) => ids.has(id))) timeline.layerOrder = timeline.layerOrder.filter((id) => !ids.has(id));
    for (const c of timeline?.pins?.components ?? []) {
      const end = (c as { endAnchor?: { type?: string; cardBoundaryId?: string } }).endAnchor;
      if (end?.cardBoundaryId && ids.has(end.cardBoundaryId)) (c as { endAnchor?: unknown }).endAnchor = { type: "endOfComposition" };
    }
    const cued = scene as { storyboardCues?: { anchor?: { layerId?: string } }[] };
    if (cued.storyboardCues?.some((c) => cardLayers.has(c.anchor?.layerId ?? ""))) cued.storyboardCues = cued.storyboardCues.filter((c) => !cardLayers.has(c.anchor?.layerId ?? ""));
  }
  const played = new Set<string>();
  for (const c of gone) {
    const pin = doc.pinScenes?.find((p) => p.id === (c as { sceneId?: string }).sceneId);
    if (pin) for (const id of [pin.id, ...pinnedSceneIds(doc, pin)]) played.add(id);
  }
  const unplayed = unplayedPinScenes(doc, played);
  if (unplayed.size > 0) doc.pinScenes = doc.pinScenes?.filter((p) => !unplayed.has(p.id));
}

/**
 * Put a scene's anchor tracks into Descript's component order (lib/component-order.ts):
 * a stable sort by resolved anchor time, then `ensureComponentTiebreakers` so a component
 * the sort carried past a higher tiebreaker gets a strictly greater one. Anchors are never
 * touched. Idempotent and a no-op on an ordered timeline. The last word after any pass that
 * moves anchors, and the body of the `sortCompositionComponents` edit.
 * Returns the number of components that changed position.
 */
export function restoreComponentOrder(scene: OrderedScene, refOf: RefOf, tracks: readonly OrderedTrack[] = ORDERED_TRACKS): number {
  let moved = 0;
  const some = tracks.filter((t) => (scene.timeline[t]?.components.length ?? 0) > 1);
  if (some.length > 0) {
    const clips = clipIndex(scene, refOf);
    for (const track of some) moved += sortTrackComponents(scene, track, clips);
  }
  ensureComponentTiebreakers(scene.timeline);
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
 * Returns the components removed.
 */
export function cleanDanglingAnchors(timeline: Timeline): AnchoredComponent[] {
  const tauIds = new Set((timeline.superTau?.taus || []).map(t => t.id));
  const removed: AnchoredComponent[] = [];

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
    removed.push(...track.components.filter((c) => !kept.includes(c)));
    track.components = kept;
  }

  return removed;
}

// ─── A batch in several calls ────────────────────────────────────────────────

/**
 * An anchor batch — the composition-side twin of `rebuildLater`. A caller that applies one
 * logical batch of clip edits as several applyEdits calls (each planned on the previous one's
 * output, like the sliver pass) would otherwise save and re-place every marker/card anchor per
 * call: a walk pairing every clip's words, most of each call's cost on a long episode, and a
 * per-slice re-place the single-call form of the same batch never does.
 *
 *   const anchors = beginAnchorBatch(project);              // save once, before slice one
 *   cur = applyEdits(cur, slice, { anchorsLater: true });   // per slice: tau surgery only
 *   cur = applyEdits(cur, last, { anchorBatch: anchors });  // re-place once (`last` may be [])
 *
 * Between those calls anchors are left where they were — some on clips a slice removed — so
 * the intermediate documents are for planning, not for saving. Slices must not add, remove or
 * reorder anchor components (markers, cards: setMarkers, sortCompositionComponents, …); the
 * close finds each saved component again by position and throws if it moved.
 */
export interface AnchorBatch { readonly saved: readonly SavedSourceAnchor[] }
export function beginAnchorBatch(project: ResolvedProject): AnchorBatch {
  return { saved: saveSourceAnchors(project) };
}
