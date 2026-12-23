/**
 * Rule: tau-tight-seam (suspicion; needs per-track audio)
 *
 * The GRAZE / no-clean-seam turn. Works at the PHRASE level: each speaker's loud words
 * are coalesced into phrases (contiguous runs bounded by >= PHRASE_GAP of silence — the
 * same minimum-silence boundary the spread itself moves), and at a speaker change the
 * SEQUENCE-clock gap is measured EDGE-TO-EDGE — outgoing phrase-END → incoming phrase-
 * START. When that seam is too tight to place a clean cut — the outgoing voice hasn't
 * cleared before the incoming one starts — keeping either phrase with its natural
 * trailing/leading room grabs the other speaker (the "take the host, you'll get the guest" case).
 *
 * Phrase-level matters: spacing is only ever ADDED at a phrase edge, so the detection
 * unit is the phrase too. A word poking into the other speaker's tail is one turn with
 * one edge, not several word-crossings; and a fully-interleaved stretch coalesces into
 * two deeply-overlapping phrases (seam <= SEAM_MIN) that fall through to crosstalk — the
 * "both talking at once" case separates itself from the graze by the band, no special-casing.
 *
 * NOT flagged wholesale. A census of one episode found ~half of all turns run tighter than a
 * 0.3s seam — tight turns are the texture of two people talking, not a defect. So this
 * fires ONLY in the near-zero band (SEAM_MIN, SEAM_MAX): the genuine collisions, ~a
 * couple hundred spots, not ~800. Disjoint from tau-crosstalk BY THE SEAM BAND — a
 * deeper overlap (seam <= SEAM_MIN) is a real talk-over, tau-crosstalk's job; a
 * comfortable turn (seam >= SEAM_MAX) is natural cadence, left alone. No cross-rule
 * dedup layer needed: the bands don't overlap.
 *
 * Fix: the same de-overlap spread, sized to open the seam to TARGET_SEAM — a MINOR
 * spread (d ≈ TARGET_SEAM − seam), reusing spreadOffers / computeSpreadEdits. The
 * paired inserts leave only a brief self-closing excursion in the tracks' relative
 * offset, which track-sync filters as a transient, so they don't read as desync.
 */

import { CONTINUER_MIN_REPORT } from "./tau-crosstalk.js";
import { seqSpan, type SeqSpan } from "../finding-span.js";
import { plus, asSeq, type SeqT } from "../../clock-types.js";
import { atSeq } from "../finding-time.js";
import { defineRule, type Issue } from "../types.js";
import type { LintInputs } from "../inputs.js";
import type { SpreadOffer } from "../../offer.js";
import type { TrackEnergy } from "../../audio/resolve-energy.js";
import { meanAmp } from "../../energy-db.js";
import { isHeard } from "../../heard.js";
import { sceneClocks, trackToSeq, seqToTrack, requireClock, trackNamesByRef } from "../../audio/track-clock.js";
import { spreadPlanner, SpreadRefusal, PHRASE_GAP } from "../../spread-edits.js";
import { asTrackName, type TrackName } from "../../id-types.js";

/** Below this seam (i.e. an overlap this deep) it's a real talk-over — tau-crosstalk's
 *  domain, from the shortest one it reports, so the two are disjoint. */
const SEAM_MIN = -CONTINUER_MIN_REPORT;
/** At or above this word-to-word seam a turn already has room for a clean one-sided cut,
 *  so it's left alone. Set to TARGET_SEAM: anything tighter than the tail we pad to can't
 *  be cut without catching the other speaker, so it's in-band; anything looser already can. */
const SEAM_MAX = 0.3;
/** Pad a flagged turn UP TO this word-to-word gap. Sized to the ~0.3s trailing TAIL we
 *  treat as part of a speaker's speech: to later cut one speaker's phrase WITH its tail
 *  and not catch the next speaker, the next onset must sit a tail-length past the word end.
 *  Below that the tail runs into the other voice ("take the host, you get the guest"). We top up TO
 *  this (see the per-row `gap = target − seam`), never add a flat target on top. */
const TARGET_SEAM = 0.3;
/** Skip a spread whose top-up is under this — the turn is already within a hair of target,
 *  not worth a (whole-tail-shifting) commit. */
const MIN_SPREAD = 0.04;
/** Half-window (s) probed around each cut point for real energy. The insert splits the
 *  track clip AT the cut, so if there's a sound in this window the splice is audible. */
const CUT_PROBE = 0.03;
/** The MINOR bound is TARGET + this slack. A clean single-overlap top-up costs at most
 *  ~target; beyond target+slack the seam sits inside DENSE alternation (the moved phrase
 *  collides with a whole run of the other speaker's words and the minimal shift balloons
 *  to 0.5–2s) — real crosstalk (tau-crosstalk's domain / a manual call), not a graze.
 *  Scaling with target keeps the gate correct as the pad target changes. */
