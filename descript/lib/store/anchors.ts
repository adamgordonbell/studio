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
import type { CardBoundaryComponent, Composition, DescriptDocument, FormattedWord, PinScene, ResolvedProject, Tau, Timeline, TrackComponent } from "../types.js";
import { isAudioTau } from "../types.js";
import { refLookup, type RefOf } from "../app-clips.js";
import { between, earlier, later, plus, refAsSeq, type RefT, type SeqT } from "../clock-types.js";
import { compClipWords } from "../comp-words.js";
import { ANCHOR_TRACK_NAMES, ORDERED_TRACKS, clipIndex, sortTrackComponents, type OrderedScene, type OrderedTrack } from "../component-order.js";
import { ALL_SCENES, documentScenes } from "../doc-scenes.js";
import { layersOnlyOn, pinnedSceneIds, unplayedPinScenes } from "../pinned-scenes.js";
import { trackClipWords } from "../resolve-formatted-words.js";
import { wordsInSpan } from "../word-slice.js";
import { trackOfScene, type TimelineAddr } from "../address.js";
import { isBlank } from "../text-of-clip.js";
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

/** Where a caret stands in a word: so many characters in, or after it and its separator. */
export type IntoWord = number | "end";

/** A marker/card-boundary position saved in SOURCE coordinates before a batch
 *  of tau surgery. `component`/`timeline` are live references into the doc being
 *  edited; the batch mutates the doc in place, so these stay valid across the
 *  edit list and re-resolves. */
export interface SavedSourceAnchor {
  component: Record<string, unknown>;
  timeline: Timeline;
  addr: TimelineAddr;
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
  /** Where in that word its caret is. Undefined when the clip has no words, or its text does not pair with
   *  them: `sourceTime` is then as far into the clip as the caret is into its text, and is used only when the
   *  clip is gone. */
  into?: IntoWord;
  /** Fallback, for a clip that plays no recording (a script clip): how many seconds of clip material lie before the anchor, each
   *  clip counted at its full `duration` with speed IGNORED. This is deliberately not
   *  composition time (which divides by speed): a batch that only re-speeds clips leaves
   *  this number where it was, and would move a composition time. It is only ever compared
   *  with the same sum over the new tau list (placeByMaterialBefore). */
  materialBefore: number;
  /** Its index on `trackName` when saved. */
  componentIndex: number;
  /** Its clip as it was then. While the clip is still that, the component stays exactly where it is:
   *  finding its place again can put it elsewhere (a caret inside a word, or after a last word the
   *  clip's end cuts into). Not for one the batch aims at a word. */
  clip?: { text: string; offset?: number; duration?: number };
}

/** All timelines that can carry marker/card anchors: every composition plus
 *  every sequence scene. Over-covering is safe — an untouched timeline's taus
 *  are unchanged, so source-time re-anchoring is idempotent there. */
function anchorTimelines(project: ResolvedProject): { type?: string; timeline: Timeline; addr: TimelineAddr }[] {
  const tls: { type?: string; timeline: Timeline; addr: TimelineAddr }[] = [];
  for (const comp of project.doc.compositions ?? []) {
    if (comp.timeline) tls.push({ type: "composition", timeline: comp.timeline, addr: { on: "comp", id: comp.id } });
  }
  for (const scene of project.doc.sequenceScenes ?? []) {
    if (scene.timeline) tls.push({ type: "sequence", timeline: scene.timeline, addr: { on: "track", id: scene.id } });
  }
  return tls;
}

/** A clip's words on an anchor timeline, a composition clip's text paired with the words of
 *  the ref it cites, a track clip's with its own track's. A struck clip's too: what stands on them stays
 *  there. */
function anchorClipWords(project: ResolvedProject, addr: TimelineAddr, tau: Tau, mediaRefId: string): CompWord[] | TrackWord[] | undefined {
  const heard = { ...tau, isBlocked: false };
  if (addr.on === "comp") {
    const ref = project.sequenceWordsById.get(mediaRefId);
    return ref && compClipWords(heard, ref);
  }
  const ref = trackOfScene(project, addr.id)?.formattedWords;
  return ref && trackClipWords(asTrackTau(heard), ref);
}

/** After the last word of a clip; one with none has a single place. */
const endOf = ({ text }: Tau): number => (isBlank(text?.string ?? "") ? 0 : text.string.length);

