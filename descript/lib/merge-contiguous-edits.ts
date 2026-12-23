/**
 * merge-contiguous-edits.ts — which clips of a timeline are one clip stored as several, and the
 * edits that make them one again. The lint rule `tau-contiguous-split` reports what this finds.
 *
 * One clip stored as two: consecutive taus playing the same source forward with no gap,
 * produced by dragging clips together in the fold until the UI clamps them flush. Merging
 * them is LOSSLESS — the detector refuses any seam where a merge could change what plays
 * (mute, speed, gain, speaker) or move an anchor — so this is hygiene, not an edit.
 *
 * THREE CALLERS, ONE DETECTOR. The FST "Merge into 1" button (`/edit/merge`), `lint --fix`,
 * and this op all funnel into `contiguousRuns` + `buildMergeContiguousEdits`. The button
 * passes one run head; the other two pass none, meaning "every run in the timeline". The
 * builder re-derives each run's extent from the live document either way, so a run of six
 * collapses in ONE step rather than five pairwise passes.
 *
 * Composition taus only — track-scene tau ids are referenced by `alignmentSource`, so
 * merging one needs a `rebuildSequenceAlignment` this doesn't do. `computeContiguousSplits`
 * marks those findings `sequenceOnly`.
 */

import type { AudioTau, ResolvedProject, Tau, Timeline } from "./types.js";
import { audioTauAt, isAudioTau } from "./types.js";
import type { Edit } from "./store/types.js";
import { fadeAtSeam, joinChanges, joinedFades } from "./clip-piece.js";
import { seamBeside } from "./close-seam.js";
import { requireComposition } from "./pick-comp.js";
import { joinTexts } from "./text-of-clip.js";

/** Gap (s) at or under which two same-source taus are playing continuously.
 *  A lossless-merge threshold, NOT a bridging one, and it must stay there: a 20ms residual gap
 *  is real removed material, and "merging" it would RESTORE 20ms of audio — that is
 *  `mergeTaus`'s BRIDGE_SPEECH / BRIDGE_SILENCE territory, an editorial call. */
const EPS = 0.001;

/** ANCHOR_TRACK_NAMES in lib/component-order.ts minus `noAudioTrack`, the
 *  markers: a tau anchored from one of these is pinned and its seam is not merged. A
 *  marker is free to end up mid-clip — see tau-contiguous-split. */
const PINNING_TRACKS = ["cards", "pins", "cues", "LEGACY_voiceoverMetadataTrack"] as const;

/** Tau ids carrying a pinning anchor (card boundary, layer, cue) in this timeline. Markers
 *  don't pin. */
export function anchoredTauIds(timeline: Timeline | undefined, tracks: readonly string[] = PINNING_TRACKS): Set<string> {
  const ids = new Set<string>();
  if (!timeline) return ids;
  for (const name of tracks) {
    const track = (timeline as unknown as Record<string, { components?: unknown[] }>)[name];
    for (const c of track?.components ?? []) {
      const id = (c as { tauAnchor?: { tauId?: string } }).tauAnchor?.tauId;
      if (id) ids.add(id);
    }
  }
  return ids;
}

/**
 * Why this contiguous pair may NOT be collapsed to one tau, or null if it may.
 * Everything a tau carries besides its source geometry has to agree, else the
 * merge would silently change what plays (or what it is labelled as).
 */
function mergeBlocker(a: AudioTau, b: AudioTau, anchored: Set<string>): string | null {
  const sa = a.audioSegment, sb = b.audioSegment;
  // Anchors: only from position 2 onward. applyEdits gives the FIRST new tau the original
  // tau's id, so an anchor on a run's HEAD stays where it is. Only a non-head tau is
  // removed, which would move a card off its boundary. `b` is always the non-head side.
  if (anchored.has(b.id)) return "pinned by a card boundary / layer";
  // NOT a blocker: `suppressAutoMerge`. It reads like "leave this seam alone", but our
  // own builder stamps it on EVERY spec it emits (build/raw-clips.ts) and
  // `mergeTaus` merges straight through it. It means "don't let DESCRIPT recombine
  // these behind our back", not "this split is editorially meaningful" — treating it
  // as a blocker blanket-suppressed every finding on a real episode.
  // A muted tau merged into an unmuted one changes what you HEAR — the loudest
  // possible way to get this wrong.
  const changes = joinChanges(a, b);
  if (changes) return changes;
  if (fadeAtSeam(sa, sb)) return "a fade at the seam";
  if ((sa.effects?.length ?? 0) > 0 || (sb.effects?.length ?? 0) > 0) return "per-tau effects";
  return null;
}