const MINOR_SLACK = 0.2;

/** One PHRASE: a contiguous run of one speaker's loud words on the sequence clock,
 *  bounded by >= PHRASE_GAP of silence (the same minimum-silence boundary the spread's
 *  phraseEdgeAnchor walks to — so a phrase HERE is the phrase the spread will move). */
interface Phrase {
  s0: number; // phrase start = first word start
  s1: number; // phrase end = last word end
  firstW: string; // first word (the incoming utterance's opener, for display)
  lastW: string; // last word (the outgoing utterance's closer, for display)
  nWords: number;
  tr: TrackEnergy;
}

export type TauTightSeamPayload = {
  seqTime: SeqT;
  seam: number;
  overlap: number;
  gap: number;
  speaker: "both";
  interloper: string;
  text: string;
  runWords: number;
  spreads: SpreadOffer[];
  /** Why no direction is offered, when none is. */
  blocked?: string;
} & SeqSpan;

export function computeTightSeams({ tracks, project, clocks }: LintInputs<"tracks" | "project" | "clocks">, opts: { seamMax?: number; target?: number } = {}): Issue<"tau-tight-seam">[] {
  const seamMax = opts.seamMax ?? SEAM_MAX; // overridable for the budget sweep; production uses SEAM_MAX
  const target = opts.target ?? TARGET_SEAM;
  const maxMinorD = target + MINOR_SLACK;
  const planner = spreadPlanner(project);
  // A turn is between two speakers of ONE sequence — on its clock. Two tracks: the old
  // single pass. More (e.g. interview host+guest, plus a solo narration sequence on its
  // own clock): one pass per sequence that has exactly two tracks; a solo sequence has no
  // turns, and comparing its phrases with the interview's at the same seconds is noise.
  if (tracks.length === 2) return seamsAmong(tracks, clocks, planner, seamMax, target, maxMinorD);
  const namesByRef = trackNamesByRef(project);
  const issues: Issue<"tau-tight-seam">[] = [];
  const seen = new Set<string>();
  for (const sq of project.sequences) {
    const names = namesByRef.get(sq.mediaRef.id);
    if (!names) continue;
    const group = tracks.filter((tr) => names.has(tr.name));
    const key = group.map((tr) => tr.name).join("\0");
    if (group.length !== 2 || seen.has(key)) continue;
    seen.add(key);
    issues.push(...seamsAmong(group, clocks, planner, seamMax, target, maxMinorD));
  }
  return issues;
}