const lengthOf = (w: FormattedWord): number => w.formatted.length + w.trailing.length;

/** The word a caret at this character of a clip's text is in, and where in it. Words lie end to end, each
 *  with its separator (`renderFormattedWords`); past them all is the end of the last. */
function caretAt(words: readonly FormattedWord<RefT>[], location: number): { word: FormattedWord<RefT>; into: IntoWord } | undefined {
  let from = 0;
  for (const word of words) {
    if (location < from + lengthOf(word)) return { word, into: location - from };
    from += lengthOf(word);
  }
  const word = words.at(-1);
  return word && { word, into: "end" };
}

/** Where a component stood in the text of its clip. `tie`: its place among those at the same character, which
 *  another that came there can have moved (`ensureComponentTiebreakers`); not on rows recorded before 2026-12-24. */
export interface StoodAt {
  id: string;
  location: number;
  tie?: number;
}

/** The components of a timeline that sit on a clip. */
export const anchoredComponents = (timeline: Timeline): { id: string; tauAnchor: { tauId: string; location: number }; sortTiebreaker?: number }[] =>
  ANCHOR_TRACK_NAMES.flatMap((name) => (timeline?.[name]?.components ?? []) as { id: string; tauAnchor?: { tauId: string; location: number } }[])
    .filter((c): c is ReturnType<typeof anchoredComponents>[number] => c.tauAnchor !== undefined);

/** The components on a composition's clip, each with its caret; no caret where the text does not pair. */
const carets = (project: ResolvedProject, timeline: Timeline, addr: TimelineAddr, tau: Tau) => {
  const mine = anchoredComponents(timeline).filter((c) => c.tauAnchor.tauId === tau.id);
  if (mine.length === 0) return [];
  const words = (isAudioTau(tau) && anchorClipWords(project, addr, tau, tau.audioSegment.mediaRefId)) || [];
  return mine.map(({ id, tauAnchor: { location }, sortTiebreaker: tie }) => ({ id, location, tie, caret: caretAt(words, location) }));
};

/** The components of the compositions that stand on a word of the sequence starting at one of these
 *  times: the middle of that word, and where in it. */
export function anchorsOnWords(project: ResolvedProject, seqRefId: string, starts: readonly SeqT[]): { id: string; at: SeqT; into: IntoWord }[] {
  return project.doc.compositions.flatMap(({ id, timeline }) =>
    timeline.superTau.taus
      .filter((t) => isAudioTau(t) && t.audioSegment.mediaRefId === seqRefId && starts.some((s) => s < t.audioSegment.offset + t.audioSegment.duration && s >= t.audioSegment.offset - 1))
      .flatMap((t) => carets(project, timeline, { on: "comp", id }, t))
      .flatMap(({ id, caret }) => (caret && starts.some((s) => Math.abs(s - caret.word.startTime) < 1e-3) ? [{ id, at: refAsSeq(between(caret.word.startTime, caret.word.endTime)), into: caret.into }] : [])));
}

/** Have the batch put these components on the words at these times of the sequence, not on the ones
 *  they were on when it began; not one that was moved to another clip since. */
export function aimAtWords(saved: readonly SavedSourceAnchor[], seqRefId: string, aims: readonly { id: string; at: SeqT; into?: IntoWord }[]): void {
  for (const { id, at, into } of aims) {
    const s = saved.find((x) => x.component.id === id && x.addr.on === "comp");
    const a = s?.timeline.superTau.taus.find((t) => t.id === s.originalTauId)?.audioSegment;
    if (!s || a?.mediaRefId !== seqRefId || at < a.offset - 1e-3 || at >= a.offset + a.duration) continue;
    s.mediaRefId = seqRefId;
    s.sourceTime = later(at, a.offset);
    s.into = into ?? 0;
    s.clip = undefined;
  }
}

/** The components on a composition's clip that cutting it into these pieces moves off their place: the
 *  piece that has the start of their word does not hold the word. */
export function anchorsMovedOff(project: ResolvedProject, timeline: Timeline, addr: TimelineAddr, tau: Tau, pieces: readonly (readonly [RefT, RefT])[]): StoodAt[] {
  return carets(project, timeline, addr, tau).filter(({ caret }) => {
    if (pieces.length === 0) return true;
    if (!caret || !isAudioTau(tau)) return false;
    const { word: w } = caret, at = later(w.startTime, tau.audioSegment.offset);
    return !pieces.some(([lo, hi]) => lo <= at && at < hi && wordsInSpan([{ word: w.bare, startTime: w.startTime, endTime: w.endTime }], lo, hi).length > 0);
  }).map(({ id, location, tie }) => ({ id, location, ...(tie !== undefined ? { tie } : {}) }));
}

