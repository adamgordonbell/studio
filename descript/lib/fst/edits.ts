/**
 * fst/edits.ts — the two FST inline-edit operations, as pure Edit[] builders.
 *
 * Both gestures are "drag a clip edge"; they persist *different* Edits:
 *
 *   1. comp-trim  (move an edit point) — `replaceTau` on the COMPOSITION tau,
 *      changing its [offset,duration] so the composition includes less (trim in)
 *      or MORE (trim out — restore removed material, bounded by the same-ref
 *      neighbour clip) of the source clip. The comp ripples either way because
 *      clip positions are cumulative durations. Text is omitted so applyEdits
 *      re-carves it from the new span (a dropped filler word simply isn't in the
 *      new text; a restored word comes back by construction).
 *
 *   2. track-redact ("redact other") — the `remove-continuers` pattern applied to one
 *      span: `replaceTau` on the per-track SEQUENCE-SCENE tau, split into
 *      [audio][gain:0 spacer][audio], then `rebuildSequenceAlignment`. The spacer
 *      holds sequence length constant so the *other* track and comp length are
 *      untouched; the rebuild drops the silenced words from all four parallel
 *      structures (no comp-tau text drift). Redacting the FULL bleeding word removes
 *      it from the track's formattedWords, and its track plays silence there, so the
 *      cut-sound mute row clears on re-lint.
 *
 * Pure and server-free — applyEdits + ProjectStore live one layer up (fst-serve).
 */

import { asRef, earlier, later, playedLen, plus } from "../clock-types.js";
import type { CompT, PlayDur, RecDur, RefT, SeqT, TrackT } from "../clock-types.js";
import { onGrid } from "../track-grid.js";
import { settledEdge } from "../clip-edge.js";
import { trackById, type TrackTarget } from "../id-types.js";
import { found, resolveTrack } from "../address.js";
import { holdsSpan, renderedDuration, trackTauStarts, clipSrc, compPlaces, trackPlaces, holds } from "../coordinate-clock.js";
import { isSpacer, spacerSpec } from "../spacer.js";
import { silencedIn } from "./removed-spans.js";
import { playsSped, SPED_WHY } from "./sped-clips.js";
import { pieceOf } from "../clip-piece.js";
import { rebuildsForTracks } from "../track-sequences.js";
import type { AudioSegment, ResolvedProject, Tau, TrackTau, AudioTau } from "../types.js";
import { isAudioTau } from "../types.js";
import type { Edit, TauSpec } from "../store/types.js";
import { applyEdits } from "../store/apply-edits.js";
import { buildMergeContiguousEdits, anchoredTauIds } from "../merge-contiguous-edits.js";
import { requireComposition } from "../pick-comp.js";
import { buildMusicEdits, type MusicSpec } from "./music-edits.js";
import { buildSpaceEdits, buildSplitEdits, type SpaceSpec, type SplitSpec } from "./space-edits.js";

/** A clip can't be trimmed to less than this (no inverting / zeroing). */
/** The least of a recording a clip is made of, about one frame. */
export const MIN_TRIM_DUR: RecDur = 0.02;

export interface TrimSpec {
  op: "trim";
  /** Composition NAME — disambiguates which tau when a clip id repeats across comps. */
  comp: string;
  tauId: string;
  edge: "start" | "end";
  /** New edge in the clip's REF coordinate (the audioSegment.offset space). */
  toSrcTime: RefT;
}

export type RedactSpec = {
  op: "redact";
  /** The track to silence. */
  track: TrackTarget;
} & (
  | /** in the track's SOURCE coordinate (audioSegment.offset space) — the lint mute path */
  { clock: "track"; s0: TrackT; s1: TrackT }
  | /** in SEQUENCE (combined-timeline) time — the source-panel cut-line drag — resolved by
   *  walking the tau sequence positions, which is correct across length-preserving
   *  spacers (where source time repeats) and offset/sped tracks */
  { clock: "seq"; s0: SeqT; s1: SeqT }
);

export interface CutSpec {
  op: "cut";
  /** Excise an interior source span [s0,s1] from a COMPOSITION clip — the other form of
   *  comp-trim: a mid-clip trim that drops a free-standing filler. The comp shortens by
   *  exactly s1−s0 (NO spacer); the clip splits into the before/after halves. An edge span
   *  (s0==clip start or s1==clip end) leaves one piece, without the fade of the edge it took. */
  comp: string;
  /** Target clip hint. Cuts queue behind other edits, so by apply time a prior edit may
   *  have split/renamed the clip the CLIENT saw — the span is stable (ref clock), the id
   *  is not. Omitted or stale, the kept clip containing [s0,s1] is resolved fresh. */
  tauId?: string;
  /** The mediaRefId the span's clock belongs to (the row's clip ref). A comp that plays from
   *  two sequences (e.g. interview + narration) has clips from BOTH covering the same
   *  seconds, each on its own clock, so the span fallback must stay on this ref. Omitted, the
   *  hinted clip's ref is used while that clip still exists; with neither, any ref (the old
   *  behaviour — every clip of a single-sequence comp shares one ref anyway). */
  refId?: string;
  /** On the clip's own clock (its ref's): sequence time in an ordinary composition. */
  s0: RefT;
  s1: RefT;
}

export interface RestoreSpec {
  op: "restore";
  /** The track to un-silence. */
  track: TrackTarget;
  /** SEQUENCE-time span to bring BACK. The reverse of redact: it must abut one edge of a
   *  gain:0 spacer; the neighbouring audio tau grows into the span (its source is
   *  contiguous with what was dropped) and the spacer shrinks by the same amount. */
  s0: SeqT;
  s1: SeqT;
}

export interface MergeSpec {
  op: "merge";
  /** Composition NAME — merges are composition-only (track-scene tau ids are referenced
   *  by alignmentSource; see the tau-contiguous-split rule header). */
  comp: string;
  /** The HEAD tau of the contiguous run to collapse. Intent, not geometry: the run's
   *  extent is re-derived from the live document at apply time, so a stale row can widen
   *  correctly — or, if the seam is gone, resolve to no edits rather than a wrong merge. */
  headTauId: string;
}

export interface RemoveTausSpec {
  op: "remove-taus";
  /** Composition NAME — composition-only, like merge: a track-scene tau id is referenced by
   *  `combinedRef…alignmentSource`, so dropping one needs a rebuild this does not do. */
  comp: string;
  /** The clips to delete, BY ID. Identity, not geometry — which is the whole point: a batch
   *  is applied after the caller has been removing rows one at a time, so every comp time it
   *  might have sent is stale. Ids are not. */
  tauIds: string[];
}

export interface AbsorbSpec {
  op: "absorb";
  /** Composition NAME — same disambiguation as TrimSpec. */
  comp: string;
  /** The sliver being dissolved. */
  sliverTauId: string;
  /** The neighbour that grows to take its place. */
  tauId: string;
  edge: "start" | "end";
  /** Where the neighbour's edge lands, in its REF coordinate. */
  toSrcTime: RefT;
}

