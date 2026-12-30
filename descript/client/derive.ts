/**
 * derive.ts — THE view derivation. Pure function of the resolved doc: given a
 * ResolvedProject (from resolveProject over the /doc payload) and a comp, it builds
 * everything the client renders from — no network.
 *
 * It began as a port of the server's GET /segments handler, field-for-field, checked by a
 * parity script against the server assembly on real docs. That route and that script are
 * both gone (July 2026 — the lint rule legacy-client guards the route's return); this
 * is now the only implementation, so read it as the definition, not as a mirror. Where a
 * shared lib/ function does the work, it is called here too.
 *
 * Coordinate frames (do NOT compare across them — 12 R3): segments.outStart/outEnd = comp;
 * sourceStart/End,rawStart/End = the clip's ref; srcWords.t/e + refClips spans = seq.
 */

import type { ResolvedComposition, ResolvedProject, ResolvedSequence, ResolvedTrack } from "../lib/types.js";
import type { ViewSegment } from "../lib/fst/types.js";
import { deriveViewSegments } from "../lib/fst/derive-segments.js";
import { sectionsOf, type Section } from "../lib/fst/sections.js";
import { musicBeds, type MusicBed } from "../lib/fst/music-view.js";
import { markersIn } from "../lib/markers.js";
import { compWordsByClip } from "../lib/comp-words.js";
import { trackSegs, outEnd, type TrackSeg } from "../lib/coordinate-clock.js";
import { type PlayDur } from "../lib/clock-types.js";
import type { RefT, SeqT } from "./time.js";
import type { RefScenes } from "./reality-schedule.js";
import { extractRemovedSpans, silencedIn, type RemovedSpan } from "../lib/fst/removed-spans.js";
import type { GapKind } from "../lib/fst/lane-gaps.js";
import { laneWords, type LaneWord } from "../lib/fst/lane-words.js";
import type { TrackRefId } from "../lib/id-types.js";

/** A word of the composition, on the clock of the clip that plays it (the fold lane places
 *  it by its distance from the clip's sourceStart). NOT composition time. */
export interface DerivedWord {
  t: RefT;
  e: RefT;
  w: string;
  /** the recording whose clock `t` and `e` are on */
  ref: string;
}
/** Word across every track on the combined-sequence clock (covers cut and silenced material),
 *  carrying its track index and its state. Branded SeqT (A6) — the /peaks and refClips axis. */
export type DerivedSrcWord = LaneWord<SeqT>;

/** Everything the client renders a composition from. (Was the /segments payload.) */
export interface DerivedView {
  comp: string;
  total: number;
  segments: ViewSegment[];
  sections: Section[];
  /** the music under it (lib/fst/music-view.ts) */
  beds: MusicBed[];
  words: DerivedWord[];
  srcWords: DerivedSrcWord[];
  /** srcWords per sequence ref, `k` = the lane index within THAT sequence's tracks (the
   *  source lane's band order). A comp playing from two sequences used to
   *  overlay every track's words on sequences[0]'s lanes — narration words in the guest's band —
   *  and none on the narration ref. Single sequence: { [srcRef]: srcWords }. */
  srcWordsByRef: Record<string, DerivedSrcWord[]>;
  refTracks: Record<string, string[]>;
  /** per-ref, per-lane track mediaRef ids — the STABLE identity behind refTracks'
   *  display names. Lane gestures carry `refTrackIds[ref][lane]` through to the
   *  edit spec (trackMediaRefId) so the server never re-resolves a display name. */
  refTrackIds: Record<string, TrackRefId[]>;
  /** per-ref, per-lane asset guid of the recording: what audio kept in the browser is named by */
  refAssets: Record<string, (string | null)[]>;
  srcRef: string | null;
  refClips: Record<string, [SeqT, SeqT][][]>;
  /** per-ref, per-lane resolved scene segs (the seq→raw mapping substrate for raw
   *  immutable pages — reality-schedule.ts mapWindowToRaw). `null` lane = identity
   *  (standalone-ref convention, empty taus); `[]` = all-blocked (plays nothing).
   *  Also the view-sig ingredient that makes a lane edit (redact/restore/spread)
   *  a visible change even when comp geometry is untouched. */
  refScenes: RefScenes;
  /** per-ref, per-lane REMOVED (silenced) spans — the reverse-redact extraction
   *  (lib/fst/removed-spans.ts). One entry per gain:0 spacer, carrying its raw-file
   *  span so the source-lane reveal can paint the silenced audio (incl. the
   *  start/end base cases the seq→raw scene walk can't bracket). */
  removedSpans: Record<string, RemovedSpan[][]>;
  /** per-ref, per-lane classification of the gaps BETWEEN a lane's audio segs, index g
   *  meaning the gap between seg g and g+1 (parallel to `refClips`). See `classifyGaps`. */
  gapKinds: Record<string, GapKind[][]>;
}