function seamsAmong(
  tracks: TrackEnergy[],
  clocks: ReturnType<typeof sceneClocks>,
  planner: ReturnType<typeof spreadPlanner>,
  seamMax: number,
  target: number,
  maxMinorD: number,
): Issue<"tau-tight-seam">[] {
  const byName = new Map(tracks.map((t) => [t.name, t]));

  // A spread cut lands in real silence iff the track's ACTUAL energy is below its
  // snap threshold there — NOT iff the labels say silence. Labels routinely mislabel
  // the other speaker's bleed as silence (a 50 dB "Yeah" bleeding into the guest's mic reads
  // as a silence tile), and the label-based phraseEdgeAnchor then snaps a cut straight
  // into that bleed and splits it. The energy doesn't lie, so gate on it: a cut at
  // sequence point `seqPos` on `name`'s track is UNSAFE if there's a sound within
  // ±CUT_PROBE of it. (Passthrough/cut clocks handled via seqToTrack onto the track's
  // own source clock, where the RMS lives.)
  const cutSplitsAudio = (name: TrackName, seqPos: number): boolean => {
    const key = asTrackName(name.toLowerCase()); // already lowercase at its origin (trackMeta)
    const tr = byName.get(key);
    const clock = clocks.get(key);
    if (!tr || !clock) return false; // no energy for this track — can't judge, don't block
    const src = seqToTrack(clock, asSeq(seqPos));
    if (src == null) return false;
    return meanAmp(tr, plus(src, -CUT_PROBE), plus(src, CUT_PROBE)) > tr.threshold;
  };

  // PHRASE-LEVEL, not word-level. Spacing is only ever added at a phrase edge (when two
  // speakers trade off with a graze at the boundary), so the DETECTION unit must be the
  // phrase too — else one word poking into the other's tail fragments a single turn into
  // several word-crossings, each mis-measured and each separately spread. So: each track's
  // loud (bleed-guarded) words → sequence clock → coalesce contiguous runs (gap < PHRASE_GAP)
  // into phrases. A word the scene cuts (trackToSeq null) doesn't play, so it can't bridge a
  // phrase and can't collide — dropped.
  const phrases: Phrase[] = [];
  for (const tr of tracks) {
    const clock = requireClock(clocks, tr.name, "tau-tight-seam");
    const ws: { s0: number; s1: number; w: string }[] = [];
    for (const w of tr.words) {
      if (meanAmp(tr, w.t, w.e) <= tr.threshold) continue; // bleed / silence — not this speaker's voice
      const s0 = trackToSeq(clock, w.t);
      const s1 = trackToSeq(clock, w.e);
      if (s0 == null || s1 == null) continue;
      ws.push({ s0, s1, w: w.w });
    }
    ws.sort((a, b) => a.s0 - b.s0);
    let cur: Phrase | null = null;
    for (const w of ws) {
      if (cur && w.s0 - cur.s1 < PHRASE_GAP) {
        cur.s1 = Math.max(cur.s1, w.s1); // extend the run — same phrase
        cur.lastW = w.w;
        cur.nWords++;
      } else {
        if (cur) phrases.push(cur);
        cur = { s0: w.s0, s1: w.s1, firstW: w.w, lastW: w.w, nWords: 1, tr };
      }
    }
    if (cur) phrases.push(cur);
  }
  phrases.sort((a, b) => a.s0 - b.s0);

  const issues: Issue<"tau-tight-seam">[] = [];
  for (let i = 0; i + 1 < phrases.length; i++) {
    const A = phrases[i];
    const B = phrases[i + 1];
    if (A.tr === B.tr) continue; // same speaker's consecutive phrases (a pause), not a turn
    // seam measured EDGE-TO-EDGE: outgoing phrase-end → incoming phrase-start.
    const seam = B.s0 - A.s1;
    if (seam <= SEAM_MIN || seam >= seamMax) continue; // crosstalk's (deep overlap), or a comfortable turn

    // Span covering both phrases, so the spread's phrase-edge anchors land on A's last
    // word (cut after) and B's first word (cut before). first = A (stays), second = B
    // (moves later); the reversed direction reorders speech and throws — skipped.
    const s0 = asSeq(A.s0); // phrase edges on the sequence clock
    const s1 = asSeq(B.s1);
    // the genuine collision — a negative seam IS the phrase-edge overlap magnitude; a
    // positive seam has none. Seeds minimalShift so the fix is a minor de-overlap
    // (d ≈ overlap + TARGET_SEAM), not a full-phrase shift.
    const overlap = Math.max(0, -seam);
    // Pad UP TO target: top up only the shortfall (a 0.2s gap needs +0.1 to reach 0.3),
    // never a flat target on top. gap_after = seam + d and minimalShift floors d at
    // overlap + gap, so gap = target − max(0,seam) lands every turn at exactly `target`.
    const gap = target - Math.max(0, seam);
    const spreads: SpreadOffer[] = [];
    let splitBlocked = false; // a viable direction whose cut would split real audio (bleed)
    let plannerError: string | undefined; // the planner FAILED (not declined) — never silently drop the seam
    for (const [first, second] of [[A.tr.name, B.tr.name], [B.tr.name, A.tr.name]]) {
      try {
        const plan = planner.plan({ first, second, s0, s1, overlap, gap });
        if (plan.d < MIN_SPREAD) continue; // already within a hair of target — not worth a commit
        // energy guard: the label-based anchor can snap a cut into bleed the labels
        // mislabelled as silence. Verify against real energy; drop a direction that
        // would split a sound.
        if (cutSplitsAudio(first, plan.pFirst) || cutSplitsAudio(second, plan.pSecond)) {
          splitBlocked = true;
          continue;
        }
        spreads.push({ first, second, d: plan.d });
      } catch (e) {
        // A refusal (wrong direction, label hole, anchor cut out) means "not this way" —
        // offer only the other. Anything else is a failure: keep the row for a manual call.
        if (!(e instanceof SpreadRefusal)) plannerError = (e as Error).message;
      }
    }
    // MINOR only: the cheapest safe direction must stay under the bound, else this seam
    // sits inside dense crosstalk — not a graze this rule owns (drop it entirely,
    // crosstalk handles it). Grazes with no SAFE spread stay: they're emitted with no
    // offer so the batch skips them and the UI surfaces them for a manual call.
    const minD = spreads.length ? Math.min(...spreads.map((s) => s.d)) : Infinity;
    if (spreads.length && minD > maxMinorD) continue;
    if (spreads.length === 0 && !splitBlocked && !plannerError) continue; // phrase edge unresolvable / already at target — nothing to say

    const kind = seam < 0 ? `${(-seam).toFixed(2)}s phrase-overlap` : `${seam.toFixed(2)}s seam`;
    const blocked =
      spreads.length > 0
        ? undefined
        : splitBlocked
          ? "a spread here would split audio (bleed in the gap) — manual"
          : `the spread planner failed (${plannerError}) — manual`;
    const note = blocked ? ` — ${blocked.replace(/ — manual$/, "")}; resolve manually` : `; pad to ${target}s`;
    issues.push({
      rule: "tau-tight-seam",
      severity: "warn",
      at: atSeq(asSeq(A.s1)),
      message: `tight seam — ${A.tr.name} …"${A.lastW}" → ${B.tr.name} "${B.firstW}"… (${kind})${note}`,
      location: `sequence tracks ${A.tr.name}+${B.tr.name}`,
      fixable: false,
      data: {
        ...seqSpan(s0, s1), // what SpreadSpec.s0/s1 expect
        // SEQUENCE time of the outgoing phrase end. (Was filed as `compTime` — this rule
        // never sees a composition; the FST server maps it into the comp being viewed.)
        seqTime: asSeq(A.s1),
        seam,
        // the true collision magnitude — the resolve button forwards it to /edit/spread so
        // the applied d matches the priced one (a wide span would otherwise inflate it).
        overlap,
        // the pad-to-target clearance this was priced with — apply MUST reuse it (the
        // spread's own default is TURN_GAP, which would open a different, smaller gap).
        gap,
        speaker: "both",
        interloper: B.tr.name,
        text: B.firstW,
        runWords: B.nWords,
        spreads, // empty when no direction has a clean cut — surfaced for manual, not auto-applied
        ...(blocked ? { blocked } : {}),
      },
    });
  }
  return issues;
}

