/**
 * Rule: tau-contiguous-split (assertion; pure geometry, no audio)
 *
 * INVARIANT (established at build, then quietly violated by editing): two
 * consecutive taus that play the SAME source FORWARD with no gap are one clip,
 * and should be one tau. `mergeTaus` (lib/build/merge-clips.ts)
 * enforces this when a composition is built — its `gap <= 0.001` branch joins
 * such a pair unconditionally. Nothing re-enforces it afterwards.
 *
 * The editing path that re-creates the split is the FST fold's edge drag. A trim
 * only rewrites one tau's offset/duration (cli/fst-serve.ts `/edit/trim`), and
 * `outwardRoom` (client/widgets/fold.ts) clamps an outward drag to EXACTLY the
 * neighbouring clip's source edge — so dragging two clips together until the UI
 * stops you lands on exact equality and leaves the removed band between them at
 * zero width. The audio is already continuous; the seam is a leftover of how you
 * got there, not a cut.
 *
 * PURE GEOMETRY, hence assertion class: same ref, forward, gap within EPS. No
 * audio, no labels, no per-track energy — unlike the audible-cut rules
 * (tau-suspect-seam, tau-cut-sound), which judge whether a REAL cut sounds bad.
 * This one judges whether a cut exists at all. Complementary, never overlapping:
 * tau-suspect-seam explicitly skips `gap <= SAME_EDGE_S`, which contains this set.
 *
 * WARN, not error — merging changes no playback whatsoever. The payoff is
 * hygiene: fewer taus in dumps, no phantom trim-handle pair at a seam that
 * separates nothing, less geometry for the revert/undo machinery to carry.
 *
 * EPS is deliberately ~1 sample-ish (1ms) and must stay there. A 20ms residual
 * gap is real removed material, and "merging" it would RESTORE 20ms of audio —
 * that is `mergeTaus`'s BRIDGE_SPEECH / BRIDGE_SILENCE territory, an editorial
 * call, and it does not belong in an auto-fixable assertion.
 *
 * THE FIX (buildMergeContiguousEdits) collapses each run to one tau, and is the one
 * code path behind `lint --fix` and the panel's resolve button. It is scoped to
 * COMPOSITION taus on purpose: merging renames tau ids, and track-scene tau ids are
 * referenced by `combinedRef…alignmentSource` (store/alignment-source.ts), whose
 * schema crashes the Descript editor when wrong. Composition ids are referenced only
 * by anchors (markers, cards, layers), and applyEdits re-places every anchor by the
 * source time of its word after the batch (saveSourceAnchors/reanchorSourceAnchors) —
 * so a composition merge is self-contained. Track-scene seams report and stop.
 *
 * ANCHORS. A marker does not pin a seam: the app puts markers mid-clip all the time
 * (113, 116, 118: 47 of 58 sit partway into a tau's text), and the batch reanchor lands
 * one from an absorbed tau on the same word inside the merged one. A CARD boundary does:
 * the builder starts each section's card on a tau boundary, keeps that tau split on
 * purpose (mergeTaus), and no app-made project shows a card inside a clip. A seam at a
 * card is that boundary, not a leftover drag — so it is not reported at all (on one
 * draft: all 7 flagged seams were section starts). Layers (pins) and cues still block.
 */

import { atComp, atSeq } from "../finding-time.js";
import { defineRule, type Issue } from "../types.js";
import type { DescriptDocument, Tau, Timeline, AudioTau } from "../../types.js";
import { audioTauAt, isAudioTau } from "../../types.js";
import type { Edit } from "../../store/types.js";
import { fadeAtSeam, joinedFades } from "../../clip-piece.js";
import { trackTauStarts } from "../../coordinate-clock.js";
import { seamBeside } from "../../close-seam.js";
import { compViews, type CompView } from "../comp-view.js";
import { asComp, asSeq, type CompT, type SeqT } from "../../clock-types.js";

/** Gap (s) at or under which two same-source taus are playing continuously.
 *  See the header: this is a lossless-merge threshold, NOT a bridging one. */
const EPS = 0.001;

/** ANCHOR_TRACK_NAMES in lib/component-order.ts minus `noAudioTrack`, the
 *  markers: a tau anchored from one of these is pinned and its seam is not merged. A
 *  marker is free to end up mid-clip — see the header. */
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
  if (Boolean(a.isBlocked) !== Boolean(b.isBlocked)) return "differing isBlocked (one side muted)";
  if ((sa.speed ?? 1) !== (sb.speed ?? 1)) return "differing speed";
  if ((sa.gain ?? 0) !== (sb.gain ?? 0)) return "differing gain";
  if (a.defaultSpeaker?.speakerId !== b.defaultSpeaker?.speakerId) return "differing speaker";
  if (Boolean(a.ignoreAlignment) !== Boolean(b.ignoreAlignment)) return "differing ignoreAlignment";
  if (sa.channels !== sb.channels) return "differing channels";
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