export type FstEdit = TrimSpec | RedactSpec | CutSpec | RestoreSpec | MergeSpec | RemoveTausSpec | AbsorbSpec | SpaceSpec | SplitSpec | MusicSpec;

// ─── comp-trim ────────────────────────────────────────────────────────────────

/** Build the `replaceTau` that moves a composition clip's start or end edge.
 *  INWARD (trim) or OUTWARD (extend — restore removed material). The comp ripple
 *  is by construction either way: clip positions are cumulative durations, so a
 *  longer clip pushes everything after it out exactly as a shorter one pulls in.
 *  An outward move is bounded by the nearest same-ref neighbour clip in comp
 *  order — restoring may consume the whole removed gap (edges meet) but never
 *  overlap material another clip already plays. `leaving`: a clip that goes in the same write,
 *  which bounds nothing. */
export function buildCompTrimEdit(project: ResolvedProject, spec: TrimSpec, leaving?: string): Edit[] {
  const rc = requireComposition(project.compositions, spec.comp);
  const taus = rc.composition.timeline.superTau.taus;
  const idx = taus.findIndex((t) => t.id === spec.tauId);
  const tau = idx >= 0 ? taus[idx] : undefined;
  if (!tau) throw new Error(`trim: tau ${spec.tauId} not in composition "${spec.comp}"`);
  const a = tau.audioSegment;
  if (!a?.mediaRefId || a.offset == null || a.duration == null) {
    throw new Error(`trim: tau ${spec.tauId} is not a kept audio clip`);
  }

  const lo = a.offset;
  const hi = plus(a.offset, a.duration);
  const t = spec.toSrcTime;
  const EPS = 1e-6;
  // The edge may cross its own old position outward, but never invert the clip.
  if (spec.edge === "end" ? t <= lo : t >= hi) {
    throw new Error(`trim: ${spec.edge} edge ${t.toFixed(3)} would invert the clip (${lo.toFixed(3)}, ${hi.toFixed(3)})`);
  }
  // Outward bound: the nearest same-ref clip in comp order, provided the comp is
  // forward-ordered there (a reordered comp gets no bound — the user knows).
  //
  // "Nearest" skips clips from ANOTHER SEQUENCE. A comp that plays from two sequences
  // (e.g. interview + narration, each on its own clock) interleaves them, so the
  // clip immediately after an interview clip is often narration; stopping there left the
  // interview clip unbounded, free to grow over material the next interview clip already
  // plays. Clips whose ref is in no sequence (a regenerated narration WAV) or in the same
  // sequence still stop the scan exactly as before, so a single-sequence comp is unchanged.
  const otherSeq = otherSequence(project);
  if (spec.edge === "end" && t > hi + EPS) {
    for (let j = idx + 1; j < taus.length; j++) {
      const n = taus[j].audioSegment;
      if (!n?.mediaRefId || n.offset == null || taus[j].id === leaving) continue;
      if (otherSeq(a.mediaRefId, n.mediaRefId)) continue;
      if (n.mediaRefId === a.mediaRefId && n.offset >= hi - EPS && t > n.offset + EPS) {
        throw new Error(`trim: end edge ${t.toFixed(3)} would overlap the next clip (starts ${n.offset.toFixed(3)})`);
      }
      break; // only the immediate next audio clip bounds the gap
    }
  } else if (spec.edge === "start" && t < lo - EPS) {
    for (let j = idx - 1; j >= 0; j--) {
      const p = taus[j].audioSegment;
      if (!p?.mediaRefId || p.offset == null || p.duration == null || taus[j].id === leaving) continue;
      if (otherSeq(a.mediaRefId, p.mediaRefId)) continue;
      const pEnd = p.offset + p.duration;
      if (p.mediaRefId === a.mediaRefId && pEnd <= lo + EPS && t < pEnd - EPS) {
        throw new Error(`trim: start edge ${t.toFixed(3)} would overlap the previous clip (ends ${pEnd.toFixed(3)})`);
      }
      break;
    }
  }

  let newOffset: RefT, newDuration: number;
  if (spec.edge === "end") {
    newOffset = lo;
    newDuration = t - lo;
  } else {
    newOffset = t;
    newDuration = hi - t;
  }
  if (newDuration < MIN_TRIM_DUR) {
    throw new Error(`trim: resulting duration ${newDuration.toFixed(3)}s < ${MIN_TRIM_DUR}s minimum`);
  }

  return [{ type: "replaceTau", tauId: spec.tauId, newTaus: [pieceOf(a, newOffset, newDuration, tau)], trim: true }];
}

// ─── filler-cut (interior comp-trim) ──────────────────────────────────────────

/** The cuts that `spans` make in a clip covering [lo, hi]: clamped to the clip, in time order,
 *  each under MIN_TRIM_DUR dropped, and any two that overlap or leave MIN_TRIM_DUR or less
 *  between them merged into one. */
function mergedCuts<T extends RefT>(spans: { s0: T; s1: T }[], lo: T, hi: T): { s0: T; s1: T }[] {
  const cuts = spans
    .map((s) => ({ s0: later(lo, s.s0), s1: earlier(hi, s.s1) }))
    .filter((s) => s.s1 - s.s0 >= MIN_TRIM_DUR)
    .sort((x, y) => x.s0 - y.s0);
  const merged: { s0: T; s1: T }[] = [];
  for (const c of cuts) {
    const last = merged[merged.length - 1];
    if (last && c.s0 <= last.s1 + MIN_TRIM_DUR) last.s1 = later(last.s1, c.s1);
    else merged.push({ ...c });
  }
  return merged;
}

/** The kept pieces of an audio clip after excising the given SOURCE spans — the
 *  arithmetic shared by the single-span FST cut and the remove-fillers batch op.
 *  Spans are clamped to the clip; overlapping/adjacent spans merge; a kept sliver
 *  under MIN_TRIM_DUR is dropped into its neighbouring cut. Returns [] when the
 *  cuts consume the whole clip (replaceTau with [] removes the tau). */
export function keptPiecesAfterCuts(
  tau: Pick<Tau, "audioSegment" | "isBlocked">,
  spans: { s0: RefT; s1: RefT }[],
): TauSpec[] {
  const a = tau.audioSegment;
  if (!a) return [];
  const lo = a.offset;
  const hi = plus(lo, a.duration);
  const newTaus: TauSpec[] = [];
  let cursor = lo;
  for (const c of mergedCuts(spans, lo, hi)) {
    if (c.s0 - cursor >= MIN_TRIM_DUR) newTaus.push(pieceOf(a, cursor, c.s0 - cursor, tau));
    cursor = c.s1;
  }
  if (hi - cursor >= MIN_TRIM_DUR) newTaus.push(pieceOf(a, cursor, hi - cursor, tau));
  return newTaus;
}

/** Build the `replaceTau` that excises an interior span [s0,s1] from a composition clip,
 *  splitting it into its before/after halves and shortening the comp by exactly that span.
 *  This is the "remove this free-standing filler" edit; a span at an edge leaves one piece, and one that is
 *  all there is of the clip (a "you know" cut off on both sides) takes the clip out, as a range delete does. */