/** Classify each gap between consecutive segs of one lane. `segs` are the resolved play
 *  instructions in sequence order.
 *
 *  CONSECUTIVE SPACERS COALESCE. Two spacers side by side are one gap to the eye and one
 *  gap here — classifying them separately is unanswerable, and a real episode has exactly this case
 *  (a 2.374s + 0.340s pair whose source jump is 2.714s: individually undecidable, together
 *  an unambiguous redact). Because `segs` holds only AUDIO, adjacent spacers already appear
 *  as a single seg-to-seg gap, so this falls out rather than needing special handling. */
export function classifyGaps(segs: readonly TrackSeg[]): GapKind[] {
  if (segs.length < 2) return [];
  const EPS = 0.002;
  const out: GapKind[] = [];
  for (let g = 0; g + 1 < segs.length; g++) {
    const a = segs[g], b = segs[g + 1];
    const gapLen: PlayDur = b.outStart - outEnd(a);
    const srcJump = b.srcStart - a.srcEnd;
    if (gapLen <= EPS) out.push("redact");                 // no visible gap; nothing to offer either way
    else if (silencedIn(gapLen, srcJump, [a, b], EPS)) out.push("redact");
    else if (Math.abs(srcJump) <= EPS) out.push("insert");
    else out.push("unknown");
  }
  return out;
}

export interface DeriveViewOptions {
  threshold: number;
}

const cname = (c: ResolvedComposition): string => c.composition.name ?? "?";

/** Mirror of fst-serve's requireTrackTaus: a track's scene-timeline taus. */
function trackTaus(tr: ResolvedTrack): ResolvedTrack["scene"]["timeline"]["superTau"]["taus"] {
  return tr.scene.timeline?.superTau?.taus ?? [];
}

/** Max outEnd over playable segs. (Was the server's compTotal.) */
function compTotal(segs: ViewSegment[]): number {
  let total = 0;
  for (const s of segs) if (s.playable) total = Math.max(total, s.outEnd);
  return total;
}

/** The tracks' words (lib/fst/lane-words.ts) as one list in time order, `k` = the track's index in it. */
const wordsOfTracks = (tracks: readonly ResolvedTrack[], sequenceOf: (tr: ResolvedTrack) => ResolvedSequence | undefined): DerivedSrcWord[] =>
  tracks.flatMap((tr, k) => laneWords(tr, k, sequenceOf(tr)?.formattedWords)).sort((a, b) => a.t - b.t);

/** Every track's words, `k` = the project's track index. */
export function buildSrcWords(resolved: ResolvedProject): DerivedSrcWord[] {
  return wordsOfTracks(resolved.tracks, (tr) => resolved.sequences.find((s) => s.tracks.includes(tr)));
}

/** srcWords keyed by sequence ref (see DerivedView.srcWordsByRef). One sequence: the old
 *  all-tracks list under its ref, byte for byte. Several: each sequence's own tracks, k = the
 *  track's index in that sequence. */
export function buildSrcWordsByRef(resolved: ResolvedProject, all: DerivedSrcWord[]): Record<string, DerivedSrcWord[]> {
  const seqs = resolved.sequences;
  if (seqs.length <= 1) return seqs[0] ? { [seqs[0].mediaRef.id]: all } : {};
  return Object.fromEntries(seqs.map((sq) => [sq.mediaRef.id, wordsOfTracks(sq.tracks, () => sq)]));
}

/**
 * Build the render view for `comp` from the resolved doc.
 *
 * NOTE (12 A7 / R1): the server calls `ensureCompSourced` before deriving, which lazily
 * populates `refSources`/`refNames` for STANDALONE refs (narration/overdub). Those show up
 * in the server's `refTracks`/`refClips` (one empty-taus lane); the doc-only derivation here
 * covers combined-sequence refs. For combined-sequence comps the two
 * agree to zero; standalone-ref comps are the flagged parity risk and rely on the server
 * `/doc?comp=` sourcing (server change) for audio, not on these fields.
 */