interface Container {
  label: string;
  /** Composition NAME, or undefined for a track scene. Load-bearing for the FST
   *  problems panel: it scopes a row to the comp being viewed (`comp` vs `other`,
   *  and `other` is hidden). Without it every composition's findings — including
   *  a stale `pre-edit-…` comp's — render as doc-global and show on every view. */
  compName?: string;
  timeline: Timeline | undefined;
  taus: Tau[];
  /** Where each clip starts. In a composition that IS comp time. In a track scene it's the
   *  SEQUENCE clock — a scene's concatenated taus are the track's timeline, which is what
   *  sceneClocks/resolveAll build their segs from. The two are different clocks and must be
   *  reported under different keys (see below). */
  starts: number[];
}

/** Every timeline that owns taus. Compositions AND track scenes: the fold's trim
 *  edits comps, but redact/restore split track scenes the same way, and the
 *  invariant is identical on both. They differ in CLOCK, though — see check(). */
function containers(doc: DescriptDocument, comps: readonly CompView[]): Container[] {
  const out: Container[] = [];
  for (const { comp, name, taus, starts } of comps) {
    out.push({ label: `composition "${name}"`, compName: name, timeline: comp.timeline, taus, starts });
  }
  for (const scene of doc.sequenceScenes ?? []) {
    const taus = scene.timeline?.superTau?.taus ?? [];
    const ref = taus.find((t) => t.audioSegment?.mediaRefId)?.audioSegment?.mediaRefId;
    out.push({ label: `track scene ${(scene.id ?? ref ?? "?").slice(0, 8)}`, timeline: scene.timeline, taus, starts: trackTauStarts(taus) });
  }
  return out;
}

/** Where a contiguous-split finding is: comp time in a composition, sequence time in a
 *  track scene (sequence-only, kept out of the FST panel). */
type ContiguousWhere =
  | { compName: string; compTime: CompT; seqStart?: never; sequenceOnly?: never }
  | { seqStart: SeqT; sequenceOnly: true; compName?: never; compTime?: never };

/** A mergeable run, or a blocked seam (reported, never merged). */
export type TauContiguousSplitPayload = ContiguousWhere &
  (
    | {
        mergeable: true;
        headTauId: string;
        tauIds: string[];
        tauCount: number;
        mediaRefId: string;
        srcOffsetStart: number;
        srcOffsetEnd: number;
      }
    | {
        mergeable: false;
        firstTauId: string;
        secondTauId: string;
        mediaRefId: string | undefined;
        srcOffsetStart: number;
        srcOffsetEnd: number;
        seamOffset: number;
        gap: number;
        blocked: string;
      }
  );