export function buildFillerCutEdit(project: ResolvedProject, spec: CutSpec): Edit[] {
  const rc = requireComposition(project.compositions, spec.comp);
  const taus = rc.composition.timeline.superTau.taus;
  const hinted = spec.tauId ? taus.find((t) => t.id === spec.tauId) : undefined;
  const refId = spec.refId ?? hinted?.audioSegment?.mediaRefId;
  const contains = (t: Tau) => {
    const seg = t.audioSegment;
    return (
      !!seg?.mediaRefId &&
      (!refId || seg.mediaRefId === refId) &&
      seg.offset != null &&
      seg.duration != null &&
      seg.offset - 1e-6 <= spec.s0 &&
      seg.offset + seg.duration + 1e-6 >= spec.s1
    );
  };
  // The id is a hint (see CutSpec.tauId): honor it while it still names the clip
  // containing the span; otherwise resolve by span against the CURRENT head.
  let tau = hinted;
  if (!tau || !contains(tau)) tau = taus.find(contains);
  if (!tau) {
    throw new Error(
      `cut: no kept clip in composition "${spec.comp}"${refId ? ` on ref ${refId.slice(0, 8)}` : ""} contains [${spec.s0.toFixed(3)}, ${spec.s1.toFixed(3)}]`,
    );
  }
  const a = tau.audioSegment;
  if (!a?.mediaRefId || a.offset == null || a.duration == null) {
    throw new Error(`cut: tau ${tau.id} is not a kept audio clip`);
  }
  const lo = a.offset;
  const hi = plus(a.offset, a.duration);
  const s0 = later(lo, spec.s0);
  const s1 = earlier(hi, spec.s1);
  if (!(s1 > s0)) throw new Error(`cut: empty span [${s0.toFixed(3)}, ${s1.toFixed(3)}]`);
  if (s1 - s0 < MIN_TRIM_DUR) throw new Error(`cut: span ${(s1 - s0).toFixed(3)}s < ${MIN_TRIM_DUR}s`);

  return [{ type: "replaceTau", tauId: tau.id, newTaus: keptPiecesAfterCuts(tau, [{ s0, s1 }]) }];
}

/** Batched composition cut: excise MANY source spans from one composition in a single
 *  Edit[]. The comp analogue of `buildTrackRedactBatchEdits`, and it exists for the same
 *  structural reason rather than for speed: spans are grouped by their covering clip and
 *  each clip gets ONE `replaceTau`, because two replaceTaus on the same tau cannot both
 *  land — the second would address a tau the first already split. Calling
 *  `buildFillerCutEdit` in a loop is only safe while every span lives in a different clip,
 *  which is exactly the assumption that broke redo of a multi-band `apply-strikes` (two
 *  struck utterances 2.3s apart shared one clip). Spans that no clip covers are returned in
 *  `skipped`, not thrown — the caller decides whether a partial batch is acceptable. */
export function buildCompCutBatchEdits(
  project: ResolvedProject,
  comp: string,
  /** `tauId`: only in that clip. Without it the first clip that has the span, wrong where two do. */
  spans: { s0: RefT; s1: RefT; tauId?: string }[],
  /** Only clips playing from this mediaRefId (the spans' clock). Without it a span lands on
   *  ANY clip covering its seconds — wrong once a comp plays from two sequences. */
  refId?: string,
): { edits: Edit[]; skipped: { spec: { s0: RefT; s1: RefT }; reason: string }[] } {
  const rc = requireComposition(project.compositions, comp);
  const taus = rc.composition.timeline.superTau.taus;
  const EPS = 1e-6;
  const skipped: { spec: { s0: RefT; s1: RefT }; reason: string }[] = [];
  const byTau = new Map<string, { tau: Tau; spans: { s0: RefT; s1: RefT }[] }>();
  for (const spec of spans) {
    if (spec.s1 - spec.s0 < MIN_TRIM_DUR) {
      skipped.push({ spec, reason: `span ${(spec.s1 - spec.s0).toFixed(3)}s < ${MIN_TRIM_DUR}s` });
      continue;
    }
    const tau = taus.find((t) => {
      const a = t.audioSegment;
      return (
        !!a?.mediaRefId &&
        (!refId || a.mediaRefId === refId) &&
        (!spec.tauId || t.id === spec.tauId) &&
        a.offset != null &&
        a.duration != null &&
        a.offset - EPS <= spec.s0 &&
        a.offset + a.duration + EPS >= spec.s1
      );
    });
    if (!tau) {
      skipped.push({ spec, reason: `no kept clip contains [${spec.s0.toFixed(3)}, ${spec.s1.toFixed(3)}]` });
      continue;
    }
    const entry = byTau.get(tau.id) ?? { tau, spans: [] };
    entry.spans.push(spec);
    byTau.set(tau.id, entry);
  }

  const edits: Edit[] = [];
  for (const { tau, spans: group } of byTau.values()) {
    // keptPiecesAfterCuts already clamps, merges and drops sub-MIN slivers for a span LIST.
    const newTaus = keptPiecesAfterCuts(tau, group);
    if (newTaus.length === 0) {
      // replaceTau with [] would delete the clip outright; a cut that consumes a whole clip
      // is a range delete, not this op. Refuse the group rather than silently restructuring.
      for (const spec of group) skipped.push({ spec, reason: "nothing left of the clip after excising" });
      continue;
    }
    edits.push({ type: "replaceTau", tauId: tau.id, newTaus });
  }
  return { edits, skipped };
}

// ─── track-redact ─────────────────────────────────────────────────────────────

/** Build the `replaceTau` (split with a gain:0 spacer) + `rebuildSequenceAlignment`
 *  that silences ONE track over [s0,s1] while the other track keeps playing. A clip played at another
 *  speed is refused: the silence, and every reader that finds it again (the reveal, the undo), counts
 *  one second of the track for one of the recording. */
