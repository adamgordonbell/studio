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
 *      it from the track's formattedWords, so the audible-cut lint's `wordAt(seam)`
 *      goes null on re-lint → the redact-other row clears.
 *
 * Pure and server-free — applyEdits + ProjectStore live one layer up (fst-serve).
 */

import type { CompT, RefT, SeqT, TrackT } from "../clock-types.js";
import { onGrid, snapCutsOutward } from "../track-grid.js";
import { asTrackName, type TrackName, type TrackRefId } from "../id-types.js";
import { tauCompStarts } from "../coordinate-clock.js";
import type { AlignmentWord, ResolvedProject, Tau } from "../types.js";
import type { Edit, TauSpec } from "../store/types.js";
import { applyEdits } from "../store/apply-edits.js";
import { buildMergeContiguousEdits, anchoredTauIds } from "../lint/rules/tau-contiguous-split.js";

/** A clip can't be trimmed to less than this (no inverting / zeroing). */
export const MIN_TRIM_DUR = 0.02; // s — ~ one frame

export interface TrimSpec {
  op: "trim";
  /** Composition NAME — disambiguates which tau when a clip id repeats across comps. */
  comp: string;
  tauId: string;
  edge: "start" | "end";
  /** New edge in the clip's REF coordinate (the audioSegment.offset space). */
  toSrcTime: number;
}

export interface RedactSpec {
  op: "redact";
  /** The track to silence — by its per-track mediaRefId, or by speaker name. */
  trackMediaRefId?: TrackRefId;
  speaker?: string;
  /** Span to silence. By default in the track's SOURCE coordinate (audioSegment.offset
   *  space) — the lint redact-other path. When `seqCoord` is set the span is in SEQUENCE
   *  (combined-timeline) time — the source-panel cut-line drag — and is resolved by
   *  walking the tau sequence positions, which is correct across length-preserving
   *  spacers (where source time repeats) and offset/sped tracks. */
  s0: TrackT | SeqT;
  s1: TrackT | SeqT;
  /** true = s0/s1 are SeqT; absent/false = TrackT on the named track. */
  seqCoord?: boolean;
}

export interface CutSpec {
  op: "cut";
  /** Excise an interior source span [s0,s1] from a COMPOSITION clip — the other form of
   *  comp-trim: a mid-clip trim that drops a free-standing filler. The comp shortens by
   *  exactly s1−s0 (NO spacer); the clip splits into the before/after halves. An edge span
   *  (s0==clip start or s1==clip end) degenerates to a plain edge trim. */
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
  /** The track to un-silence — by its per-track mediaRefId, or by speaker name. */
  trackMediaRefId?: TrackRefId;
  speaker?: string;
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
  toSrcTime: number;
}

export type FstEdit = TrimSpec | RedactSpec | CutSpec | RestoreSpec | MergeSpec | RemoveTausSpec | AbsorbSpec;

// ─── comp-trim ────────────────────────────────────────────────────────────────

/** Build the `replaceTau` that moves a composition clip's start or end edge.
 *  INWARD (trim) or OUTWARD (extend — restore removed material). The comp ripple
 *  is by construction either way: clip positions are cumulative durations, so a
 *  longer clip pushes everything after it out exactly as a shorter one pulls in.
 *  An outward move is bounded by the nearest same-ref neighbour clip in comp
 *  order — restoring may consume the whole removed gap (edges meet) but never
 *  overlap material another clip already plays. */
export function buildCompTrimEdit(project: ResolvedProject, spec: TrimSpec): Edit[] {
  const rc = findComposition(project, spec.comp);
  if (!rc) throw new Error(`trim: composition "${spec.comp}" not found`);
  const taus = rc.composition.timeline.superTau.taus;
  const idx = taus.findIndex((t) => t.id === spec.tauId);
  const tau = idx >= 0 ? taus[idx] : undefined;
  if (!tau) throw new Error(`trim: tau ${spec.tauId} not in composition "${spec.comp}"`);
  const a = tau.audioSegment;
  if (!a?.mediaRefId || a.offset == null || a.duration == null) {
    throw new Error(`trim: tau ${spec.tauId} is not a kept audio clip`);
  }

  const lo = a.offset;
  const hi = a.offset + a.duration;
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
      if (!n?.mediaRefId || n.offset == null) continue;
      if (otherSeq(a.mediaRefId, n.mediaRefId)) continue;
      if (n.mediaRefId === a.mediaRefId && n.offset >= hi - EPS && t > n.offset + EPS) {
        throw new Error(`trim: end edge ${t.toFixed(3)} would overlap the next clip (starts ${n.offset.toFixed(3)})`);
      }
      break; // only the immediate next audio clip bounds the gap
    }
  } else if (spec.edge === "start" && t < lo - EPS) {
    for (let j = idx - 1; j >= 0; j--) {
      const p = taus[j].audioSegment;
      if (!p?.mediaRefId || p.offset == null || p.duration == null) continue;
      if (otherSeq(a.mediaRefId, p.mediaRefId)) continue;
      const pEnd = p.offset + p.duration;
      if (p.mediaRefId === a.mediaRefId && pEnd <= lo + EPS && t < pEnd - EPS) {
        throw new Error(`trim: start edge ${t.toFixed(3)} would overlap the previous clip (ends ${pEnd.toFixed(3)})`);
      }
      break;
    }
  }

  let newOffset: number, newDuration: number;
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

  const newSpec: TauSpec = {
    mediaRefId: a.mediaRefId,
    offset: newOffset,
    duration: newDuration,
    speed: a.speed ?? 1,
    gain: a.gain ?? 1,
    suppressAutoMerge: true,
    // text omitted → applyEdits re-carves from the (shorter) span.
  };
  return [{ type: "replaceTau", tauId: spec.tauId, newTaus: [newSpec] }];
}