/** Inverse of `caretAt`: the character of a clip's text for a place in the word at `sourceTime`. When no word
 *  is there: the start of the nearest, or its end for a caret that stood after a word before it; past the last
 *  word, the end of the text. */
function sourceTimeToLocation(words: FormattedWord<RefT>[], sourceTime: RefT, into: IntoWord, textLen: number): number {
  const last = words.at(-1);
  if (!last) return 0;
  if (sourceTime >= last.endTime) return textLen;
  let from = 0;
  let best = 0;
  let bestDist = Infinity;
  for (const w of words) {
    if (sourceTime >= w.startTime && sourceTime < w.endTime) return from + (into === "end" ? lengthOf(w) : Math.min(into, Math.max(lengthOf(w) - 1, 0)));
    const dist = Math.min(Math.abs(sourceTime - w.startTime), Math.abs(sourceTime - w.endTime));
    if (dist < bestDist) { bestDist = dist; best = into === "end" && w.endTime <= sourceTime ? from + lengthOf(w) : from; }
    from += lengthOf(w);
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

  for (const { timeline, addr } of anchorTimelines(project)) {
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
        let into: IntoWord | undefined;
        if (isAudioTau(info.tau)) {
          const { offset } = info.tau.audioSegment;
          mediaRefId = info.tau.audioSegment.mediaRefId;
          const caret = caretAt(anchorClipWords(project, addr, info.tau, mediaRefId) ?? [], anchor.location);
          into = caret?.into;
          // Clamp into the tau's OWN source window: a 50%-occupancy boundary
          // word can start just before `offset`,
          // which would otherwise miss this tau on the covering lookup and
          // snap to a wrong repeat instance. Sub-word nudge; keeps source
          // semantics.
          const at = caret?.word.startTime ?? plus(offset, (textLen > 0 ? anchor.location / textLen : 0) * dur);
          sourceTime = earlier(later(at, offset), later(offset, plus(offset, dur - 1e-6)));
        }

        saved.push({
          component: c as Record<string, unknown>,
          timeline,
          addr,
          trackName,
          originalTauId: anchor.tauId,
          oldOrder,
          oldIndex: info.index,
          mediaRefId,
          sourceTime,
          into,
          materialBefore,
          componentIndex,
          clip: clipNow(info.tau),
        });
      }
    }
  }

  return saved;
}

const clipNow = (t: Tau): NonNullable<SavedSourceAnchor["clip"]> => ({ text: t.text?.string ?? "", offset: t.audioSegment?.offset, duration: t.audioSegment?.duration });

/** The anchors of components that are not among `saved`: those the batch has added since. */
export function saveNewAnchors(project: ResolvedProject, saved: readonly SavedSourceAnchor[]): SavedSourceAnchor[] {
  const key = (s: SavedSourceAnchor) => `${s.addr.id} ${s.trackName} ${s.component.id as string}`;
  const had = new Set(saved.map(key));
  return saveSourceAnchors(project).filter((s) => !had.has(key(s)));
}

/** How much of a clip has played at this time of its recording, from 0 to 1. */
const shareOf = ({ audioSegment: a }: Tau, at: RefT): number => (a && a.duration > 0 ? Math.max(0, Math.min(1, (at - a.offset) / a.duration)) : 0);

/** Place one anchor by source-time onto the tau (same mediaRef) whose source
 *  window covers it, or — when the word is genuinely gone (e.g. a strike) — the
 *  nearest surviving tau (unless `coverOnly`). Returns false if there is no target. */
function placeBySourceTime(
  project: ResolvedProject,
  addr: TimelineAddr,
  taus: Tau[],
  anchor: { tauId: string; location: number },
  { mediaRefId, sourceTime, into, originalTauId }: SavedSourceAnchor & { mediaRefId: string; sourceTime: RefT },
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

  const words = anchorClipWords(project, addr, target, mediaRefId);
  anchor.tauId = target.id;
  const textLen = target.text?.string?.length ?? 0;
  anchor.location = words && words.length > 0 ? sourceTimeToLocation(words, sourceTime, into ?? 0, textLen)
    : into === undefined ? Math.round(shareOf(target, sourceTime) * textLen)
    : 0;
  return true;
}