export function buildTrackRedactEdit(project: ResolvedProject, spec: RedactSpec): Edit[] {
  const track = found("redact", resolveTrack(project, spec.track));
  const taus = track.scene.timeline.superTau.taus;

  let tau: AudioTau<TrackTau>;
  let s0: TrackT;
  let s1: TrackT;
  if (spec.clock === "seq") {
    // SEQUENCE-time span. Walk the tau sequence positions and find the audio tau whose
    // sequence span contains [s0,s1], then convert into that tau's source coordinate.
    // Correct across length-preserving spacers (source time repeats, so a raw source
    // match is ambiguous) and offset/sped tracks — unlike the source-offset finder below.
    let hit: { tau: AudioTau<TrackTau>; seqStart: SeqT } | null = null;
    for (const { tau: t, start, end } of trackPlaces(taus)) {
      if (isAudioTau(t) && t.audioSegment.offset != null && t.audioSegment.duration != null && start <= spec.s0 + 1e-6 && end >= spec.s1 - 1e-6) {
        hit = { tau: t, seqStart: start };
        break;
      }
    }
    if (!hit) {
      throw new Error(
        `redact: no audio tau on ${track.mediaRef.id} covers sequence [${spec.s0.toFixed(3)}, ${spec.s1.toFixed(3)}] ` +
          `(the span crosses a silence/gap on this track — drag within one clip)`,
      );
    }
    tau = hit.tau;
    const a = tau.audioSegment;
    s0 = later(a.offset, clipSrc(a, hit.seqStart, spec.s0));
    s1 = earlier(plus(a.offset, a.duration), clipSrc(a, hit.seqStart, spec.s1));
  } else {
    // SOURCE-coordinate span (a lint mute row). The audio tau whose source range
    // contains the span. (Ambiguous if spacers make a source time repeat — callers with
    // that risk should give sequence time.)
    const found = taus.find((t): t is AudioTau<TrackTau> => holdsSpan(t.audioSegment, spec.s0, spec.s1, 1e-6));
    if (!found) {
      throw new Error(`redact: no audio tau on ${track.mediaRef.id} covers [${spec.s0.toFixed(3)}, ${spec.s1.toFixed(3)}]`);
    }
    tau = found;
    const a = tau.audioSegment;
    s0 = later(a.offset, spec.s0);
    s1 = earlier(plus(a.offset, a.duration), spec.s1);
  }

  const a = tau.audioSegment;
  if (playsSped(a)) throw new Error(SPED_WHY);
  const lo = a.offset;
  const hi = plus(a.offset, a.duration);
  if (s1 - s0 < MIN_TRIM_DUR) {
    throw new Error(`redact: span [${s0.toFixed(3)}, ${s1.toFixed(3)}] too small`);
  }

  if (s0 - lo >= MIN_TRIM_DUR) s0 = settledEdge(lo, s0); // the cut reads back as itself (clip-edge.ts)
  const spacer = spacerSpec(s1 - s0);

  // A kept sliver under MIN_TRIM_DUR is too short to be its own clip, so it folds INTO the
  // silenced span and the spacer grows to cover it — the same policy the batch builder uses.
  // Dropping it instead loses that much output length (the tau shortens, the tracks drift
  // apart), which is exactly what happened before: a redact leaving a 10ms sliver silently
  // cost 10ms every time.
  const headSliver = s0 - lo < MIN_TRIM_DUR ? s0 - lo : 0;
  const tailSliver = hi - s1 < MIN_TRIM_DUR ? hi - s1 : 0;
  spacer.duration = (spacer.duration ?? 0) + headSliver + tailSliver;

  const newTaus: TauSpec[] = [];
  if (s0 - lo >= MIN_TRIM_DUR) newTaus.push(pieceOf(a, lo, s0 - lo));
  newTaus.push(spacer);
  if (hi - s1 >= MIN_TRIM_DUR) newTaus.push(pieceOf(a, s1, hi - s1));
  // the whole clip silenced: the silence is as long as the clip was, to the bit
  if (newTaus.length === 1) spacer.duration = a.duration;

  const edits = intoGaps(taus, new Map([[tau, newTaus]]));
  // Rebuild every sequence this track belongs to so the combined alignment + comp
  // text drop the silenced words consistently (no tau-text-drift).
  edits.push(...rebuildsForTracks(project, new Set([track.mediaRef.id])));
  return edits;
}

/**
 * The edits that give these clips of a track their pieces, where a silence that reaches the clip's edge
 * goes INTO the silence next to it: that one grows, and the clip keeps its id and loses the piece. Two
 * silences side by side look and sound like one, and the document would carry the run for ever (one
 * episode had 0.156 + 0.030 + 0.280 from three redacts of the same pause).
 *
 * Only where the silence is as long as what the recording has there (`fits`). Beside one the app made
 * by cutting time away too, the new silence stays its own: grown into the other, nothing would say
 * where in it the clip was, and an undo would put it back at another place.
 */
function intoGaps(taus: readonly TrackTau[], pieces: ReadonlyMap<TrackTau, TauSpec[]>): Edit[] {
  const gaps = new Map<TrackTau, number>(); // the silences that change, by their new length
  const lengthOf = (gap: TrackTau) => gaps.get(gap) ?? renderedDuration(gap.audioSegment);
  const edits: Edit[] = [];
  const goes = (t: TrackTau) => pieces.get(t)?.length === 1 && isSpacer(pieces.get(t)?.[0]); // silenced whole
  /** Is the silence that will be here, across the clips that go, as long as the recording between each two clips? */
  const fits = (i: number): boolean => {
    const silent = (t: TrackTau | undefined) => !!t && (isSpacer(t.audioSegment) || goes(t));
    let [l, r] = [i, i];
    while (silent(taus[l])) l--;
    while (silent(taus[r])) r++;
    let last: AudioSegment<TrackT> | undefined, quiet = 0; // at the track's start or end: nothing to disagree with
    for (const t of taus.slice(Math.max(l, 0), r + 1)) {
      const a = t.audioSegment;
      if (isSpacer(a)) { quiet += renderedDuration(a); continue; }
      if (last && (!a?.mediaRefId || a.mediaRefId !== last.mediaRefId || silencedIn(quiet, a.offset - plus(last.offset, last.duration), [last, a], 5e-3) === undefined)) return false;
      [last, quiet] = [a, 0];
    }
    return true;
  };
  let before: TrackTau | undefined; // the silence the clip being looked at comes right after
  taus.forEach((tau, i) => {
    const specs = [...(pieces.get(tau) ?? [])];
    if (specs.length === 0) {
      if (isSpacer(tau.audioSegment) && before && gaps.has(before) && taus[i - 1] !== before) {
        // the whole clip between two silences went: they are one
        gaps.set(before, lengthOf(before) + lengthOf(tau));
        gaps.set(tau, 0);
      } else before = isSpacer(tau.audioSegment) && fits(i) ? tau : undefined;
      return;
    }
    const whole = specs.length === 1;
    if (before && isSpacer(specs[0])) gaps.set(before, lengthOf(before) + (specs.shift()?.duration ?? 0));
    const next = taus[i + 1], last = specs.at(-1);
    if (next && last && isSpacer(next.audioSegment) && isSpacer(last) && fits(i + 1)) gaps.set(next, lengthOf(next) + (specs.pop()?.duration ?? 0));
    edits.push({ type: "replaceTau", tauId: tau.id, newTaus: specs });
    if (!whole || specs.length > 0) before = undefined;
  });
  for (const [gap, duration] of gaps) edits.push({ type: "replaceTau", tauId: gap.id, newTaus: duration > 0 ? [spacerSpec(duration)] : [] });
  return edits;
}

// ─── range delete (comp) / range redact (track) — the marquee-selection ops ──

export interface CompRangeDeleteSpec {
  comp: string;
  /** Selection in composition OUTPUT time. Every kept clip overlapping it loses the
   *  overlap (an interior overlap splits the clip in two — keptPiecesAfterCuts); a
   *  fully-covered clip is removed outright; a covered comp spacer shrinks/vanishes.
   *  The comp shortens by the selection by construction (positions are cumulative). */
  t0: CompT;
  t1: CompT;
}