// ─── filler-cut (interior comp-trim) ──────────────────────────────────────────

/** The kept pieces of an audio clip after excising the given SOURCE spans — the
 *  arithmetic shared by the single-span FST cut and the remove-fillers batch op.
 *  Spans are clamped to the clip; overlapping/adjacent spans merge; a kept sliver
 *  under MIN_TRIM_DUR is dropped into its neighbouring cut. Returns [] when the
 *  cuts consume the whole clip (replaceTau with [] removes the tau). */
export function keptPiecesAfterCuts(
  a: { mediaRefId?: string; offset?: number; duration?: number; speed?: number; gain?: number },
  spans: { s0: number; s1: number }[],
): TauSpec[] {
  const lo = a.offset ?? 0;
  const hi = lo + (a.duration ?? 0);
  // clamp, drop empties, sort, merge overlaps/adjacency
  const cuts = spans
    .map((s) => ({ s0: Math.max(lo, s.s0), s1: Math.min(hi, s.s1) }))
    .filter((s) => s.s1 - s.s0 >= MIN_TRIM_DUR)
    .sort((x, y) => x.s0 - y.s0);
  const merged: { s0: number; s1: number }[] = [];
  for (const c of cuts) {
    const last = merged[merged.length - 1];
    if (last && c.s0 <= last.s1 + MIN_TRIM_DUR) last.s1 = Math.max(last.s1, c.s1);
    else merged.push({ ...c });
  }
  const piece = (off: number, dur: number): TauSpec => ({
    mediaRefId: a.mediaRefId,
    offset: off,
    duration: dur,
    speed: a.speed ?? 1,
    gain: a.gain ?? 1,
    suppressAutoMerge: true,
  });
  const newTaus: TauSpec[] = [];
  let cursor = lo;
  for (const c of merged) {
    if (c.s0 - cursor >= MIN_TRIM_DUR) newTaus.push(piece(cursor, c.s0 - cursor));
    cursor = c.s1;
  }
  if (hi - cursor >= MIN_TRIM_DUR) newTaus.push(piece(cursor, hi - cursor));
  return newTaus;
}

/** Build the `replaceTau` that excises an interior span [s0,s1] from a composition clip,
 *  splitting it into its before/after halves and shortening the comp by exactly that span.
 *  This is the "remove this free-standing filler" edit; an edge span degenerates to a trim. */