export function deriveView(resolved: ResolvedProject, comp: ResolvedComposition, opts: DeriveViewOptions): DerivedView {
  const { threshold } = opts;
  const refName = (id: string): string => resolved.mediaRefById.get(id)?.displayName ?? id.slice(0, 8);

  const segments = deriveViewSegments(comp, { threshold, refName });

  // Pre-snap edit boundaries: bound each kept clip's rawStart/rawEnd by CONTAINMENT within
  // that ref's own words (sequenceWordsById.get(sourceId)).
  for (const s of segments) {
    if (s.type !== "kept") continue;
    const refWords = resolved.sequenceWordsById.get(s.sourceId);
    if (!refWords) continue;
    const EPS = 0.01;
    let rs: RefT | undefined, re: RefT | undefined;
    for (const w of refWords) {
      if (w.endTime <= s.sourceStart || w.startTime >= s.sourceEnd) continue; // no overlap
      if (w.startTime >= s.sourceStart - EPS && (rs === undefined || w.startTime < rs)) rs = w.startTime;
      if (w.endTime <= s.sourceEnd + EPS && (re === undefined || w.endTime > re)) re = w.endTime;
    }
    if (rs !== undefined) s.rawStart = rs;
    if (re !== undefined) s.rawEnd = re;
  }

  // word boundaries on each clip's own clock — comp.formattedWords, with the ref each is on.
  const words: DerivedWord[] = compWordsByClip(comp.taus, resolved.sequenceWordsById)
    .flatMap(({ refId, words: said }) => said.map((w) => ({ t: w.startTime, e: w.endTime, w: w.bare, ref: refId })));

  // refTracks + refClips from the combined sequences, in project.sequences order — refClips is
  // keyed off that same insertion order, so the two stay index-aligned. Per-track name =
  // scene.name ?? mediaRef.name ?? `track${globalIdx}`.
  const refTracks: Record<string, string[]> = {};
  const refTrackIds: Record<string, TrackRefId[]> = {};
  const refAssets: Record<string, (string | null)[]> = {};
  const refClips: Record<string, [SeqT, SeqT][][]> = {};
  const refScenes: RefScenes = {};
  const removedSpans: Record<string, RemovedSpan[][]> = {};
  const gapKinds: Record<string, GapKind[][]> = {};
  for (const seq of resolved.sequences) {
    const names: string[] = [];
    const trackIds: TrackRefId[] = [];
    const clips: [SeqT, SeqT][][] = [];
    const scenes: RefScenes[string] = [];
    const removed: RemovedSpan[][] = [];
    const kinds: GapKind[][] = [];
    for (const tr of seq.tracks) {
      const idx = resolved.tracks.indexOf(tr);
      names.push(tr.scene.name ?? tr.mediaRef.name ?? `track${idx}`);
      trackIds.push(tr.mediaRef.id);
      const taus = trackTaus(tr);
      const segs = trackSegs(taus);
      clips.push(segs.map((sg): [SeqT, SeqT] => [sg.outStart, outEnd(sg)]));
      // The seq→raw mapping substrate: the resolved play instructions ARE what
      // readSeqWindow renders. Empty taus = identity (standalone-ref convention,
      // encoded null); a real track resolving to zero segs plays NOTHING ([]).
      scenes.push(taus.length === 0 ? null : segs);
      // The reverse-redact extraction: one entry per gain:0 spacer, raw-backed so the
      // reveal can paint the silenced audio — start/end spacers included.
      removed.push(extractRemovedSpans(taus, tr.mediaRef.id));
      kinds.push(classifyGaps(segs));
    }
    if (names.length) {
      refTracks[seq.mediaRef.id] = names;
      refTrackIds[seq.mediaRef.id] = trackIds;
      refAssets[seq.mediaRef.id] = seq.tracks.map((t) => t.mediaRef.assetGuid ?? null);
      refClips[seq.mediaRef.id] = clips;
      refScenes[seq.mediaRef.id] = scenes;
      removedSpans[seq.mediaRef.id] = removed;
      gapKinds[seq.mediaRef.id] = kinds;
    }
  }

  const srcWords = buildSrcWords(resolved);
  return {
    comp: cname(comp),
    total: compTotal(segments),
    segments,
    sections: sectionsOf(markersIn(comp.composition), compTotal(segments)),
    beds: musicBeds(resolved.doc, comp),
    words,
    srcWords,
    srcWordsByRef: buildSrcWordsByRef(resolved, srcWords),
    refTracks,
    refTrackIds,
    refAssets,
    // Over sequence twins the doc is resolved within one (lib/sequence-twins.ts): that one's.
    srcRef: resolved.sequences.find((s) => resolved.scope?.sequenceRefIds.includes(s.mediaRef.id))?.mediaRef.id ?? resolved.sequences[0]?.mediaRef.id ?? null,
    refClips,
    refScenes,
    removedSpans,
    gapKinds,
  };
}