/** Fallback placement for anchors with no word to look for (a script clip, one with no words, or whose text
 *  has drifted from them). When the original tau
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
  // a clip's first piece keeps its id: what lies between the clip before and that one is of the clip before
  return { prev, next, lo: newIndex.get(s.originalTauId) ?? (prev === undefined ? 0 : prev + 1), hi: next === undefined ? count - 1 : next - 1 };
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
    // The first card is the composition's start, not a place on its clip: the next clip takes it.
    const isStart = s.trackName === "cards" && s.componentIndex === 0;
    if (s.clip && original && !isStart) {
      const { text, offset, duration } = clipNow(original);
      if (text === s.clip.text && offset === s.clip.offset && duration === s.clip.duration) continue;
    }

    let placed = false;
    const stays = original && s.into === undefined; // no word of it to look for
    if (!stays && placedInSource(s)) {
      // A clip that still holds the word keeps the component, wherever the clip was moved to.
      if (original && !isStart) placed = placeBySourceTime(project, s.addr, [original], anchor, s, true);
      if (placed) {
        reanchored++;
        continue;
      }
      const n = neighbourhood(s, newIndex, taus.length);
      const within = n.hi >= n.lo ? taus.slice(n.lo, n.hi + 1) : [];
      placed = within.length > 0 && placeBySourceTime(project, s.addr, within, anchor, s);
      // A neighbour that now COVERS the word absorbed the anchor's tau (a contiguous merge
      // widens the head over it): the word is there, so the anchor goes on it.
      if (!placed) {
        const sides = [n.prev, n.next].filter((i): i is number => i !== undefined).map((i) => taus[i]);
        placed = sides.length > 0 && placeBySourceTime(project, s.addr, sides, anchor, s, true);
      }
      if (!placed && n.next !== undefined) {
        anchor.tauId = taus[n.next].id;
        anchor.location = 0;
        placed = true;
      } else if (!placed && n.prev !== undefined) {
        anchor.tauId = taus[n.prev].id;
        anchor.location = endOf(taus[n.prev]);
        placed = true;
      }
      if (!placed) placed = placeBySourceTime(project, s.addr, taus, anchor, s);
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
    pinStartCard(timeline); // before the order is: left behind a clip put in ahead of it, it would not come first
    restoreComponentOrder(scene, refOf);
  }
  if (dropped.length > 0) forgetComponents(project.doc, dropped);

  return reanchored;
}

const placedInSource = (s: SavedSourceAnchor): s is SavedSourceAnchor & { mediaRefId: string; sourceTime: RefT } => s.mediaRefId !== undefined && s.sourceTime !== undefined;

type AnchoredComponent = TrackComponent["components"][number];

/** Members of a list that went from it, in its order, each with the one it stood before (null = the end). */
export type Taken<T> = { was: T; before: string | null }[];
/** What goes with a composition's last clip, for want of anything to stand on: its headings, cards and layers,
 *  and what `forgetComponents` takes for them. Only the lists that lost something. */
export interface WentWith {
  components: Partial<Record<(typeof ANCHOR_TRACK_NAMES)[number], Taken<AnchoredComponent>>>;
  layerOrder?: Taken<string>;
  cues?: Taken<Cue>;
  pinScenes?: Taken<PinScene>;
}
interface Cue { id: string; anchor?: { layerId?: string } }
/** The lists of a composition its cards and layers are named in, which the types do not have. */
const orderOf = (timeline: Timeline) => timeline as Timeline & { layerOrder?: string[] };
const cuesOf = (scene: object) => scene as { storyboardCues?: Cue[] };

const nameOf = (x: unknown): string => (typeof x === "string" ? x : (x as { id: string }).id);
/** Those of a list that go; undefined when none does. */
function takenFrom<T>(list: readonly T[] | undefined, goes: (x: T) => boolean): Taken<T> | undefined {
  const taken = (list ?? []).flatMap((x, i, all) => (goes(x) ? [{ was: structuredClone(x), before: i + 1 < all.length ? nameOf(all[i + 1]) : null }] : []));
  return taken.length > 0 ? taken : undefined;
}
/** Back into the list, each before the one it stood before, or at the end when that is gone. The last goes
 *  first: the one it stood before can be another of them. One that is there again already stays as it is. */
