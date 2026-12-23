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
 * PURE GEOMETRY, hence assertion class: same ref, forward, no gap. No
 * audio, no labels, no per-track energy — unlike the audible-cut rules
 * (tau-suspect-seam, tau-cut-sound), which judge whether a REAL cut sounds bad.
 * This one judges whether a cut exists at all. Complementary, never overlapping:
 * tau-suspect-seam explicitly skips `gap <= SAME_EDGE_S`, which contains this set.
 *
 * WARN, not error — merging changes no playback whatsoever. The payoff is
 * hygiene: fewer taus in dumps, no phantom trim-handle pair at a seam that
 * separates nothing, less geometry for the revert/undo machinery to carry.
 *
 * THE FIX (`buildMergeContiguousEdits`, lib/merge-contiguous-edits.ts, where the
 * runs are found too) collapses each run to one tau, and is the one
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
import type { DescriptDocument, Tau, Timeline } from "../../types.js";
import { audioTauAt } from "../../types.js";
import type { Edit } from "../../store/types.js";
import { anchoredTauIds, buildMergeContiguousEdits, contiguousRuns } from "../../merge-contiguous-edits.js";
import { trackTauStarts } from "../../coordinate-clock.js";
import { compViews, type CompView } from "../comp-view.js";
import { asComp, asSeq, type CompT, type SeqT } from "../../clock-types.js";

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
