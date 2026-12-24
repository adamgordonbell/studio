/**
 * remove-fillers-edits.ts — batch auto-apply for FREE-tier filler findings.
 *
 * The apply half of the tau-filler lint (lib/lint/rules/tau-filler.ts): the same
 * detector (`detectFillers` over the per-track labeling files),
 * narrowed to the hits that are safe to remove WITHOUT an editorial audit:
 *
 *   - category === "free" only — both edges dip to the noise floor and the other
 *     speaker is silent across them, so the excision seam is clean by construction.
 *     `near` is never auto-applied (listen first); `embedded` clicks.
 *   - HESITATIONS only (um, uh, hmm, …) — never "like"/"right". Those are in the
 *     lint's lexicon because they're worth *reviewing*, but whether a free-standing
 *     "like" carries meaning is editorial; the FST Remove button is their path.
 *   - not ignored — a finding dismissed in the FST problems panel (`.fst-ignores/`)
 *     is the editor saying "keep this one"; the batch op honours it.
 *
 * Each kept hit becomes the same edit the FST Remove button makes: an interior cut
 * on the composition clip that contains it (`keptPiecesAfterCuts` → `replaceTau`),
 * shortening the composition by the filler plus its TAIL (labels.ts word-tail
 * concept — the trailing silence to the next onset, minus a lead-in), so cadence
 * holds without a silence re-pass. Hits landing in the same clip are merged into
 * one replaceTau. Hits whose span is no longer inside any clip that is heard (trimmed
 * away, struck or muted) are skipped and counted.
 */

import { advice, PROJECT } from "./command-line.js";
import { findComposition } from "./audio/audio-energy.js";
import { isHeard, type HeardTau } from "./heard.js";
import { trackMeta } from "./audio/resolve-energy.js";
import { sceneClocks, trackToSeq, srcSpanToSeq, requireClock } from "./audio/track-clock.js";
import { currentLabels, labelsDirFor } from "./labels.js";
import { RELABEL_HINT } from "./relabel-hint.js";
import { localProjectId } from "./project-local-id.js";
import { detectFillers, othersAsPlayed, type FillerHit, type SttWord, type TrackLabeling } from "./filler-detect.js";
import { holdsSpan } from "./coordinate-clock.js";
import { earlier, plus, type RefT, type TrackT, playedLen } from "./clock-types.js";
import { keptPiecesAfterCuts, buildTrackRedactBatchEdits, MIN_TRIM_DUR } from "./fst/edits.js";
import { readIgnores, isIgnored } from "./fst/ignores.js";
import { formatTime } from "./utils.js";
import type { ResolvedProject, Tau, AudioTau } from "./types.js";
import type { Edit } from "./store/types.js";
import { trackByName, trackSaid, type TrackName } from "./id-types.js";
import contract from "../labels-contract.json";

/** Pure hesitations — the pool predicate's lexicon. Subset of filler-detect's
 *  DEFAULT_FILLERS (which adds the discourse words for the lint's review list).
 *  From labels-contract.json — the one source Python's label passes read too. */
export const HESITATIONS = new Set<string>(contract.lexicon.hesitations);