/** A maximal stretch of taus that play one source straight through. `tauIds` is in
 *  timeline order and always has ≥2 entries; `blockedAfter` is why the run STOPS at
 *  its tail (undefined when it simply ran out of contiguous material). */
export interface ContiguousRun {
  tauIds: string[];
  /** index of the run's head in the timeline's tau array */
  headIndex: number;
  /** raw source offsets on `mediaRefId` covering the whole run */
  srcOffsetStart: number;
  srcOffsetEnd: number;
  mediaRefId: string;
  blockedAfter?: string;
}

/** A contiguous seam that cannot be crossed — reported, never merged. */
export interface BlockedSeam {
  /** index of the seam's second tau in the timeline */
  index: number;
  firstTauId: string;
  secondTauId: string;
  mediaRefId: string;
  seamOffset: number;
  reason: string;
}

export interface ContiguousScan {
  runs: ContiguousRun[];
  blocked: BlockedSeam[];
}

/**
 * Maximal contiguous runs in one timeline — THE definition of the defect, shared by
 * `check` (runs → findings) and `buildMergeContiguousEdits` (runs → edits). Previously
 * this concept lived one-and-a-half times: a pairwise scan in check, and a re-chaining
 * of those pairs in the builder. One function, one answer.
 *
 * A blocker CUTS a run rather than killing it: five contiguous taus with a mute boundary
 * between #3 and #4 are a mergeable run of three, a boundary, and a mergeable run of two
 * — not one unmergeable stretch of five. Walking and cutting gives that for free.
 */
export function contiguousRuns(taus: Tau[], anchored: Set<string>): ContiguousScan {
  const runs: ContiguousRun[] = [];
  const blocked: BlockedSeam[] = [];
  let cur: ContiguousRun | null = null;
  const close = (why?: string) => { if (cur) { cur.blockedAfter = why; runs.push(cur); cur = null; } };

  for (let i = 0; i + 1 < taus.length; i++) {
    const a = taus[i], b = taus[i + 1];
    const seam = seamBeside(taus, i, "end");
    if (!seam || !isAudioTau(a) || !isAudioTau(b)) { close(); continue; }
    const sa = a.audioSegment, sb = b.audioSegment;
    // forward only — a backward seam is a rearrangement
    if (Math.abs(seam.gap) > EPS || sb.offset <= sa.offset) { close(); continue; }

    const blocker = mergeBlocker(a, b, anchored);
    if (blocker) {
      // The seam is genuine contiguity worth reporting, but it can't be crossed — so it
      // CUTS the run here rather than voiding the mergeable material either side of it.
      close(blocker);
      blocked.push({ index: i + 1, firstTauId: a.id, secondTauId: b.id, mediaRefId: sa.mediaRefId, seamOffset: sb.offset, reason: blocker });
      continue;
    }
    if (!cur) cur = { tauIds: [a.id, b.id], headIndex: i, srcOffsetStart: sa.offset, srcOffsetEnd: sb.offset + (sb.duration ?? 0), mediaRefId: sa.mediaRefId };
    else { cur.tauIds.push(b.id); cur.srcOffsetEnd = sb.offset + (sb.duration ?? 0); }
  }
  close();
  return { runs, blocked };
}

/**
 * The combine. Collapses each RUN of mergeable taus into one, and is the single code
 * path behind both `lint --fix` and (next) the panel's resolve button.
 *
 * RE-DERIVES from the taus it is handed, and takes only the run HEADS it should act on.
 * A run is a property of the DOCUMENT, not of a finding: any run captured at detection
 * time is a snapshot that can go stale before the fix runs (an edit lands, a relint
 * hasn't finished, something was reverted). So the caller passes head tau ids as intent,
 * and the live scan decides the actual extent. A head whose run no longer exists is
 * dropped rather than approximated — the same refuse-don't-guess discipline as the
 * action log's revert guards.
 *
 * Each run becomes exactly one widened spec plus N-1 removals. Never per-pair edits:
 * a stretch of three shares its middle tau between two pairs, and two replaceTaus on
 * one tau cannot both land.
 *
 * TEXT MUST BE SUPPLIED. Omitting it does NOT re-derive from alignment — applyEdits
 * calls `carveText`, which distributes the ORIGINAL tau's text across the new specs.
 * Widening tau A to cover A+B therefore carved only A's words (sometimes none) into the
 * longer span, leaving 25 tau-text-drift findings on a clone that had zero. So the run's
 * tau texts are joined (`joinTexts`): they were adjacent in the transcript, and end to end they
 * are exactly the text of the clip they jointly describe. Supplying `text`
 * also engages applyEdits' `warnOfOtherWords` against the span's words — a real check that
 * the merged text and the merged geometry agree.
 *
 * Composition taus only. Track-scene ids are referenced by alignmentSource, so merging
 * one needs a rebuildSequenceAlignment — see the `sequenceOnly` note in tau-contiguous-split.
 */