/** Build the `replaceTau`s that delete a comp-time RANGE from a composition — the
 *  marquee gesture. One Edit per overlapped tau, all against the same pre-edit
 *  state (each targets a distinct tau, so they compose in one batch/one undo). */
export function buildCompRangeDeleteEdits(project: ResolvedProject, spec: CompRangeDeleteSpec): Edit[] {
  const rc = requireComposition(project.compositions, spec.comp);
  if (!(spec.t1 > spec.t0)) throw new Error(`delete-range: empty span [${spec.t0.toFixed(3)}, ${spec.t1.toFixed(3)}]`);
  const edits: Edit[] = [];
  for (const { tau, start: pos, end } of compPlaces(rc.composition.timeline.superTau.taus)) {
    const a = tau.audioSegment;
    // struck material the selection goes across goes with it; at an edge of it, it stays
    if (tau.isBlocked && a && pos > spec.t0 + 1e-6 && pos < spec.t1 - 1e-6) edits.push({ type: "replaceTau", tauId: tau.id, newTaus: [] });
    const ov0 = later(pos, spec.t0);
    const ov1 = earlier(end, spec.t1);
    if (end > pos && ov1 - ov0 >= playedLen(MIN_TRIM_DUR, a?.speed)) {
      if (a?.mediaRefId && a.offset != null && a.duration != null) {
        const s0 = clipSrc(a, pos, ov0), s1 = clipSrc(a, pos, ov1);
        // [] = clip fully covered → replaceTau removes it
        edits.push({ type: "replaceTau", tauId: tau.id, newTaus: keptPiecesAfterCuts(tau, [{ s0, s1 }]) });
      } else if (a) {
        // comp spacer — keep the uncovered head/tail, drop the covered middle
        const spacer = (dur: number): TauSpec => ({ mediaRefId: undefined, offset: asRef(0), duration: dur, gain: a.gain ?? 0, suppressAutoMerge: true });
        const newTaus: TauSpec[] = [];
        if (ov0 - pos >= playedLen(MIN_TRIM_DUR, 1)) newTaus.push(spacer(ov0 - pos));
        if (end - ov1 >= playedLen(MIN_TRIM_DUR, 1)) newTaus.push(spacer(end - ov1));
        edits.push({ type: "replaceTau", tauId: tau.id, newTaus });
      }
    }
  }
  if (edits.length === 0) {
    throw new Error(`delete-range: [${spec.t0.toFixed(3)}, ${spec.t1.toFixed(3)}] covers no removable material`);
  }
  return edits;
}

export interface TrackRedactRangeSpec {
  track: TrackTarget;
  /** SEQUENCE-time selection. Unlike the single redact (one clip only), the range may
   *  cross clip boundaries and existing silences: each overlapped audio tau gets its
   *  overlap silenced; gaps/spacers inside the range are already silent and skipped. */
  s0: SeqT;
  s1: SeqT;
}

/** Build the Edit[] that silences a sequence-time RANGE on one track — the lane
 *  marquee gesture. Maps the range onto each overlapped audio tau's source span,
 *  then reuses the batch assembly (one rebuild per affected sequence). */
export function buildTrackRedactRangeEdits(
  project: ResolvedProject,
  spec: TrackRedactRangeSpec,
): { edits: Edit[]; silenced: number } {
  const track = found("silence-range", resolveTrack(project, spec.track));
  if (!(spec.s1 > spec.s0)) throw new Error(`silence-range: empty span [${spec.s0.toFixed(3)}, ${spec.s1.toFixed(3)}]`);
  const spans: { track: TrackTarget; s0: TrackT; s1: TrackT }[] = [];
  let silenced = 0;
  for (const { tau, start: pos, end } of trackPlaces(track.scene.timeline.superTau.taus)) {
    const a = tau.audioSegment;
    const ov0 = later(pos, spec.s0);
    const ov1 = earlier(end, spec.s1);
    if (a?.mediaRefId && a.offset != null && a.duration != null && ov1 > ov0) {
      if (ov1 - ov0 >= MIN_TRIM_DUR) {
        if (playsSped(a)) throw new Error(SPED_WHY);
        spans.push({ track: trackById(track.mediaRef.id), s0: clipSrc(a, pos, ov0), s1: clipSrc(a, pos, ov1) });
        silenced += ov1 - ov0;
      }
    }
  }
  if (spans.length === 0) {
    throw new Error(`silence-range: [${spec.s0.toFixed(3)}, ${spec.s1.toFixed(3)}] overlaps no audio on this track (already silent?)`);
  }
  const { edits, skipped } = buildTrackRedactBatchEdits(project, spans);
  if (skipped.length > 0) {
    // spans came from walking the taus, so a skip means the walk and lookup disagree
    throw new Error(`silence-range: internal span mismatch (${skipped[0].reason})`);
  }
  return { edits, silenced };
}

export interface InsertSilenceSpec {
  /** The track to stretch. */
  track: TrackTarget;
  /** Insertion point on the SEQUENCE clock (the track scene's timeline position). */
  atSeq: SeqT;
  /** Seconds of silence to insert. */
  duration: PlayDur;
}

/** Insert `duration` seconds of silence into a track scene at sequence point
 *  `atSeq` — the length-CHANGING counterpart of the redact spacer (which is
 *  length-preserving). The scene is an ordered tau list, so everything after
 *  the point ripples later by construction — including any structure an earlier
 *  edit put there. Landing inside an existing spacer just stretches it; landing
 *  inside an audio tau splits it around a fresh spacer.
 *
 *  Track-level ONLY: composes with `stretchCompReferencesEdits` (comp offsets
 *  pin sequence material by value), `adjustSequenceDuration` (cached sequence
 *  length), and a trailing full `rebuildSequenceAlignment` (the standard
 *  cascade) — see lib/spread-edits.ts for the composition. */
export function buildTrackInsertSilenceEdit(project: ResolvedProject, spec: InsertSilenceSpec): Edit {
  const track = found("insert-silence", resolveTrack(project, spec.track));
  const taus = track.scene.timeline.superTau.taus;

  const places = trackPlaces(taus);
  for (const { tau, start: pos, end } of places) {
    const a = tau.audioSegment;
    if (holds(pos, end, spec.atSeq)) {
      const spacer = spacerSpec(spec.duration);
      if (!a?.mediaRefId) {
        // already silence here — stretch the existing spacer
        return { type: "replaceTau", tauId: tau.id, newTaus: [{ ...spacer, duration: renderedDuration(a) + spec.duration }] };
      }
      // onGrid: a spread insert placed on the 0.1 s grid stays exactly there through the clock
      // arithmetic, so on an on-grid clip the two pieces are whole tenths (TRACK_GRID).
      const src = onGrid(clipSrc(a, pos, spec.atSeq));
      const lo = a.offset;
      const hi = plus(a.offset, a.duration);
      const audio = (off: TrackT, dur: number): TauSpec => ({
        mediaRefId: a.mediaRefId,
        offset: off,
        duration: dur,
        gain: a.gain,
        speed: a.speed,
        suppressAutoMerge: true,
      });
      // A split that would leave a piece shorter than a frame moves the insert to that clip
      // edge instead — the whole clip stays. (It used to DROP the short piece: up to 20 ms of
      // audio gone from this track only, so everything after it sat that much off the other
      // track and off every composition. 245 tight-seam nudges on a real episode added up to 0.2 s.)
      const headShort = src - lo < MIN_TRIM_DUR;
      const tailShort = hi - src < MIN_TRIM_DUR;
      const whole = [audio(lo, a.duration)]; // the duration it has: `hi - lo` is not always that, to the bit
      const newTaus: TauSpec[] = headShort
        ? [spacer, ...whole]
        : tailShort
          ? [...whole, spacer]
          : [audio(lo, onGrid(src - lo)), spacer, audio(src, onGrid(hi - src))];
      return { type: "replaceTau", tauId: tau.id, newTaus };
    }
  }
  throw new Error(
    `insert-silence: sequence point ${spec.atSeq.toFixed(2)}s is past the end of track ${track.mediaRef.id.slice(0, 8)} (${(places.at(-1)?.end ?? 0).toFixed(2)}s)`,
  );
}