const norm = (w: string) => w.toLowerCase().replace(/[^a-z']/g, "");
const EPS = 1e-6;

export interface RemoveFillersStats {
  compositionName: string;
  totalTaus: number;
  /** All detector hits by tier (before the auto-apply filters). */
  detected: { free: number; near: number; embedded: number };
  /** which reviewed pool this run applied (chip-aligned). */
  pool: FillerPool;
  /** hits matching the pool's predicate (the apply candidates). */
  hesitationFree: number;
  /** in the pool by their own edges, but another speaker is talking over them: not cut
   *  (a cut would take that speaker's audio too). Silence is the fix for these. */
  underOther: number;
  /** candidates skipped because the editor ignored them in FST. */
  ignored: number;
  /** candidates skipped because conf ≠ high (low = label suspect; rescued =
   *  imprint-vouched, ungraduated) — they stay in the lint for review. */
  lowConfSkipped: number;
  /** candidates whose span is inside a kept clip of this composition. */
  covered: number;
  tausEdited: number;
  /** output-clock seconds removed (a sped clip shortens by span/speed). */
  timeSaved: number;
  bySpeaker: Record<string, { count: number; seconds: number }>;
  sample: { time: string; text: string; speaker: string }[];
}

/** Which reviewed pool to apply — the three tiers mirror the FST chips exactly,
 *  so "review a chip, Ignore the keepers, batch-apply the rest" works per tier:
 *    auto      — free-tier pure hesitations (the unsupervised-safe original)
 *    seam-safe — free-tier non-hesitations (like/right): cut clean by
 *                construction, the word was the editorial question → review first
 *    word-safe — near-tier pure hesitations: word disposable, seam suspect →
 *                LISTEN first; ignores are the safety net
 *    near-word — near-tier non-hesitations (like/right beside other words): BOTH
 *                the word and the seam are the editorial question — the riskiest
 *                tier, and the one the FST "filler" chip shows. Review-gated like
 *                the rest; typically applied with a conf restriction (see
 *                RemoveFillersOptions.conf) after vetting one conf band at a time.
 *    default   — the UNION of auto+seam-safe+word-safe (NOT near-word). Graduated
 *                2026-07-14 after a seam-safe review: the boundary-
 *                confidence gate (conf=low never cut) + FST ignores carry the
 *                safety the per-tier review used to.
 *  Non-auto pools refuse to run without projectId (no ignore list = no review). */
export type FillerPool = "auto" | "seam-safe" | "word-safe" | "near-word" | "default";
/** One confidence band of a pool, or the bands the pool takes by itself (never low). */
export type PoolBand = NonNullable<RemoveFillersOptions["conf"]> | "pool";

/** The pool predicate — MUST stay equal to the FST chips' classification
 *  (fst-html isAutoFiller / isSeamSafe / isWordSafe), or review and apply drift. */
export function inPool(h: FillerHit, pool: FillerPool, lexicon: Set<string> = HESITATIONS): boolean {
  const toks = h.text.split(/\s+/).map(norm).filter(Boolean);
  const allLex = toks.length > 0 && toks.every((t) => lexicon.has(t));
  if (pool === "default") return h.category === "free" || (h.category === "near" && allLex);
  if (pool === "auto") return h.category === "free" && allLex;
  if (pool === "seam-safe") return h.category === "free" && !allLex;
  if (pool === "near-word") return h.category === "near" && !allLex;
  return h.category === "near" && allLex;
}

export interface RemoveFillersOptions {
  compositionName?: string;
  /** Enables the ignore-list check (`.fst-ignores/<projectId>.json`). */
  projectId?: string;
  lexicon?: Set<string>;
  labelsDir?: string;
  ignoresDir?: string;
  pool?: FillerPool;
  /** Restrict the batch to ONE confidence band (WYSIWYG with the FST conf filter:
   *  the button's count is the visible rows, so the cut must be too). Omitted =
   *  every non-low hit. "low" is the ONLY way low-conf hits batch-cut: it means
   *  the owner soloed the low band in FST, reviewed it, and Ignored the keepers —
   *  supervised, unlike the default path where low always stays. */
  conf?: "high" | "rescued" | "low";
}

/** Group covered hits by the heard clip (lib/heard.ts) that contains them (pure — the testable
 *  core). The WORD RUN must sit wholly inside one clip's source span (a run no
 *  longer inside any kept clip was already edited away); the TAIL is silence and
 *  may cross the clip's end, so the cut span clamps to the clip. Returns the
 *  source-span cuts per tau id plus the covered hits with their clamped spans. */
export function planFillerCutSpans<H extends FillerHit<RefT>>(
  taus: Tau[],
  /** Hits already on the CLIP clock — their spans are compared with clip offsets. */
  hits: H[],
  /** The mediaRef ids a hit's clips may play from (its track's sequence + the track itself).
   *  Without it, a hit lands on ANY clip covering its time — wrong once a comp plays from two
   *  sequences (e.g. interview fillers cut narration clips at the same seconds). */
  refsFor?: (h: H) => Set<string> | undefined,
): { byTau: Map<AudioTau, { s0: RefT; s1: RefT }[]>; covered: (H & { s0: RefT; s1: RefT })[] } {
  const byTau = new Map<AudioTau, { s0: RefT; s1: RefT }[]>();
  const covered: (H & { s0: RefT; s1: RefT })[] = [];
  for (const h of hits) {
    if (h.cutEnd - h.cutStart < MIN_TRIM_DUR) continue;
    const refs = refsFor?.(h);
    const tau = taus.find((t): t is HeardTau => isHeard(t) && holdsSpan(t.audioSegment, h.cutStart, h.end, EPS) && (!refs || refs.has(t.audioSegment.mediaRefId)));
    if (!tau) continue;
    const a = tau.audioSegment;
    const span = { s0: h.cutStart, s1: earlier(h.cutEnd, plus(a.offset, a.duration)) };
    const spans = byTau.get(tau) ?? [];
    spans.push(span);
    byTau.set(tau, spans);
    covered.push({ ...h, ...span });
  }
  return { byTau, covered };
}

/** A hit mapped onto the composition's clips, still carrying the span on its own track
 *  (what a silence of that track takes). */
type PlannedHit = FillerHit<RefT> & { trackCut: { t0: TrackT; t1: TrackT } };

/** Everything the two batch passes share: detect, pick the pool, drop the untrusted and the
 *  ignored, and find which of the rest play inside a kept clip of the composition.
 *  `underOther` chooses the side of the one split between them — false: fillers nobody is
 *  talking over (the CUT pass); true: fillers someone IS talking over (the SILENCE pass). */
function planFillerPass(project: ResolvedProject, options: RemoveFillersOptions, underOther: boolean) {
  const lexicon = options.lexicon ?? HESITATIONS;

  const comp = findComposition(project.compositions, options.compositionName);
  if (!comp) {
    throw new Error("No composition found");
  }
  const taus: Tau[] = comp.timeline.superTau.taus;
  // clips that cite a recording itself (the duplicate-audio exception) play it with no track's mutes
  const seqIds = new Set<string>(project.sequences.map((s) => s.mediaRef.id));
  const seqComp = taus.some((t) => t.audioSegment?.mediaRefId && seqIds.has(t.audioSegment.mediaRefId));

  // Per-track labelings, exactly as the tau-filler lint consumes them — plus the
  // track's own STT words for the boundary-confidence cross-check.
  const labelings: TrackLabeling[] = [];
  const stt = new Map<TrackName, SttWord[]>();
  const unusable: string[] = [];
  project.tracks.forEach((t, idx) => {
    const meta = trackMeta(project, t, idx);
    if (!meta) return;
    const labels = currentLabels(project, t, meta, options.labelsDir ?? labelsDirFor(localProjectId(project.doc)));
    if (labels.is === "missing") return; // a track nobody has labelled has no fillers found on it; none at all stops below
    if (labels.is !== "current") return void unusable.push(`${meta.name} (${labels.why})`);
    labelings.push({ speakerId: meta.speakerId, name: meta.name, tiling: seqComp ? labels.tilings.edited : labels.tilings.recorded });
    stt.set(meta.name, t.formattedWords.map((w) => ({ text: w.bare, start: w.startTime, end: w.endTime })));
  });
  // Cutting from a truncated labeling silently limits the pass to the covered head and
  // reports a clean run — this one APPLIES edits, so refuse outright rather than half-do
  // it. Unlike the lint, there is no useful partial answer here.
  if (unusable.length > 0) {
    throw new Error(`No use of the labels of ${unusable.join(", ")} — ${RELABEL_HINT} before removing fillers`);
  }
  if (labelings.length === 0) {
    throw new Error(`No track labelings found — run ${advice("label", PROJECT)} first`);
  }

  const pool: FillerPool = options.pool ?? "auto";
  if (pool !== "auto" && !options.projectId) {
    throw new Error(`pool "${pool}" is review-gated — it needs the projectId so FST ignores apply`);
  }

  // "Is someone else talking over it" is judged on what plays together now, not on the two
  // recordings at the same instant — a spread offsets the speakers between its two spacers.
  const hits = detectFillers(labelings, { stt, othersOn: othersAsPlayed(labelings, sceneClocks(project)) });
  const detected = { free: 0, near: 0, embedded: 0 };
  for (const h of hits) detected[h.category]++;

  // A cut takes its stretch of the composition from every speaker, so a filler someone is
  // talking over is never cut here, whatever its own edges look like. Silencing it is the
  // fix for those (computeSilenceFillerEdits).
  const inThePool = hits.filter((h) => inPool(h, pool, lexicon));
  const selected = inThePool.filter((h) => h.otherTalking === underOther);
  // conf=low is never batch-cut UNSUPERVISED — the word LABEL is suspect
  // (mis-anchored / merged). `rescued` (imprint-vouched, incl. two-signal seam
  // upgrades) IS batch-cut: graduated 2026-07-15 after a by-ear check
  // (29/29 rescues + 3/3 post-fix upgrades clean). An explicit conf:"low" opts
  // into the reviewed-low batch (see RemoveFillersOptions.conf).
  const trusted = selected.filter((h) => (options.conf ? h.conf === options.conf : h.conf !== "low"));

  const ignores = options.projectId ? readIgnores(options.projectId, options.ignoresDir) : [];
  const kept = trusted.filter(
    // Veto identity = the stable word-run span (h.start/h.end); s0/s1 stay the cut
    // span for legacy entries. Anchoring on the run keeps the veto matching after a
    // two-signal seam upgrade moves cutStart/cutEnd (see lib/fst/finding-id.ts).
    (h) => !isIgnored(ignores, { rule: "tau-filler", speaker: h.name, s0: h.cutStart, s1: h.cutEnd, run: [h.start, h.end] }),
  );

  // Label hits live on each track's RAW source clock; the comp's clips (and the
  // cuts we issue against them) are on the SEQUENCE clock — the two diverge as
  // editing accumulates (see lib/audio/track-clock.ts). Translate each kept hit
  // through its track's scene before planning; a hit whose word run has no
  // contiguous sequence image was removed/split at the track level and can't be
  // cut here. NB the ignore match above stays on RAW spans — ignore keys are
  // label-space identities. A comp whose clips reference a track directly (the
  // duplicate-audio exception) is already on the raw clock: no translation.
  const clocks = seqComp ? sceneClocks(project) : null;
  const planned: PlannedHit[] = !clocks
    ? kept.map((h) => ({ ...h, trackCut: { t0: h.cutStart, t1: h.cutEnd } })) // the clips cite the track itself, so its clock is theirs
    : kept.flatMap((h) => {
        const segs = requireClock(clocks, h.name, "remove-fillers");
        const run = srcSpanToSeq(segs, h.start, h.end);
        if (!run) return [];
        // The tail is silence and may cross a scene boundary — clamp to the run's image.
        const cut0 = trackToSeq(segs, h.cutStart) ?? run.s0;
        const cut1 = trackToSeq(segs, h.cutEnd) ?? run.s1;
        return [{ ...h, start: run.s0, end: run.s1, cutStart: cut0, cutEnd: cut1, trackCut: { t0: h.cutStart, t1: h.cutEnd } }];
      });

  // Each hit may only cut clips playing from ITS track: the track's own ref (duplicate-audio
  // exception) or the sequence that contains the track.
  const refsByName = new Map<TrackName, Set<string>>();
  project.tracks.forEach((t, idx) => {
    const meta = trackMeta(project, t, idx);
    if (!meta) return;
    const refs = refsByName.get(meta.name) ?? new Set<string>();
    refs.add(t.mediaRef.id);
    for (const sq of project.sequences) if (sq.tracks.some((x) => x.mediaRef.id === t.mediaRef.id)) refs.add(sq.mediaRef.id);
    refsByName.set(meta.name, refs);
  });
  const { byTau, covered } = planFillerCutSpans(taus, planned, (h) => refsByName.get(h.name));
  return { comp, taus, pool, detected, inThePool, selected, trusted, kept, byTau, covered };
}

export function computeRemoveFillerEdits(
  project: ResolvedProject,
  options: RemoveFillersOptions = {},
): { edits: Edit[]; stats: RemoveFillersStats } {
  const { comp, taus, pool, detected, inThePool, selected, trusted, kept, byTau, covered } = planFillerPass(project, options, false);

  const edits: Edit[] = [];
  let timeSaved = 0;
  for (const [tau, spans] of byTau) {
    const a = tau.audioSegment;
    const newTaus = keptPiecesAfterCuts(tau, spans);
    const keptDur = newTaus.reduce((s, p) => s + (p.duration ?? 0), 0);
    timeSaved += playedLen((a.duration ?? 0) - keptDur, a.speed);
    edits.push({ type: "replaceTau", tauId: tau.id, newTaus });
  }

  const bySpeaker: RemoveFillersStats["bySpeaker"] = {};
  for (const h of covered) {
    const e = (bySpeaker[h.name] ??= { count: 0, seconds: 0 });
    e.count++;
    e.seconds += h.s1 - h.s0; // clamped span — matches what actually gets cut
  }

  const stats: RemoveFillersStats = {
    compositionName: comp.name || "Untitled",
    totalTaus: taus.length,
    detected,
    pool,
    hesitationFree: selected.length,
    underOther: inThePool.length - selected.length,
    lowConfSkipped: selected.length - trusted.length,
    ignored: trusted.length - kept.length,
    covered: covered.length,
    tausEdited: byTau.size,
    timeSaved,
    bySpeaker,
    sample: covered.slice(0, 12).map((h) => ({
      time: formatTime(h.cutStart),
      text: h.text,
      speaker: h.name,
    })),
  };
  return { edits, stats };
}

export interface SilenceFillersStats {
  compositionName: string;
  /** pool hits someone is talking over (the candidates for this pass). */
  underOther: number;
  lowConfSkipped: number;
  ignored: number;
  /** candidates that play inside a kept clip of this composition. */
  covered: number;
  applied: number;
  skipped: { time: string; speaker: string; text: string; reason: string }[];
  bySpeaker: Record<string, { count: number; seconds: number }>;
  sample: { time: string; text: string; speaker: string }[];
}

/**
 * The other half of the batch filler pass: fillers that are in the pool by their own edges
 * but have another speaker talking over them. A cut is out — it would take that speaker's
 * words too — so each is SILENCED on its own speaker's track instead: the word and its tail
 * go quiet, the time stays, the other speaker is untouched. Same pool, same confidence gate
 * and same ignores as computeRemoveFillerEdits; only fillers that play in this composition.
 * The edit is on the track, so it shows in every composition that plays that stretch.
 */
export function computeSilenceFillerEdits(
  project: ResolvedProject,
  options: RemoveFillersOptions = {},
): { edits: Edit[]; stats: SilenceFillersStats } {
  const { comp, selected, trusted, kept, covered } = planFillerPass(project, options, true);
  const { edits, skipped: skippedRaw } = buildTrackRedactBatchEdits(
    project,
    covered.map((h) => ({ track: trackByName(h.name), s0: h.trackCut.t0, s1: h.trackCut.t1 })),
  );
  const missOf = (h: (typeof covered)[number]) => skippedRaw.find((x) => trackSaid(x.spec.track) === h.name && x.spec.s0 === h.trackCut.t0 && x.spec.s1 === h.trackCut.t1);
  const bySpeaker: SilenceFillersStats["bySpeaker"] = {};
  const skipped: SilenceFillersStats["skipped"] = [];
  const done: typeof covered = [];
  for (const h of covered) {
    const miss = missOf(h);
    if (miss) {
      skipped.push({ time: formatTime(h.trackCut.t0), speaker: h.name, text: h.text, reason: miss.reason });
      continue;
    }
    done.push(h);
    const e = (bySpeaker[h.name] ??= { count: 0, seconds: 0 });
    e.count++;
    e.seconds += h.trackCut.t1 - h.trackCut.t0;
  }
  return {
    edits: done.length > 0 ? edits : [],
    stats: {
      compositionName: comp.name || "Untitled",
      underOther: selected.length,
      lowConfSkipped: selected.length - trusted.length,
      ignored: trusted.length - kept.length,
      covered: covered.length,
      applied: done.length,
      skipped,
      bySpeaker,
      sample: done.slice(0, 12).map((h) => ({ time: formatTime(h.cutStart), text: h.text, speaker: h.name })),
    },
  };
}