export function buildFillerCutEdit(project: ResolvedProject, spec: CutSpec): Edit[] {
  const rc = findComposition(project, spec.comp);
  if (!rc) throw new Error(`cut: composition "${spec.comp}" not found`);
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
  const hi = a.offset + a.duration;
  const s0 = Math.max(lo, spec.s0);
  const s1 = Math.min(hi, spec.s1);
  if (!(s1 > s0)) throw new Error(`cut: empty span [${s0.toFixed(3)}, ${s1.toFixed(3)}]`);
  if (s1 - s0 < MIN_TRIM_DUR) throw new Error(`cut: span ${(s1 - s0).toFixed(3)}s < ${MIN_TRIM_DUR}s`);

  const newTaus = keptPiecesAfterCuts(a, [{ s0, s1 }]);
  if (newTaus.length === 0) {
    throw new Error(`cut: nothing left after excising [${s0.toFixed(3)}, ${s1.toFixed(3)}] from the clip`);
  }
  return [{ type: "replaceTau", tauId: tau.id, newTaus }];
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
  spans: { s0: number; s1: number }[],
  /** Only clips playing from this mediaRefId (the spans' clock). Without it a span lands on
   *  ANY clip covering its seconds — wrong once a comp plays from two sequences. */
  refId?: string,
): { edits: Edit[]; skipped: { spec: { s0: number; s1: number }; reason: string }[] } {
  const rc = findComposition(project, comp);
  if (!rc) throw new Error(`cut: composition "${comp}" not found`);
  const taus = rc.composition.timeline.superTau.taus;
  const EPS = 1e-6;
  const skipped: { spec: { s0: number; s1: number }; reason: string }[] = [];
  const byTau = new Map<string, { tau: Tau; spans: { s0: number; s1: number }[] }>();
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
    const newTaus = keptPiecesAfterCuts(tau.audioSegment!, group);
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
 *  that silences ONE track over [s0,s1] while the other track keeps playing. */
export function buildTrackRedactEdit(project: ResolvedProject, spec: RedactSpec): Edit[] {
  const track = resolveTrack(project, spec);
  if (!track) {
    throw new Error(`redact: track not found (${spec.trackMediaRefId ?? spec.speaker ?? "?"})`);
  }
  const taus = track.scene.timeline.superTau.taus;

  let tau: Tau;
  let s0: number;
  let s1: number;
  if (spec.seqCoord) {
    // SEQUENCE-time span. Walk the tau sequence positions and find the audio tau whose
    // sequence span contains [s0,s1], then convert into that tau's source coordinate.
    // Correct across length-preserving spacers (source time repeats, so a raw source
    // match is ambiguous) and offset/sped tracks — unlike the source-offset finder below.
    let pos = 0;
    let hit: { tau: Tau; seqStart: number; speed: number } | null = null;
    for (const t of taus) {
      const a = t.audioSegment;
      const seqDur = (a?.duration ?? 0) / (a?.speed || 1);
      if (a?.mediaRefId && a.offset != null && a.duration != null && pos <= spec.s0 + 1e-6 && pos + seqDur >= spec.s1 - 1e-6) {
        hit = { tau: t, seqStart: pos, speed: a.speed ?? 1 };
        break;
      }
      pos += seqDur;
    }
    if (!hit) {
      throw new Error(
        `redact: no audio tau on ${track.mediaRef.id} covers sequence [${spec.s0.toFixed(3)}, ${spec.s1.toFixed(3)}] ` +
          `(the span crosses a silence/gap on this track — drag within one clip)`,
      );
    }
    tau = hit.tau;
    const a = tau.audioSegment!;
    s0 = Math.max(a.offset, a.offset + (spec.s0 - hit.seqStart) * hit.speed);
    s1 = Math.min(a.offset + a.duration, a.offset + (spec.s1 - hit.seqStart) * hit.speed);
  } else {
    // SOURCE-coordinate span (lint redact-other). The audio tau whose source range
    // contains the span. (Ambiguous if spacers make a source time repeat — callers with
    // that risk should use seqCoord.)
    const found = taus.find((t) => {
      const a = t.audioSegment;
      return (
        a?.mediaRefId && a.offset != null && a.duration != null && a.offset <= spec.s0 + 1e-6 && a.offset + a.duration >= spec.s1 - 1e-6
      );
    });
    if (!found) {
      throw new Error(`redact: no audio tau on ${track.mediaRef.id} covers [${spec.s0.toFixed(3)}, ${spec.s1.toFixed(3)}]`);
    }
    tau = found;
    const a = tau.audioSegment!;
    s0 = Math.max(a.offset, spec.s0);
    s1 = Math.min(a.offset + a.duration, spec.s1);
  }

  const a = tau.audioSegment!;
  const lo = a.offset;
  const hi = a.offset + a.duration;
  if (s1 - s0 < MIN_TRIM_DUR) {
    throw new Error(`redact: span [${s0.toFixed(3)}, ${s1.toFixed(3)}] too small`);
  }

  // onto the track grid where silence allows (track-grid.ts), as the batch builder does
  const one = [{ s0, s1 }];
  snapCutsOutward(one, lo, hi, track.alignment);
  ({ s0, s1 } = one[0]);

  const mediaRefId = a.mediaRefId!;
  const gain = a.gain ?? 1;
  const speed = a.speed ?? 1;
  const audio = (off: number, dur: number): TauSpec => ({
    mediaRefId,
    offset: off,
    duration: onGrid(dur),
    gain,
    speed,
    suppressAutoMerge: true,
  });
  const spacer: TauSpec = { mediaRefId: undefined, offset: 0, duration: onGrid(s1 - s0), gain: 0, suppressAutoMerge: true };

  // A kept sliver under MIN_TRIM_DUR is too short to be its own clip, so it folds INTO the
  // silenced span and the spacer grows to cover it — the same policy the batch builder uses.
  // Dropping it instead loses that much output length (the tau shortens, the tracks drift
  // apart), which is exactly what happened before: a redact leaving a 10ms sliver silently
  // cost 10ms every time.
  const headSliver = s0 - lo < MIN_TRIM_DUR ? s0 - lo : 0;
  const tailSliver = hi - s1 < MIN_TRIM_DUR ? hi - s1 : 0;
  spacer.duration = (spacer.duration ?? 0) + headSliver + tailSliver;

  const newTaus: TauSpec[] = [];
  if (s0 - lo >= MIN_TRIM_DUR) newTaus.push(audio(lo, s0 - lo));
  newTaus.push(spacer);
  if (hi - s1 >= MIN_TRIM_DUR) newTaus.push(audio(s1, hi - s1));
  // the whole clip silenced: the silence is as long as the clip was, to the bit
  if (newTaus.length === 1) spacer.duration = a.duration;

  const edits: Edit[] = [{ type: "replaceTau", tauId: tau.id, newTaus }];

  // GROW AN ABUTTING SPACER RATHER THAN ADDING ANOTHER. When this redact reaches an edge of
  // its tau (no audio sliver left over there) and the tau next door is already a gain:0
  // spacer, the two would sit side by side as separate taus — indistinguishable to the eye,
  // to the ear, and in the rendered output, but a run the document has to carry forever. The
  // runs accumulate: one episode had a 0.156 + 0.030 + 0.280 triple from three separate redacts of
  // effectively the same silence. Fold instead — the neighbour's length moves into this
  // spacer and the neighbour is dropped. Both replaceTaus target distinct taus and are built
  // against the same pre-edit state, so they compose in the one batch/one undo.
  const idx = taus.indexOf(tau);
  const renderedOf = (t?: Tau): number => {
    const s = t?.audioSegment;
    return s && !s.mediaRefId ? (s.duration ?? 0) / (s.speed || 1) : 0;
  };
  if (newTaus[0] === spacer) {
    const prevDur = renderedOf(taus[idx - 1]);
    if (prevDur > 0) {
      spacer.duration = (spacer.duration ?? 0) + prevDur;
      edits.push({ type: "replaceTau", tauId: taus[idx - 1].id, newTaus: [] });
    }
  }
  if (newTaus[newTaus.length - 1] === spacer) {
    const nextDur = renderedOf(taus[idx + 1]);
    if (nextDur > 0) {
      spacer.duration = (spacer.duration ?? 0) + nextDur;
      edits.push({ type: "replaceTau", tauId: taus[idx + 1].id, newTaus: [] });
    }
  }
  // Rebuild every sequence this track belongs to so the combined alignment + comp
  // text drop the silenced words consistently (no tau-text-drift).
  for (const seq of project.sequences) {
    if (seq.tracks.some((tr) => tr.mediaRef.id === track.mediaRef.id)) {
      edits.push({ type: "rebuildSequenceAlignment", sequenceMediaRefId: seq.mediaRef.id });
    }
  }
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
  const rc = findComposition(project, spec.comp);
  if (!rc) throw new Error(`delete-range: composition "${spec.comp}" not found`);
  if (!(spec.t1 > spec.t0)) throw new Error(`delete-range: empty span [${spec.t0.toFixed(3)}, ${spec.t1.toFixed(3)}]`);
  const edits: Edit[] = [];
  let pos = 0;
  for (const tau of rc.composition.timeline.superTau.taus) {
    const a = tau.audioSegment;
    const rendered = (a?.duration ?? 0) / (a?.speed || 1);
    const end = pos + rendered;
    const ov0 = Math.max(pos, spec.t0);
    const ov1 = Math.min(end, spec.t1);
    if (rendered > 0 && ov1 - ov0 >= MIN_TRIM_DUR) {
      if (a?.mediaRefId && a.offset != null && a.duration != null) {
        const speed = a.speed ?? 1;
        const s0 = a.offset + (ov0 - pos) * speed;
        const s1 = a.offset + (ov1 - pos) * speed;
        // [] = clip fully covered → replaceTau removes it
        edits.push({ type: "replaceTau", tauId: tau.id, newTaus: keptPiecesAfterCuts(a, [{ s0, s1 }]) });
      } else if (a) {
        // comp spacer — keep the uncovered head/tail, drop the covered middle
        const spacer = (dur: number): TauSpec => ({ mediaRefId: undefined, offset: 0, duration: dur, gain: a.gain ?? 0, suppressAutoMerge: true });
        const newTaus: TauSpec[] = [];
        if (ov0 - pos >= MIN_TRIM_DUR) newTaus.push(spacer(ov0 - pos));
        if (end - ov1 >= MIN_TRIM_DUR) newTaus.push(spacer(end - ov1));
        edits.push({ type: "replaceTau", tauId: tau.id, newTaus });
      }
    }
    pos = end;
  }
  if (edits.length === 0) {
    throw new Error(`delete-range: [${spec.t0.toFixed(3)}, ${spec.t1.toFixed(3)}] covers no removable material`);
  }
  return edits;
}

export interface TrackRedactRangeSpec {
  trackMediaRefId?: TrackRefId;
  speaker?: string;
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
  const track = resolveTrack(project, spec);
  if (!track) throw new Error(`silence-range: track not found (${spec.trackMediaRefId ?? spec.speaker ?? "?"})`);
  if (!(spec.s1 > spec.s0)) throw new Error(`silence-range: empty span [${spec.s0.toFixed(3)}, ${spec.s1.toFixed(3)}]`);
  const spans: { trackMediaRefId: TrackRefId; s0: number; s1: number }[] = [];
  let silenced = 0;
  let pos = 0;
  for (const tau of track.scene.timeline.superTau.taus) {
    const a = tau.audioSegment;
    const seqDur = (a?.duration ?? 0) / (a?.speed || 1);
    const end = pos + seqDur;
    const ov0 = Math.max(pos, spec.s0);
    const ov1 = Math.min(end, spec.s1);
    if (a?.mediaRefId && a.offset != null && a.duration != null && ov1 > ov0) {
      const speed = a.speed ?? 1;
      if ((ov1 - ov0) * speed >= MIN_TRIM_DUR) {
        spans.push({ trackMediaRefId: track.mediaRef.id, s0: a.offset + (ov0 - pos) * speed, s1: a.offset + (ov1 - pos) * speed });
        silenced += ov1 - ov0;
      }
    }
    pos = end;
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
  /** The track to stretch — by its per-track mediaRefId, or by speaker name. */
  trackMediaRefId?: TrackRefId;
  speaker?: string;
  /** Insertion point on the SEQUENCE clock (the track scene's timeline position). */
  atSeq: SeqT;
  /** Seconds of silence to insert. */
  duration: number;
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
  const track = resolveTrack(project, spec);
  if (!track) {
    throw new Error(`insert-silence: track not found (${spec.trackMediaRefId ?? spec.speaker ?? "?"})`);
  }
  const taus: Tau[] = track.scene.timeline.superTau.taus;
  const EPS = 1e-6;

  let pos = 0;
  for (const tau of taus) {
    const a = tau.audioSegment;
    const rendered = (a?.duration ?? 0) / (a?.speed || 1);
    if (spec.atSeq >= pos - EPS && spec.atSeq < pos + rendered - EPS) {
      const spacer: TauSpec = { mediaRefId: undefined, offset: 0, duration: spec.duration, gain: 0, suppressAutoMerge: true };
      if (!a?.mediaRefId) {
        // already silence here — stretch the existing spacer
        return { type: "replaceTau", tauId: tau.id, newTaus: [{ ...spacer, duration: (a?.duration ?? 0) + spec.duration }] };
      }
      const speed = a.speed || 1;
      // onGrid: a cut placed on the 0.1 s track grid stays exactly there through the clock
      // arithmetic, so the two clips' lengths truncate to nothing in the roll-up (TRACK_GRID).
      const src = onGrid(a.offset + (spec.atSeq - pos) * speed);
      const lo = a.offset;
      const hi = a.offset + a.duration;
      const audio = (off: number, dur: number): TauSpec => ({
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
      const newTaus: TauSpec[] = headShort
        ? [spacer, audio(lo, a.duration)] // the whole clip, with the duration it has: `hi - lo` is not always that, to the bit
        : tailShort
          ? [audio(lo, a.duration), spacer]
          : [audio(lo, onGrid(src - lo)), spacer, audio(src, onGrid(hi - src))];
      return { type: "replaceTau", tauId: tau.id, newTaus };
    }
    pos += rendered;
  }
  throw new Error(
    `insert-silence: sequence point ${spec.atSeq.toFixed(2)}s is past the end of track ${track.mediaRef.id.slice(0, 8)} (${pos.toFixed(2)}s)`,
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
  const track = resolveTrack(project, spec);
  if (!track) return { reason: `remove-silence: track not found (${spec.trackMediaRefId ?? spec.speaker ?? "?"})` };
  const taus: Tau[] = track.scene.timeline.superTau.taus;
  const EPS = 1e-6;

  let pos = 0;
  for (const tau of taus) {
    const a = tau.audioSegment;
    const rendered = (a?.duration ?? 0) / (a?.speed || 1);
    // The spacer starts AT atSeq — match the tau whose start coincides with it.
    if (Math.abs(spec.atSeq - pos) <= 1e-3) {
      if (a?.mediaRefId || (a?.gain ?? 1) !== 0) {
        return { reason: "the inserted silence is gone (audio here now — a later edit changed it) — use undo" };
      }
      const have = a?.duration ?? 0;
      if (have < spec.duration - 1e-3) {
        return { reason: "the inserted silence was shortened by a later edit — use undo" };
      }
      const left = have - spec.duration;
      const newTaus: TauSpec[] =
        left < MIN_TRIM_DUR
          ? [] // drop the spacer entirely; source-contiguous neighbours rejoin
          : [{ mediaRefId: undefined, offset: 0, duration: left, gain: 0, suppressAutoMerge: true }];
      return { edit: { type: "replaceTau", tauId: tau.id, newTaus } };
    }
    if (spec.atSeq < pos - EPS) break; // walked past it without landing on a tau start
    pos += rendered;
  }
  return { reason: `remove-silence: no spacer at sequence point ${spec.atSeq.toFixed(2)}s — use undo` };
}

/** Batched track-redact: silence MANY source spans in one Edit[] with a single
 *  `rebuildSequenceAlignment` per affected sequence. The sequential path
 *  (`buildTrackRedactEdit` per span) re-runs the full apply pipeline — including
 *  the ~10s alignment rebuild on a full-episode sequence — once PER SPAN; batching
 *  makes N redacts cost one rebuild. Spans are SOURCE-coordinate (the lint's
 *  payload), clamped per clip; overlapping/adjacent spans merge. Spans that don't
 *  land wholly inside one audio tau are returned in `skipped`, not thrown — the
 *  batch caller reports them. */
export function buildTrackRedactBatchEdits(
  project: ResolvedProject,
  specs: { trackMediaRefId?: TrackRefId; speaker?: string; s0: number; s1: number }[],
): { edits: Edit[]; applied: number; skipped: { spec: (typeof specs)[number]; reason: string }[] } {
  const skipped: { spec: (typeof specs)[number]; reason: string }[] = [];
  // spans grouped by track, then by the covering audio tau
  const byTau = new Map<string, { tau: Tau; trackId: string; words: AlignmentWord[]; spans: { s0: number; s1: number }[] }>();
  const touchedTracks = new Set<string>();
  for (const spec of specs) {
    const track = resolveTrack(project, spec);
    if (!track) {
      skipped.push({ spec, reason: `track not found (${spec.trackMediaRefId ?? spec.speaker ?? "?"})` });
      continue;
    }
    const taus = track.scene.timeline.superTau.taus;
    const tau = taus.find((t) => {
      const a = t.audioSegment;
      return (
        a?.mediaRefId && a.offset != null && a.duration != null && a.offset <= spec.s0 + 1e-6 && a.offset + a.duration >= spec.s1 - 1e-6
      );
    });
    if (!tau) {
      skipped.push({ spec, reason: `no audio tau covers [${spec.s0.toFixed(3)}, ${spec.s1.toFixed(3)}]` });
      continue;
    }
    if (spec.s1 - spec.s0 < MIN_TRIM_DUR) {
      skipped.push({ spec, reason: "span too small" });
      continue;
    }
    const entry = byTau.get(tau.id) ?? { tau, trackId: track.mediaRef.id, words: track.alignment, spans: [] };
    entry.spans.push({ s0: spec.s0, s1: spec.s1 });
    byTau.set(tau.id, entry);
    touchedTracks.add(track.mediaRef.id);
  }

  const edits: Edit[] = [];
  for (const { tau, spans, words } of byTau.values()) {
    const a = tau.audioSegment!;
    const lo = a.offset;
    const hi = a.offset + a.duration;
    // clamp + sort + merge (same policy as keptPiecesAfterCuts)
    const cuts = spans
      .map((s) => ({ s0: Math.max(lo, s.s0), s1: Math.min(hi, s.s1) }))
      .filter((s) => s.s1 - s.s0 >= MIN_TRIM_DUR)
      .sort((x, y) => x.s0 - y.s0);
    const merged: { s0: number; s1: number }[] = [];
    for (const c of cuts) {
      const last = merged[merged.length - 1];
      if (last && c.s0 <= last.s1 + MIN_TRIM_DUR) last.s1 = Math.max(last.s1, c.s1);
      else merged.push({ ...c });
    }
    snapCutsOutward(merged, lo, hi, words); // onto the track grid where silence allows (track-grid.ts)
    for (let i = merged.length - 1; i > 0; i--) if (merged[i].s0 <= merged[i - 1].s1 + MIN_TRIM_DUR) { merged[i - 1].s1 = Math.max(merged[i - 1].s1, merged[i].s1); merged.splice(i, 1); }
    const len = (x0: number, x1: number) => onGrid(x1 - x0); // a whole number of tenths stays one
    const gain = a.gain ?? 1;
    const speed = a.speed ?? 1;
    const audio = (off: number, dur: number): TauSpec => ({ mediaRefId: a.mediaRefId, offset: off, duration: dur, gain, speed, suppressAutoMerge: true });
    const spacer = (dur: number): TauSpec => ({ mediaRefId: undefined, offset: 0, duration: dur, gain: 0, suppressAutoMerge: true });
    const newTaus: TauSpec[] = [];
    let cursor: number = lo;
    for (const c of merged) {
      // a kept sliver under MIN_TRIM_DUR folds into the silenced span (its length is
      // preserved by the spacer, so the track stays aligned — same as the single builder)
      const spacerStart = c.s0 - cursor >= MIN_TRIM_DUR ? c.s0 : cursor;
      if (spacerStart > cursor) newTaus.push(audio(cursor, len(cursor, spacerStart)));
      newTaus.push(spacer(len(spacerStart, c.s1)));
      cursor = c.s1;
    }
    // one piece and nothing cut: the clip keeps its own duration, bit for bit
    if (newTaus.length === 0 && cursor === lo) continue;
    if (newTaus.length === 1 && !newTaus[0].mediaRefId && cursor >= hi - 1e-9) newTaus[0].duration = a.duration;
    else if (hi - cursor >= MIN_TRIM_DUR) newTaus.push(audio(cursor, len(cursor, hi)));
    else if (newTaus.length > 0 && hi > cursor) {
      // trailing sliver → extend the final spacer so the sequence length is unchanged
      const last = newTaus[newTaus.length - 1];
      if (!last.mediaRefId) last.duration = (last.duration ?? 0) + (hi - cursor);
      else newTaus.push(spacer(hi - cursor));
    }
    edits.push({ type: "replaceTau", tauId: tau.id, newTaus });
  }

  // ONE rebuild per sequence containing any touched track — the whole point of the batch.
  for (const seq of project.sequences) {
    if (seq.tracks.some((tr) => touchedTracks.has(tr.mediaRef.id))) {
      edits.push({ type: "rebuildSequenceAlignment", sequenceMediaRefId: seq.mediaRef.id });
    }
  }
  return { edits, applied: specs.length - skipped.length, skipped };
}

/** Build the `replaceTau`s that bring back part of a silenced span — the inverse of
 *  `buildTrackRedactEdit`. The dragged span [s0,s1] (SEQUENCE time) must abut one edge of
 *  a gain:0 spacer; the audio tau on that edge grows into the span (revealing the source it
 *  had dropped, which is contiguous with its own offset/duration) and the spacer shrinks by
 *  the same amount — so the group's output length is preserved, exactly mirroring redact. */
export function buildTrackRestoreEdit(project: ResolvedProject, spec: RestoreSpec): Edit[] {
  const track = resolveTrack(project, spec);
  if (!track) {
    throw new Error(`restore: track not found (${spec.trackMediaRefId ?? spec.speaker ?? "?"})`);
  }
  const taus = track.scene.timeline.superTau.taus;

  // Walk sequence positions and find the silenced band whose span contains [s0,s1].
  //
  // A band is a RUN of consecutive gain:0 spacers, not a single tau. Adjacent spacers are one
  // gap to the eye, and the client deliberately treats them as one — `classifyGaps` (client/
  // derive.ts) coalesces them because classifying them individually is unanswerable. So the UI
  // offers a drag across the whole run, and matching one tau at a time refused gestures the UI
  // had legitimately offered: one real sequence's 5624.555–5625.021 is a 0.156 + 0.030 + 0.280 run, and
  // no single member covered the span the user dragged.
  const starts = tauCompStarts(taus); // each clip's start on the sequence clock
  let hit: { from: number; to: number; seqStart: number; seqDur: number } | null = null;
  for (let i = 0; i < taus.length; i++) {
    const a = taus[i].audioSegment;
    const pos = starts[i];
    const seqDur = (a?.duration ?? 0) / (a?.speed || 1);
    if (a && !a.mediaRefId) {
      // extend across the whole run of spacers starting here
      let to = i, runDur = seqDur;
      while (to + 1 < taus.length) {
        const nx = taus[to + 1].audioSegment;
        if (!nx || nx.mediaRefId) break;
        runDur += (nx.duration ?? 0) / (nx.speed || 1);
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
    const speed = prev.speed ?? 1;
    edits.push({
      type: "replaceTau",
      tauId: taus[hit.from - 1].id,
      newTaus: [{ mediaRefId: prev.mediaRefId, offset: prev.offset, duration: onGrid(prev.duration + grow * speed), gain: prev.gain ?? 1, speed, suppressAutoMerge: true }],
    });
  } else if (nextOk && Math.abs(spec.s1 - spacerEnd) < 1e-3) {
    // grow the right neighbour leftward into the span: reveal the source just before its start
    const speed = next.speed ?? 1;
    edits.push({
      type: "replaceTau",
      tauId: taus[hit.to + 1].id,
      newTaus: [{ mediaRefId: next.mediaRefId, offset: next.offset - grow * speed, duration: onGrid(next.duration + grow * speed), gain: next.gain ?? 1, speed, suppressAutoMerge: true }],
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
    newTaus: dropSpacer ? [] : [{ mediaRefId: undefined, offset: 0, duration: remain, gain: 0, suppressAutoMerge: true }],
  });
  for (let k = hit.from + 1; k <= hit.to; k++) {
    edits.push({ type: "replaceTau", tauId: taus[k].id, newTaus: [] });
  }

  for (const seq of project.sequences) {
    if (seq.tracks.some((tr) => tr.mediaRef.id === track.mediaRef.id)) {
      edits.push({ type: "rebuildSequenceAlignment", sequenceMediaRefId: seq.mediaRef.id });
    }
  }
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
 * ORDER MATTERS. The trim is built FIRST, against the document that still contains the
 * sliver. `buildCompTrimEdit` bounds an outward edge by the nearest same-ref clip in comp
 * order, and if the sliver shares the neighbour's ref it IS that bound — so building the
 * trim after the delete would silently widen what the bound permits. Building it first
 * means the bound is evaluated against the geometry the offer was computed from.
 *
 * Whether the swap is inaudible is NOT decided here: `absorbOfferFor` (lib/fst/absorb.ts)
 * owns the two silence gates, and this builder executes an offer that already passed them.
 * It re-checks only what it can see — that both taus are still live audio clips — so a
 * stale offer fails loudly instead of trimming the wrong clip.
 */
export function buildAbsorbSliverEdits(project: ResolvedProject, spec: AbsorbSpec): Edit[] {
  const rc = findComposition(project, spec.comp);
  if (!rc) throw new Error(`absorb: composition "${spec.comp}" not found`);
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
  });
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
  const rc = findComposition(project, spec.comp);
  if (!rc) throw new Error(`remove-taus: composition "${spec.comp}" not found`);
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
  const rc = findComposition(project, spec.comp);
  if (!rc) throw new Error(`merge: composition "${spec.comp}" not found`);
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

function findComposition(project: ResolvedProject, name: string) {
  return (
    project.compositions.find((c) => c.composition.name === name) ??
    project.compositions.find((c) => (c.composition.name ?? "").toLowerCase() === name.toLowerCase()) ??
    null
  );
}

/** The speaker NAME for a track (lowercased), via its first speaker-bearing word. */
export function trackSpeakerName(project: ResolvedProject, track: ResolvedProject["tracks"][number]): TrackName | null {
  const speakerId = track.formattedWords.find((w) => w.speaker)?.speaker?.speakerId;
  if (!speakerId) return null;
  const name = (project.voiceMap.byId.get(speakerId) ?? "").toString().toLowerCase();
  return name ? asTrackName(name) : null;
}

function resolveTrack(project: ResolvedProject, spec: { trackMediaRefId?: TrackRefId; speaker?: string }): ResolvedProject["tracks"][number] | null {
  // Prefer the stable identity: lane gestures plumb the track's mediaRef id through the
  // whole path (laneInfo → laneSel/edge-drag → spec) so no name re-resolution happens.
  // A miss falls through to name matching (a stale ref after a doc reload beats a dead end).
  if (spec.trackMediaRefId) {
    const byRef = project.tracks.find((t) => t.mediaRef.id === spec.trackMediaRefId);
    if (byRef) return byRef;
  }
  if (spec.speaker) {
    const want = spec.speaker.toLowerCase();
    // Lint rows send the voice name ("host"); older callers / fallbacks may send the LANE
    // name (scene.name ?? mediaRef.name — e.g. "adam_cleaned"); accept either, so a project
    // whose track files aren't named after their voices still resolves.
    return (
      project.tracks.find((t) => trackSpeakerName(project, t) === want) ??
      project.tracks.find((t) => (t.scene.name ?? t.mediaRef.name ?? "").toLowerCase() === want) ??
      null
    );
  }
  return null;
}