/** The inverse of `buildTrackInsertSilenceEdit`: remove `duration` seconds of
 *  silence at sequence point `atSeq`. `atSeq` must land at the START of a gain:0
 *  spacer holding at least `duration` of silence (the spread's inserted spacer).
 *  A spacer of exactly `duration` is dropped — its audio neighbours are
 *  source-contiguous (the insert split one clip around it), so playback rejoins
 *  seamlessly; the trailing `rebuildSequenceAlignment` re-derives the merge. A
 *  longer spacer (the insert stretched a pre-existing silence) is shrunk by
 *  `duration`. Returns `{ reason }` when the doc no longer matches — audio where
 *  the spacer should be, or too little silence — so the caller can grey the
 *  revert and fall back to undo (never hand-carves a divergent doc). */
export function buildTrackRemoveSilenceEdit(
  project: ResolvedProject,
  spec: InsertSilenceSpec,
): { edit: Edit } | { reason: string } {
  const track = resolveTrack(project, spec.track);
  if ("reason" in track) return { reason: `remove-silence: ${track.reason}` };
  const taus = track.scene.timeline.superTau.taus;
  const EPS = 1e-6;

  for (const { tau, start: pos } of trackPlaces(taus)) {
    const a = tau.audioSegment;
    // The spacer starts AT atSeq — match the tau whose start coincides with it.
    if (Math.abs(spec.atSeq - pos) <= 1e-3) {
      if (!isSpacer(a)) {
        return { reason: "the inserted silence is gone (audio here now — a later edit changed it) — use undo" };
      }
      const have = renderedDuration(a);
      if (have < spec.duration - 1e-3) {
        return { reason: "the inserted silence was shortened by a later edit — use undo" };
      }
      const left = have - spec.duration;
      const newTaus: TauSpec[] =
        left < MIN_TRIM_DUR
          ? [] // drop the spacer entirely; source-contiguous neighbours rejoin
          : [spacerSpec(left)];
      return { edit: { type: "replaceTau", tauId: tau.id, newTaus } };
    }
    if (spec.atSeq < pos - EPS) break; // walked past it without landing on a tau start
  }
  return { reason: `remove-silence: no spacer at sequence point ${spec.atSeq.toFixed(2)}s — use undo` };
}

/** A stretch of one track to silence, on that track's own clock. */
export interface TrackRedactSpan { track: TrackTarget; s0: TrackT; s1: TrackT }

/** A span that runs on into a stretch already silent (the word beside it was muted before), kept to the one clip it is heard in;
 *  the span as it was where that is no clip, or more than one. */
export function heardPart(project: ResolvedProject, spec: TrackRedactSpan): TrackRedactSpan {
  const track = resolveTrack(project, spec.track);
  if ("reason" in track) return spec;
  const on = track.scene.timeline.superTau.taus.flatMap(({ audioSegment: a }) => (a && a.offset < spec.s1 && plus(a.offset, a.duration) > spec.s0 ? [a] : []));
  return on.length === 1 ? { ...spec, s0: later(on[0].offset, spec.s0), s1: earlier(plus(on[0].offset, on[0].duration), spec.s1) } : spec;
}

/** Batched track-redact: silence MANY source spans in one Edit[] with a single
 *  `rebuildSequenceAlignment` per affected sequence. The sequential path
 *  (`buildTrackRedactEdit` per span) re-runs the full apply pipeline — including
 *  the ~10s alignment rebuild on a full-episode sequence — once PER SPAN; batching
 *  makes N redacts cost one rebuild. Spans are SOURCE-coordinate (the lint's
 *  payload), clamped per clip; overlapping/adjacent spans merge. Spans that don't
 *  land wholly inside one audio tau, or are in one played at another speed, are
 *  returned in `skipped`, not thrown — the batch caller reports them. */
export function buildTrackRedactBatchEdits(
  project: ResolvedProject,
  specs: readonly TrackRedactSpan[],
): { edits: Edit[]; applied: number; skipped: { spec: TrackRedactSpan; reason: string }[] } {
  const skipped: { spec: TrackRedactSpan; reason: string }[] = [];
  // spans grouped by track, then by the covering audio tau
  const byTau = new Map<string, { tau: AudioTau<TrackTau>; taus: TrackTau[]; spans: { s0: TrackT; s1: TrackT }[] }>();
  const touchedTracks = new Set<string>();
  for (const spec of specs) {
    const track = resolveTrack(project, spec.track);
    if ("reason" in track) {
      skipped.push({ spec, reason: track.reason });
      continue;
    }
    const taus = track.scene.timeline.superTau.taus;
    const tau = taus.find((t): t is AudioTau<TrackTau> => holdsSpan(t.audioSegment, spec.s0, spec.s1, 1e-6));
    if (!tau) {
      skipped.push({ spec, reason: `no audio tau covers [${spec.s0.toFixed(3)}, ${spec.s1.toFixed(3)}]` });
      continue;
    }
    if (playsSped(tau.audioSegment)) {
      skipped.push({ spec, reason: SPED_WHY });
      continue;
    }
    if (spec.s1 - spec.s0 < MIN_TRIM_DUR) {
      skipped.push({ spec, reason: "span too small" });
      continue;
    }
    const entry = byTau.get(tau.id) ?? { tau, taus, spans: [] };
    entry.spans.push({ s0: spec.s0, s1: spec.s1 });
    byTau.set(tau.id, entry);
    touchedTracks.add(track.mediaRef.id);
  }

  const pieces = new Map<TrackTau[], Map<TrackTau, TauSpec[]>>();
  for (const { tau, taus, spans } of byTau.values()) {
    const a = tau.audioSegment;
    const lo = a.offset;
    const hi = plus(a.offset, a.duration);
    const newTaus: TauSpec[] = [];
    let cursor = lo;
    for (const c of mergedCuts(spans, lo, hi)) {
      // a kept sliver under MIN_TRIM_DUR folds into the silenced span (its length is
      // preserved by the spacer, so the track stays aligned — same as the single builder)
      const spacerStart = c.s0 - cursor >= MIN_TRIM_DUR ? settledEdge(cursor, c.s0) : cursor; // clip-edge.ts
      if (spacerStart > cursor) newTaus.push(pieceOf(a, cursor, spacerStart - cursor));
      newTaus.push(spacerSpec(c.s1 - spacerStart));
      cursor = c.s1;
    }
    // one piece and nothing cut: the clip keeps its own duration, bit for bit
    if (newTaus.length === 0 && cursor === lo) continue;
    if (newTaus.length === 1 && !newTaus[0].mediaRefId && cursor >= hi - 1e-9) newTaus[0].duration = a.duration;
    else if (hi - cursor >= MIN_TRIM_DUR) newTaus.push(pieceOf(a, cursor, hi - cursor));
    else if (newTaus.length > 0 && hi > cursor) {
      // trailing sliver → extend the final spacer so the sequence length is unchanged
      const last = newTaus[newTaus.length - 1];
      if (!last.mediaRefId) last.duration = (last.duration ?? 0) + (hi - cursor);
      else newTaus.push(spacerSpec(hi - cursor));
    }
    pieces.set(taus, (pieces.get(taus) ?? new Map<TrackTau, TauSpec[]>()).set(tau, newTaus));
  }
  const edits = [...pieces].flatMap(([taus, of]) => intoGaps(taus, of));

  // ONE rebuild per sequence containing any touched track — the whole point of the batch.
  edits.push(...rebuildsForTracks(project, touchedTracks));
  return { edits, applied: specs.length - skipped.length, skipped };
}