function putBack<T>(list: T[], taken: Taken<T> | undefined): void {
  for (const { was, before } of [...(taken ?? [])].reverse()) {
    if (list.some((x) => nameOf(x) === nameOf(was))) continue;
    const at = list.findIndex((x) => nameOf(x) === before);
    list.splice(at < 0 ? list.length : at, 0, structuredClone(was));
  }
}

/** What a composition loses when all its clips go; undefined when nothing stands on them. */
export function goesWithLastClip(doc: DescriptDocument, comp: Composition): WentWith | undefined {
  const { timeline } = comp;
  const components = Object.fromEntries(ANCHOR_TRACK_NAMES.flatMap((name) => {
    const taken = takenFrom(timeline[name]?.components, (c) => (c as { tauAnchor?: unknown }).tauAnchor !== undefined);
    return taken ? [[name, taken]] : [];
  })) as WentWith["components"];
  const gone = Object.values(components).flat().map((t) => t.was);
  if (gone.length === 0) return undefined;
  const ids = new Set(gone.map(nameOf)), layers = cardLayersOf(gone), scenes = layersOnlyOn(doc, comp.id);
  const layerOrder = takenFrom(orderOf(timeline).layerOrder, (id) => ids.has(id));
  const cues = takenFrom(cuesOf(comp).storyboardCues, (c) => layers.has(c.anchor?.layerId ?? ""));
  const pinScenes = takenFrom(doc.pinScenes, (p) => scenes.has(p.id));
  return { components, ...(layerOrder ? { layerOrder } : {}), ...(cues ? { cues } : {}), ...(pinScenes ? { pinScenes } : {}) };
}

/** Give it back, with a first clip to stand on: what stood on one that is not back yet stands on that, until
 *  its own is and the row that took it says where on it (`setMarkerAnchors`). */
export function bringBack(doc: DescriptDocument, comp: Composition, went: WentWith, clip: Tau): void {
  const { timeline } = comp, there = new Set(timeline.superTau.taus.map((t) => t.id));
  for (const name of ANCHOR_TRACK_NAMES) {
    const track = timeline[name];
    if (!track) continue;
    putBack(track.components, went.components[name]);
    for (const c of track.components as { tauAnchor?: { tauId: string; location: number } }[]) if (c.tauAnchor && !there.has(c.tauAnchor.tauId)) c.tauAnchor = { tauId: clip.id, location: 0 };
  }
  if (went.layerOrder) putBack((orderOf(timeline).layerOrder ??= []), went.layerOrder);
  if (went.cues) putBack((cuesOf(comp).storyboardCues ??= []), went.cues);
  if (went.pinScenes) putBack((doc.pinScenes ??= []), went.pinScenes);
  restoreComponentOrder(comp, refLookup(doc));
}

const cardLayersOf = (cards: readonly AnchoredComponent[]) => new Set(cards.flatMap((c) => (c as Partial<CardBoundaryComponent>).layers ?? []).map((l) => l.id));

/** Take out what still names components that are gone: a layer's place in the layer order, a layer's
 *  end on a card, the cues of a card's layers, and the scenes of layers that nothing plays now. */
function forgetComponents(doc: DescriptDocument, gone: readonly AnchoredComponent[]): void {
  const ids = new Set(gone.map((c) => c.id as string));
  const cardLayers = cardLayersOf(gone);
  for (const { scene } of documentScenes(doc, ALL_SCENES)) {
    const timeline = orderOf(scene.timeline);
    if (timeline?.layerOrder?.some((id) => ids.has(id))) timeline.layerOrder = timeline.layerOrder.filter((id) => !ids.has(id));
    for (const c of timeline?.pins?.components ?? []) {
      const end = (c as { endAnchor?: { type?: string; cardBoundaryId?: string } }).endAnchor;
      if (end?.cardBoundaryId && ids.has(end.cardBoundaryId)) (c as { endAnchor?: unknown }).endAnchor = { type: "endOfComposition" };
    }
    const cued = cuesOf(scene);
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
export function pinStartCard(timeline: Timeline): void {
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
 * subsequent UI edit fails. Re-anchoring can produce exactly that tie: anchors
 * past the last clip all go to its end (`reanchorSourceAnchors`), and components built with identical tiebreakers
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