export function computeContiguousSplits(doc: DescriptDocument, comps: readonly CompView[] = compViews(doc)): Issue<"tau-contiguous-split">[] {
  const issues: Issue<"tau-contiguous-split">[] = [];
  for (const { label, compName, timeline, taus, starts } of containers(doc, comps)) {
    if (taus.length < 2) continue;
    const anchored = anchoredTauIds(timeline);
    const cards = anchoredTauIds(timeline, ["cards"]);
    const { runs, blocked } = contiguousRuns(taus, anchored);

    // ONE finding per maximal run — the unit a user would actually fix. Reporting pairs
    // meant a stretch of three clips showed as two rows you'd resolve twice, and the count
    // overstated the work. The run's HEAD tau id is its identity: a run that later grows by
    // one tau is still the same finding, not a new one.
    for (const run of runs) {
      const n = run.tauIds.length;
      const at = starts[run.headIndex + 1];   // the first seam inside the run
      issues.push({
        rule: "tau-contiguous-split",
        severity: "warn",
        at: compName ? atComp(asComp(at)) : atSeq(asSeq(at)),
        message: `${n} clips play as one in ${label} — ${n - 1} redundant split${n > 2 ? "s" : ""}; merge into 1${run.blockedAfter ? ` (run ends: ${run.blockedAfter})` : ""}`,
        location: `${label}[${run.headIndex}…${run.headIndex + n - 1}]`,
        fixable: compName !== undefined,
        data: {
          ...(compName ? { compName, compTime: asComp(at) } : { seqStart: asSeq(at), sequenceOnly: true }),
          headTauId: run.tauIds[0],
          tauIds: run.tauIds,
          tauCount: n,
          mediaRefId: run.mediaRefId,
          srcOffsetStart: run.srcOffsetStart,
          srcOffsetEnd: run.srcOffsetEnd,
          mergeable: true,
        },
      });
    }

    for (const seam of blocked) {
      // a section's start, which the builder keeps split on purpose — nothing to report
      if (cards.has(seam.secondTauId)) continue;
      const a = audioTauAt(taus, seam.index - 1), b = audioTauAt(taus, seam.index);
      const sa = a.audioSegment, sb = b.audioSegment;
      const blocker = seam.reason;
      const gap = sb.offset - (sa.offset + sa.duration);
      // A POINT finding, deliberately: the second tau's rendered start IS the seam, and
      // the seam is the whole defect. Reporting a RANGE (seam → end of the second tau)
      // made the FST panel arm the audition band over that entire clip and set zoom to
      // fit it — leaving the seam at the band's left edge, too shallow to see whether
      // the handles are flush. As a point, jumpToProblem zooms deep and centres ON the
      // seam, and aud.arm widens the listen band to ±AUD_ROLL so Space plays ACROSS the
      // join. Unlike a filler or a crosstalk span, this rule's defect has no duration.
      const at = starts[seam.index];
      issues.push({
        rule: "tau-contiguous-split",
        severity: "warn",
        at: compName ? atComp(asComp(at)) : atSeq(asSeq(at)),
        message: `contiguous seam in ${label} — taus ${a.id.slice(0, 8)}/${b.id.slice(0, 8)} play through, but can't merge (${blocker})`,
        location: `${label}[${seam.index}]`,
        fixable: false,   // a blocked seam is reported, never merged
        data: {
          // Report under the key that matches the CLOCK this container measures in.
          // A composition's cumulative start is comp time; a track scene's is sequence
          // time, which the panel maps through seqToCompClamped to get a jump target.
          // Filing a sequence time as `compTime` would jump to the wrong place.
          // Track-scene findings are SEQUENCE-level: `sequenceOnly` keeps them out of the
          // FST problems panel (fst-serve drops them) while the CLI census still reports
          // them. Two independent reasons, and they agree:
          //   1. Unviewable. The fold renders the COMPOSITION, so a track-scene tau
          //      boundary isn't drawn anywhere — and 5 of one episode's 12 map outside the comp
          //      entirely, where the jump target is a clamped "nearest point", not the seam.
          //   2. Unfixable, for now. alignmentSource's intervals key on track-scene tau ids
          //      (store/alignment-source.ts), so merging one invalidates them — that
          //      wants a rebuildSequenceAlignment, and a wrong alignmentSource crashes the
          //      Descript editor. Composition merges touch none of it.
          // Revisit when a sequence view exists; then this flag is the only thing to delete.
          ...(compName ? { compName, compTime: asComp(at) } : { seqStart: asSeq(at), sequenceOnly: true }),
          firstTauId: a.id,
          secondTauId: b.id,
          mediaRefId: sa.mediaRefId,
          // NOT `srcStart`/`srcEnd`: by convention across the rules those hold a
          // SEQUENCE-clock span (ensureLint stamps them through rawSpansOf to build a
          // finding's raw-clock identity). These are raw source offsets on mediaRefId,
          // so they get their own names rather than a plausible-looking wrong answer.
          srcOffsetStart: sa.offset,
          srcOffsetEnd: sb.offset + (sb.duration ?? 0),
          seamOffset: sb.offset,
          gap,
          mergeable: false,
          blocked: blocker,
        },
      });
    }
  }
  return issues;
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
 * tau texts are concatenated verbatim: they were adjacent in the transcript, and their
 * concatenation is exactly the text of the clip they jointly describe. Supplying `text`
 * also engages applyEdits' `warnOfOtherWords` against the span's words — a real check that
 * the merged text and the merged geometry agree.
 *
 * Composition taus only. Track-scene ids are referenced by alignmentSource, so merging
 * one needs a rebuildSequenceAlignment — see the `sequenceOnly` note above.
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
        text: taus.slice(run.headIndex, end).map((t) => t.text?.string ?? "").join(""),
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

export const tauContiguousSplitRule = defineRule({
  name: "tau-contiguous-split",
  description:
    "Two consecutive taus playing the same source forward with no gap — one clip stored as two. Created by dragging clips together in the fold until the UI clamps them flush; mergeTaus already collapses these at build time. Lossless to merge (no playback change; markers re-anchor onto the merged clip); WARN, hygiene not correctness. A seam at a card boundary is a section start and not reported.",
  class: "assertion",
  // Lossless: the merged tau plays exactly the same audio, and `check` already refuses
  // every pair where a merge could change what's heard (mute/speed/gain/speaker) or move
  // an anchor (pinned taus). Safe under --fix.
  autoFix: true,

  check({ doc, comps }) {
    return computeContiguousSplits(doc, comps);
  },

  fix(project, issues): Edit[] {
    const edits: Edit[] = [];
    // Group run heads by composition — a run only means anything within one timeline's
    // tau order. The builder re-scans that timeline and decides each run's real extent,
    // so these ids are intent, not geometry.
    const byComp = new Map<string, string[]>();
    for (const i of issues) {
      const d = i.data;
      if (!i.fixable || !d.mergeable || !d.compName || !d.headTauId) continue;
      byComp.set(d.compName, [...(byComp.get(d.compName) ?? []), d.headTauId]);
    }
    for (const [compName, heads] of byComp) {
      const comp = project.compositions.find((c) => c.composition.name === compName);
      if (!comp) continue; // comp renamed/removed since check — drop rather than guess
      edits.push(...buildMergeContiguousEdits(comp.taus, anchoredTauIds(comp.composition.timeline), heads));
    }
    return edits;
  },
});