/** Build the `replaceTau`s that bring back part of a silenced span — the inverse of
 *  `buildTrackRedactEdit`. The dragged span [s0,s1] (SEQUENCE time) must abut one edge of
 *  a gain:0 spacer; the audio tau on that edge grows into the span (revealing the source it
 *  had dropped, which is contiguous with its own offset/duration) and the spacer shrinks by
 *  the same amount — so the group's output length is preserved, exactly mirroring redact. */
export function buildTrackRestoreEdit(project: ResolvedProject, spec: RestoreSpec): Edit[] {
  const track = found("restore", resolveTrack(project, spec.track));
  const taus = track.scene.timeline.superTau.taus;

  // Walk sequence positions and find the silenced band whose span contains [s0,s1].
  //
  // A band is a RUN of consecutive gain:0 spacers, not a single tau. Adjacent spacers are one
  // gap to the eye, and the client deliberately treats them as one — `classifyGaps` (client/
  // derive.ts) coalesces them because classifying them individually is unanswerable. So the UI
  // offers a drag across the whole run, and matching one tau at a time refused gestures the UI
  // had legitimately offered: one real sequence's 5624.555–5625.021 is a 0.156 + 0.030 + 0.280 run, and
  // no single member covered the span the user dragged.
  const starts = trackTauStarts(taus); // each clip's start on the sequence clock
  let hit: { from: number; to: number; seqStart: SeqT; seqDur: number } | null = null;
  for (let i = 0; i < taus.length; i++) {
    const a = taus[i].audioSegment;
    const pos = starts[i];
    const seqDur = renderedDuration(a);
    if (a && !a.mediaRefId) {
      // extend across the whole run of spacers starting here
      let to = i, runDur = seqDur;
      while (to + 1 < taus.length) {
        const nx = taus[to + 1].audioSegment;
        if (!nx || nx.mediaRefId) break;
        runDur += renderedDuration(nx);
        to++;
      }
      if (pos <= spec.s0 + 1e-6 && pos + runDur >= spec.s1 - 1e-6) {
        hit = { from: i, to, seqStart: pos, seqDur: runDur };
        break;
      }
      i = to;
      continue;
    }
  }
  if (!hit) {
    throw new Error(
      `restore: no silenced gap on ${track.mediaRef.id} covers sequence [${spec.s0.toFixed(3)}, ${spec.s1.toFixed(3)}] ` +
        `(drag the edge of a removed band)`,
    );
  }
  const x = spec.s1 - spec.s0; // output seconds to bring back
  if (x < MIN_TRIM_DUR) throw new Error(`restore: span [${spec.s0.toFixed(3)}, ${spec.s1.toFixed(3)}] too small`);
  if (x > hit.seqDur + 1e-6) throw new Error(`restore: span exceeds the silenced gap`);

  // A restore that would leave a spacer remainder below MIN_TRIM_DUR snaps to a FULL restore:
  // the neighbour absorbs the WHOLE gap (its source is contiguous) and the spacer is dropped.
  // Growing the neighbour by only `x` while dropping the whole spacer removes `remain` of
  // output length that nothing gives back — a ~9ms length-loss. So the
  // neighbour grows by `grow` (the full gap when dropping the spacer, else the dragged span),
  // keeping neighbour-growth and spacer-shrink equal and the group length-preserving.
  const remain = hit.seqDur - x;
  const dropSpacer = remain < MIN_TRIM_DUR;
  const grow = dropSpacer ? hit.seqDur : x; // output seconds the neighbour absorbs

  const spacerEnd = hit.seqStart + hit.seqDur;
  const atLeft = Math.abs(spec.s0 - hit.seqStart) < 1e-3; // span touches the band's LEFT edge → grow the left neighbour
  const prev = taus[hit.from - 1]?.audioSegment;
  const next = taus[hit.to + 1]?.audioSegment;
  const prevOk = prev?.mediaRefId && prev.offset != null && prev.duration != null;
  const nextOk = next?.mediaRefId && next.offset != null && next.duration != null;

  const edits: Edit[] = [];
  if (atLeft && prevOk) {
    // grow the left neighbour rightward into the span: its source continues past its end
    const speed = prev.speed || 1;
    edits.push({
      type: "replaceTau",
      tauId: taus[hit.from - 1].id,
      newTaus: [pieceOf(prev, prev.offset, onGrid(prev.duration + grow * speed))],
    });
  } else if (nextOk && Math.abs(spec.s1 - spacerEnd) < 1e-3) {
    // grow the right neighbour leftward into the span: reveal the source just before its start
    const speed = next.speed || 1;
    edits.push({
      type: "replaceTau",
      tauId: taus[hit.to + 1].id,
      newTaus: [pieceOf(next, plus(next.offset, -(grow * speed)), onGrid(next.duration + grow * speed))],
    });
  } else {
    throw new Error(`restore: span must abut an audio clip on this track (drag from a removed-band edge)`);
  }

  // Shrink the band by the same amount the neighbour grew (or drop it entirely on a full /
  // snapped-full restore, so the neighbour's full-gap growth exactly offsets it).
  //
  // A multi-spacer run collapses to ONE spacer carrying the remainder: the members are
  // indistinguishable gain:0 no-media fills, the total output length is what has to be
  // preserved, and collapsing them retires the very ambiguity that made this band unmatchable.
  edits.push({
    type: "replaceTau",
    tauId: taus[hit.from].id,
    newTaus: dropSpacer ? [] : [spacerSpec(remain)],
  });
  for (let k = hit.from + 1; k <= hit.to; k++) {
    edits.push({ type: "replaceTau", tauId: taus[k].id, newTaus: [] });
  }

  edits.push(...rebuildsForTracks(project, new Set([track.mediaRef.id])));
  return edits;
}