export function buildMergeContiguousEdits(
  taus: Tau[],
  anchored: Set<string>,
  /** run HEAD tau ids to merge; omit to merge every run in the timeline (the --fix case) */
  headTauIds?: string[],
): Edit[] {
  const { runs: live } = contiguousRuns(taus, anchored);
  const want = headTauIds ? new Set(headTauIds) : null;
  // Match intent to live runs by HEAD id. A head that is no longer a run head — because
  // the seam was edited away, or the run was already merged — simply has no live run and
  // is skipped; we never merge "the nearest thing".
  const runs = live.filter((r) => !want || want.has(r.tauIds[0]));

  const edits: Edit[] = [];
  for (const run of runs) {
    const end = run.headIndex + run.tauIds.length;   // a run is neighbours in the list
    const first = audioTauAt(taus, run.headIndex), last = audioTauAt(taus, end - 1);
    const sa = first.audioSegment, sz = last.audioSegment;
    // Span the whole run from the FIRST offset to the LAST end, rather than summing
    // durations — that absorbs the sub-millisecond residue each seam may carry instead
    // of accumulating it across a long run.
    edits.push({
      type: "replaceTau",
      tauId: first.id,
      newTaus: [{
        mediaRefId: sa.mediaRefId,
        offset: sa.offset,
        duration: sz.offset + sz.duration - sa.offset,
        text: joinTexts(taus.slice(run.headIndex, end).map((t) => t.text.string)),
        gain: sa.gain,
        speed: sa.speed,
        isBlocked: first.isBlocked,
        suppressAutoMerge: true,
        audioFades: joinedFades(sa.audioFades, sz.audioFades),
        videoFades: joinedFades(sa.videoFades, sz.videoFades),
        ...(first.defaultSpeaker?.speakerId ? { defaultSpeakerId: first.defaultSpeaker.speakerId } : {}),
      }],
    });
    for (const id of run.tauIds.slice(1)) edits.push({ type: "replaceTau", tauId: id, newTaus: [] });
  }
  return edits;
}

export interface MergeContiguousStats {
  /** maximal runs collapsed */
  runs: number;
  /** taus that disappeared (sum of run lengths minus one per run) */
  tausRemoved: number;
  /** contiguous seams left alone, with why — mutes, speed changes, pinned taus */
  blocked: { comp: string; reason: string }[];
  /** per-composition breakdown, longest run first */
  perComp: { comp: string; runs: number; tausRemoved: number; longest: number }[];
}

/**
 * Collapse every mergeable contiguous run in the named composition — or in all of them
 * when `compositionName` is omitted.
 */
export function computeMergeContiguousEdits(
  project: ResolvedProject,
  options: { compositionName?: string } = {},
): { edits: Edit[]; stats: MergeContiguousStats } {
  const stats: MergeContiguousStats = { runs: 0, tausRemoved: 0, blocked: [], perComp: [] };
  const edits: Edit[] = [];

  const comps = options.compositionName
    ? [requireComposition(project.compositions, options.compositionName)]
    : project.compositions;

  for (const c of comps) {
    const name = c.composition.name ?? "?";
    const anchored = anchoredTauIds(c.composition.timeline);
    const { runs, blocked } = contiguousRuns(c.taus, anchored);
    for (const b of blocked) stats.blocked.push({ comp: name, reason: b.reason });
    if (runs.length === 0) continue;

    // No head filter: merge every run this timeline has. The builder re-scans and owns
    // the extents, so passing the heads back would be a no-op round trip.
    const compEdits = buildMergeContiguousEdits(c.taus, anchored);
    if (compEdits.length === 0) continue;
    edits.push(...compEdits);

    const removed = runs.reduce((n, r) => n + r.tauIds.length - 1, 0);
    stats.runs += runs.length;
    stats.tausRemoved += removed;
    stats.perComp.push({
      comp: name,
      runs: runs.length,
      tausRemoved: removed,
      longest: Math.max(...runs.map((r) => r.tauIds.length)),
    });
  }

  stats.perComp.sort((a, b) => b.longest - a.longest || b.runs - a.runs);
  return { edits, stats };
}