/** Where a tight seam sits in one COMPOSITION — which decides whether an editor working in
 *  that comp can hear it (2026-10-30 census of one draft: of 220 seams, 100 absent, 61
 *  through, 50 clean-cut, 9 near-cut, 0 grabs):
 *   absent    — the seam is in material the comp doesn't play
 *   through   — one kept clip spans it with room each side: it plays exactly as recorded,
 *               which is just how the two people talk
 *   clean-cut — only one side plays, and the comp's cut lands in the gap between them
 *   grabs     — only one side plays, and its kept clip runs into the OTHER speaker: the
 *               "take the host, you'll get the guest" hazard this rule exists for, now real
 *   near-cut  — both sides play but an edit sits within PAD of the seam
 *  The rule itself predicts trouble for cuts not yet made (sequence prep: spread-tight-seam);
 *  this is the comp-time question of whether any cut actually made it real.
 *  Comp taus cite the combined sequence ref, so their offsets are on the seam's clock. */
export type SeamInComp = "absent" | "through" | "clean-cut" | "grabs" | "near-cut";
export function tightSeamInComp(
  taus: readonly { audioSegment?: { mediaRefId?: string; offset: number; duration?: number; gain?: number }; isBlocked?: boolean }[],
  aEnd: number,
  seam: number,
): SeamInComp {
  const PAD = 0.3;
  const bStart = aEnd + seam;
  const lo = Math.min(aEnd, bStart), hi = Math.max(aEnd, bStart);
  const kept: [number, number][] = [];
  for (const t of taus) {
    if (isHeard(t) && t.audioSegment.duration != null) kept.push([t.audioSegment.offset, t.audioSegment.offset + t.audioSegment.duration]);
  }
  if (kept.some(([a, b]) => a <= lo - PAD && b >= hi + PAD)) return "through";
  if (!kept.some(([a, b]) => b > lo - PAD && a < hi + PAD)) return "absent";
  // A side PLAYS when a kept clip carries its edge phrase (the last/first PAD of it) — a clip
  // that only pokes a few ms past the seam is the other side's grab, not this side playing.
  const aClip = kept.find(([a, b]) => a <= aEnd - PAD && b >= aEnd);
  const bClip = kept.find(([a, b]) => a <= bStart && b >= bStart + PAD);
  if (aClip && bClip) return "near-cut";
  if (aClip) return aClip[1] > bStart + 0.02 ? "grabs" : "clean-cut";
  if (bClip) return bClip[0] < aEnd - 0.02 ? "grabs" : "clean-cut";
  return "near-cut"; // only fragments near the seam — worth a look
}

export const tauTightSeamRule = defineRule({
  name: "tau-tight-seam",
  description:
    "Flags speaker turns whose sequence-clock seam is too tight for a clean cut (the -0.1 to 0.05s collision band) — the outgoing voice hasn't cleared before the incoming one starts. Resolved by a minor de-overlap spread that opens the seam to 0.15s. Suspicion; per-track audio; never auto-fixed by lint --fix (editorial).",
  class: "suspicion",
  docReads: "sequences", // reads no composition (lint/reuse.ts)
  needs: ["tracks", "project", "clocks"],
  check: (inp) => computeTightSeams(inp),
});