// ─── dispatch ─────────────────────────────────────────────────────────────────

/** Build the Edit[] for any FST operation (pure). */
export function buildFstEdits(project: ResolvedProject, e: FstEdit): Edit[] {
  if (e.op === "trim") return buildCompTrimEdit(project, e);
  if (e.op === "cut") return buildFillerCutEdit(project, e);
  if (e.op === "restore") return buildTrackRestoreEdit(project, e);
  if (e.op === "merge") return buildMergeEdit(project, e);
  if (e.op === "remove-taus") return buildRemoveTausEdits(project, e);
  if (e.op === "absorb") return buildAbsorbSliverEdits(project, e);
  if (e.op === "space") return buildSpaceEdits(project, e);
  if (e.op === "split") return buildSplitEdits(project, e);
  if (e.op === "music") return buildMusicEdits(project, e);
  return buildTrackRedactEdit(project, e);
}

/**
 * Dissolve a sliver into a neighbour: drop the residue clip AND grow the neighbour's edge
 * to take its place, as ONE commit.
 *
 * Both halves already exist as primitives — this is `replaceTau` with no replacements plus
 * `buildCompTrimEdit`. It is one function, and one commit, because the halves are only
 * correct together: the delete alone shortens the composition, and the grow alone lengthens
 * it. Split across two commits they would be separately undoable, and an undo landing
 * between them leaves the comp the wrong length with no row explaining why.
 *
 * The sliver bounds nothing: it usually sits on the very audio its neighbour grows over, and it is
 * going. The clip past it does (`buildCompTrimEdit`).
 *
 * Whether the swap is inaudible is NOT decided here: `absorbOfferFor` (lib/fst/absorb.ts)
 * owns the two silence gates, and this builder executes an offer that already passed them.
 * It re-checks only what it can see — that both taus are still live audio clips — so a
 * stale offer fails loudly instead of trimming the wrong clip.
 */
export function buildAbsorbSliverEdits(project: ResolvedProject, spec: AbsorbSpec): Edit[] {
  const rc = requireComposition(project.compositions, spec.comp);
  const taus = rc.composition.timeline.superTau.taus;
  const sliver = taus.find((t) => t.id === spec.sliverTauId);
  if (!sliver) throw new Error(`absorb: sliver ${spec.sliverTauId} is no longer in "${spec.comp}" — re-run lint`);
  if (!sliver.audioSegment?.mediaRefId) throw new Error(`absorb: sliver ${spec.sliverTauId} is not an audio clip`);
  if (!taus.some((t) => t.id === spec.tauId)) {
    throw new Error(`absorb: neighbour ${spec.tauId} is no longer in "${spec.comp}" — re-run lint`);
  }
  const grow = buildCompTrimEdit(project, {
    op: "trim",
    comp: spec.comp,
    tauId: spec.tauId,
    edge: spec.edge,
    toSrcTime: spec.toSrcTime,
  }, sliver.id);
  return [...grow, { type: "replaceTau", tauId: sliver.id, newTaus: [] }];
}

/**
 * Delete whole clips by id, in one commit.
 *
 * The batch form of the tau-suspect-sliver resolve. `replaceTau` with no replacements is
 * exactly what a fully-covered `delete-range` produces for one clip, so a batch is the
 * single-clip removal repeated — same primitive, one History row, one undo.
 *
 * BY ID, never by span. Removing clips one at a time shifts every later comp time, so a
 * batch assembled from a list the user has been working down would be reasoning off stale
 * coordinates. Ids survive that.
 *
 * Ids that no longer resolve are SKIPPED, not fatal: in a supervised batch ("ignore the
 * keepers, remove the rest") a row may have been removed individually first, and failing
 * the whole commit for one already-done row would be obstructive. Throws only when nothing
 * resolves at all, which means the request was stale wholesale and the caller should relint.
 */
export function buildRemoveTausEdits(project: ResolvedProject, spec: RemoveTausSpec): Edit[] {
  const rc = requireComposition(project.compositions, spec.comp);
  const live = new Set(rc.composition.timeline.superTau.taus.map((t) => t.id));
  const edits: Edit[] = [];
  for (const id of new Set(spec.tauIds)) {
    if (!live.has(id)) continue;
    edits.push({ type: "replaceTau", tauId: id, newTaus: [] });
  }
  if (edits.length === 0) {
    throw new Error(
      `remove-taus: none of the ${spec.tauIds.length} clip(s) are still in "${spec.comp}" — re-run lint`,
    );
  }
  return edits;
}

/** Collapse one contiguous run (the tau-contiguous-split resolve). Delegates to the
 *  rule's builder so the button and `lint --fix` are literally the same code — the run
 *  is re-derived here from the live comp, not trusted from the request. */
export function buildMergeEdit(project: ResolvedProject, spec: MergeSpec): Edit[] {
  const rc = requireComposition(project.compositions, spec.comp);
  const edits = buildMergeContiguousEdits(
    rc.composition.timeline.superTau.taus,
    anchoredTauIds(rc.composition.timeline),
    [spec.headTauId],
  );
  if (!edits.length) {
    // Refuse rather than approximate: the seam this row described no longer exists
    // (already merged, or an edit landed on it since the lint that produced the row).
    throw new Error(`merge: no contiguous run starts at tau ${spec.headTauId.slice(0, 8)} — re-run lint`);
  }
  return edits;
}

/** Apply an FST operation and return the re-resolved project (pure — no I/O). */
export function applyFstEdit(project: ResolvedProject, e: FstEdit, opts?: { share?: boolean }): ResolvedProject {
  return applyEdits(project, buildFstEdits(project, e), opts);
}

// ─── helpers ────────────────────────────────────────────────────────────────

/** `(a, b) => true` when refs a and b play from DIFFERENT sequences: each belongs to at least
 *  one sequence (as its combined ref, or as one of its tracks' refs) and they share none. A ref
 *  in no sequence (a standalone WAV) is never "other" — it keeps the old comp-order behaviour.
 *  No imports on purpose: this file is bundled into the FST client. */
export function otherSequence(project: ResolvedProject): (a: string, b: string) => boolean {
  const seqsOf = new Map<string, Set<string>>();
  const add = (ref: string, seq: string) => {
    const s = seqsOf.get(ref) ?? new Set<string>();
    s.add(seq);
    seqsOf.set(ref, s);
  };
  for (const sq of project.sequences ?? []) {
    add(sq.mediaRef.id, sq.mediaRef.id);
    for (const t of sq.tracks) add(t.mediaRef.id, sq.mediaRef.id);
  }
  return (a, b) => {
    if (a === b) return false;
    const sa = seqsOf.get(a);
    const sb = seqsOf.get(b);
    if (!sa || !sb) return false;
    for (const s of sa) if (sb.has(s)) return false;
    return true;
  };
}
