/**
 * spread-edits.ts — de-overlap crosstalk by sequentializing the two speakers.
 *
 * "Spread" = paired silence insertion at phrase-edge anchors, entirely at the
 * SEQUENCE/track level. Both track scenes gain a spacer of the SAME duration D
 * at DIFFERENT points — after the FIRST speaker's phrase ends, before the
 * SECOND speaker's phrase begins — so the overlapped material plays
 * sequentially and everything downstream of both points stays in sync (the
 * scenes are ordered tau lists; inserting shifts the rest by construction,
 * including any earlier spread's structure when a new spread lands before it).
 *
 * Anchors are PHRASE edges, not overlap edges: from the overlapped words, walk
 * outward through every contiguous word until a real silence tile — you can't
 * inject time mid-phrase, so the moved unit is always the second speaker's
 * whole phrase and the wait point always follows the first speaker's whole
 * phrase, even when that's a full sentence away. The silence comes from the
 * LABELS (the single source of truth every consumer reads), with the track's
 * formattedWords as the fallback when no labeling file exists.
 *
 * The anchors say WHERE time can be injected; they do NOT set HOW MUCH. D is
 * the minimal shift that clears every word-pair collision inside the window
 * (see minimalShift) — when the staying speaker's phrase has a silence big
 * enough, the moved phrase slots into it instead of waiting out the whole
 * phrase. The old `pFirst - pSecond + gap` formula is kept only as the
 * always-feasible ceiling; on real findings the minimal shift is typically
 * 40–60% of it (the ceiling also paid for the two 0.2s anchor nudges, which
 * position the cuts but never needed to grow the shift).
 *
 * COMPOSED FROM THE COMMON MACHINERY — nothing here re-derives words or walks
 * clocks by hand:
 *   - buildTrackInsertSilenceEdit (lib/fst/edits.ts) — the scene insert, twice
 *   - stretchCompReferencesEdits (below, reusable) — comp offsets pin sequence
 *     material by VALUE, so a stretch at point p renumbers them
 *   - adjustSequenceDuration — the sequence's cached length
 *   - rebuildSequenceAlignment — the standard cascade (combined alignment,
 *     alignmentSource, transcript, every comp tau's text). This is where the
 *     second speaker's words RESURFACE: Descript's merger drops crosstalk
 *     words; once de-overlapped they merge cleanly into the sequence and the
 *     stretched comp clip's text picks them up.
 *   - lib/audio/track-clock.ts for every clock hop (spread is the operation
 *     that makes sequence time ≠ raw track time permanent — no identity
 *     shortcuts anywhere).
 *
 * NB a spread commit is the EXPENSIVE kind: every downstream word's time
 * shifts by D, so the alignment reconciliation can't preserve the tail — an
 * early-episode spread diffs the whole remaining alignment. Rare, deliberate.
 */

import { asTrack, earlier, later, plus, between, type SeqT, type TrackT } from "./clock-types.js";
import { trackMeta } from "./audio/resolve-energy.js";
import { sceneClocks, trackToSeq, srcSpanToSeq, requireClock, seqSpanToTrack } from "./audio/track-clock.js";
import { TRACK_GRID } from "./track-grid.js";
import { buildTrackInsertSilenceEdit, buildTrackRemoveSilenceEdit, MIN_TRIM_DUR } from "./fst/edits.js";
import { currentLabels, labelsDirFor, type CurrentLabels } from "./labels.js";
import { RELABEL_HINT } from "./relabel-hint.js";
import { localProjectId } from "./project-local-id.js";
import type { ResolvedProject, ResolvedSequence, ResolvedTrack, TrackTau } from "./types.js";
import { clipAt, resolveTrack, type Refusal } from "./address.js";
import { clipsCiting } from "./store/clip-text.js";
import type { Edit } from "./store/types.js";
import { asTrackName, trackById, trackByName, type SeqRefId, type TrackName, type TrackRefId } from "./id-types.js";
import { asTrackTau, joined, trackTauStarts, type TrackSeg } from "./coordinate-clock.js";
import { isSpacer, spacerSpec } from "./spacer.js";
import { candidates, maxEndTo, startsBefore } from "./span-index.js";
import { getOrMake } from "./maps.js";

/** Inter-word silence at/above this is a phrase edge — a legal insert point. */
export const PHRASE_GAP = 0.15;
/** Clearance kept between one speaker's word and the other's after the spread.
 *  Deliberately small: real turn-taking runs tight (the next voice often starts
 *  within ~100ms of the previous one ending), and the spread should read as a
 *  natural turn, not an inserted pause. */
export const TURN_GAP = 0.12;
const EPS = 1e-6;

export interface SpreadSpec {
  /** Speaker who keeps their timing (their phrase plays first). */
  first: string;
  /** Speaker whose phrase moves after the first's phrase end. */
  second: string;
  /** The crosstalk span, in SEQUENCE time (a finding's seqSpan). */
  s0: SeqT;
  s1: SeqT;
  /** Clearance between the speakers' words after the spread, default TURN_GAP. */
  gap?: number;
  /** Actual collision magnitude seeding minimalShift's floor — how much the two
   *  speakers' LOUD words genuinely overlap, which for a full crosstalk span equals
   *  s1−s0 (the default). A GRAZE reports a WIDE span (start of the outgoing word to
   *  end of the incoming word, so the phrase-edge anchors find both edge words) but a
   *  TINY real overlap; passing that overlap here stops the wide span from inflating d
   *  into a full de-overlap. Clamped to [0, s1−s0]. */
  overlap?: number;
  labelsDir?: string;
  /** a batch's own, so each track's labels are looked up once (`labelsOnce`) */
  labelsOf?: LabelsOf;
}

export interface SpreadPlan {
  first: string;
  second: string;
  /** Insertion points, in SEQUENCE time. pFirst > pSecond by construction. */
  pFirst: SeqT;
  pSecond: SeqT;
  /** Injected silence per track (same on both) — the operation's "cost". */
  d: number;
}

/** A span on one speaker's own clock. */
type TrackSpan = { t: TrackT; e: TrackT };

interface SpeakerCtx {
  name: TrackName;
  /** word spans in TRACK time: labels when available (the canonical tiling),
   *  formattedWords otherwise. */
  words: TrackSpan[];
  /** 'noise' islands in TRACK time (labels only): supra-floor content
   *  with no aligned word — a breath, a click, or a voiced orphan the transcript
   *  missed. A cut must not land IN one (it splits the sound); the phrase-edge
   *  anchor expands OUTWARD past any island adjacent to the edge. Empty when there
   *  are no labels (formattedWords fallback carries no gap classification). */
  noise: TrackSpan[];
  /** where the track plays nothing (a mute, a cut), in TRACK time (labels only). A cut cannot be put there:
   *  no sequence time is that instant of the recording. */
  unplayed: TrackSpan[];
  /** the speaker's scene clock — always present (see requireClock in speakerCtx). */
  segs: TrackSeg[];
  trackRefId: TrackRefId;
  /** what a reader is told of the labels, when they are not today's */
  note?: string;
}

/** The planner declining ONE spread at ONE spot: no word anchor there (label hole), the anchor
 *  was cut out of the sequence, or this direction would reorder speech. Callers that try both
 *  directions treat it as "not this way". Anything else the planner throws (truncated labels,
 *  no track, a missing project id, a plain bug) is a real failure and must not be read as a
 *  refusal — see tau-tight-seam's seamsAmong. */
export class SpreadRefusal extends Error {
  override name = "SpreadRefusal";
}

/** A track's labels, as a spread asks for them. */
export type LabelsOf = (project: ResolvedProject, t: ResolvedTrack, meta: NonNullable<ReturnType<typeof trackMeta>>) => CurrentLabels;

/** The labels in a folder, each track's looked up once: for a batch, whose own edits move no word of a recording. */
export function labelsOnce(labelsDir?: string): LabelsOf {
  const had = new Map<string, CurrentLabels>();
  return (project, t, meta) => getOrMake(had, `${t.mediaRef.id} ${t.scene.id}`, () => currentLabels(project, t, meta, labelsDir ?? labelsDirFor(localProjectId(project.doc))));
}

function speakerCtx(project: ResolvedProject, clocks: Map<TrackName, TrackSeg[]>, name: string, labelsOf: LabelsOf): SpeakerCtx {
  for (const [idx, t] of project.tracks.entries()) {
    const meta = trackMeta(project, t, idx);
    if (!meta || meta.name !== name.toLowerCase()) continue;
    const labels = labelsOf(project, t, meta);
    // A TRUNCATED labeling is worse than none: the formattedWords fallback below still
    // knows where the words are, but a short label file reads as real data that happens
    // to be empty past its end — every anchor out there falls into phraseEdgeAnchor's
    // label-hole path and guesses. Refuse rather than price against a lie.
    if (labels.is === "unusable") throw new Error(`spread: no use of "${meta.name}"'s labels — ${labels.why}; ${RELABEL_HINT}`);
    // made from older words they still say where the sound is; with none, the transcript's own times do. Said either way
    const tiling = (labels.is === "older" ? labels.older : labels.tilings)?.edited;
    const note = labels.why && `${meta.name}: ${labels.why}, planned from ${labels.is === "older" ? "them" : "the transcript's word times"}`;
    const span = (l: { start: TrackT; end: TrackT }) => ({ t: l.start, e: l.end });
    const words = tiling ? tiling.words.map(span) : meta.words.map((w) => ({ t: w.t, e: w.e }));
    const noise = tiling ? tiling.runs("noise").map(span) : [];
    const unplayed = tiling ? joined(tiling.tiles.filter((l) => l.kind !== "word" && l.muted)).map(span) : [];
    return { name: meta.name, words, noise, unplayed, segs: requireClock(clocks, meta.name, "spread"), trackRefId: t.mediaRef.id, ...(note ? { note } : {}) };
  }
  throw new Error(`spread: no track for speaker "${name}"`);
}

/** Minimum room kept between the last content edge (word OR noise island) and the
 *  cut, so the sound trails off below the floor before the splice instead of being
 *  clipped mid-decay (words fade out under the noise floor and read badly if cut
 *  too close). Also the ceiling — the cut never sits more than this past the edge,
 *  so it stays in the near silence, not out in the middle of the following pause. */
const TRAIL = 0.2;

const GRID_MARGIN = 0.02; // a snapped cut keeps at least this much silence from the content
/** The grid point in [lo, hi] nearest `x`; `x` itself when the window holds none. */
function snapInto(x: number, lo: number, hi: number): number {
  const kLo = Math.ceil(lo / TRACK_GRID - 1e-9);
  const kHi = Math.floor(hi / TRACK_GRID + 1e-9);
  if (kLo > kHi) return x;
  return Math.min(kHi, Math.max(kLo, Math.round(x / TRACK_GRID))) / 10;
}

/** How far past the phrase's content edge a noise island may sit and still count as part of
 *  the phrase (a trailing laugh or breath). Farther than this it is its own event. */
export const ISLAND_REACH = 0.4;

const spanT = (x: TrackSpan): number => x.t;
const spanE = (x: TrackSpan): number => x.e;

/** The first and last index of a span overlapping (st0, st1) — `e > st0 && t < st1` — or null. */
function overlapEnds(xs: TrackSpan[], st0: number, st1: number): { first: number; last: number } | null {
  const [from, to] = candidates(xs, "t-e", spanT, spanE, st0, st1);
  let first = -1;
  for (let k = from; k < to; k++) if (xs[k].e > st0 && xs[k].t < st1) { first = k; break; }
  if (first < 0) return null;
  let last = first;
  for (let k = to - 1; k > first; k--) if (xs[k].e > st0 && xs[k].t < st1) { last = k; break; }
  return { first, last };
}

/** A copy of the islands sorted by start (stable), made once per island list. */
const sortedNoise = new WeakMap<TrackSpan[], TrackSpan[]>();
function sortedByStart(noise: TrackSpan[]): TrackSpan[] {
  let s = sortedNoise.get(noise);
  if (!s) sortedNoise.set(noise, (s = [...noise].sort((a, b) => a.t - b.t)));
  return s;
}

/** Walk from the words overlapping [st0,st1] (raw clock) to the phrase edge, then
 *  place the cut in the TRUE silence just past the phrase's outermost content — a
 *  word edge OR a 'noise' island (breath / voiced orphan) sitting in the edge gap.
 *  dir=+1: forward from the LAST overlapped word to the phrase end;
 *  dir=-1: backward from the FIRST overlapped word to the phrase start.
 *
 *  Expanding past the island is the whole point: the labeller isolates supra-floor
 *  orphans the transcript missed, so the cut lands AFTER (dir=+1) / BEFORE (dir=-1)
 *  them in real silence instead of splitting the sound (which sounds bad and re-trips
 *  the crosstalk lint). The cut is placed TRAIL past that content edge, capped at the
 *  gap midpoint so it never crosses into the neighbouring word. The gap ends where the track stops
 *  playing (`unplayed`), as it does at a word. */
export function phraseEdgeAnchor(
  words: TrackSpan[],
  noise: TrackSpan[],
  st0: TrackT,
  st1: TrackT,
  dir: 1 | -1,
  /** put the cut on TRACK_GRID, inside the same silence (see TRACK_GRID) */
  grid = false,
  unplayed: readonly TrackSpan[] = [],
): TrackT {
  // The first and last word overlapping [st0, st1] — over an index range (lib/span-index.ts),
  // not the whole list: this runs twice per plan, and a lint prices hundreds of plans.
  let overlapped = overlapEnds(words, st0, st1);
  if (overlapped === null && overlapEnds(noise, st0, st1) !== null) {
    // No WORD here, but labelled voiced content: a 'noise' island is sound the labeller heard
    // and the transcript has no word for (a laugh, or speech said under the other speaker
    // that the transcriber dropped). That is content with real edges, not a label hole, so
    // the phrase is walked over words and islands together: the cut lands in the silence
    // outside the whole voiced run, never inside it. Only reached when no word overlaps, so
    // every plan a word anchors is unchanged; the batch still leaves wordless rows to a person.
    words = [...words, ...noise].sort((a, b) => a.t - b.t);
    overlapped = overlapEnds(words, st0, st1);
  }
  if (overlapped === null) {
    // No word or island anchor here, so there is no phrase and no phrase EDGE — the function
    // cannot do what it's named for. It used to return the span edge ± 20ms, which is a
    // GUESS: on one episode's truncated labels that put the cut flush against the end of
    // "letters" and both inserts inside a 54ms window straddling the collision, so the
    // spread de-overlapped nothing. Refuse, exactly as anchorToSeq does when
    // its anchor isn't in the sequence — the callers already handle a throw: spreadOffers
    // (tau-crosstalk) drops the direction so the row offers no button, and the batches
    // record a visible `apply-failed (both directions)` skip.
    throw new SpreadRefusal(
      `spread: no word anchor for the ${dir === 1 ? "end" : "start"} of the span at ${st0.toFixed(2)}–${st1.toFixed(2)}s ` +
        `— the labeling has no word there (label hole, or it doesn't reach this far); ${RELABEL_HINT}`,
    );
  }
  let i = dir === 1 ? overlapped.last : overlapped.first;
  // contiguous run: hop while the silence to the neighbour is under PHRASE_GAP
  for (;;) {
    const j = i + dir;
    if (j < 0 || j >= words.length) break;
    const silence = dir === 1 ? words[j].t - words[i].e : words[i].t - words[j].e;
    if (silence >= PHRASE_GAP) break;
    i = j;
  }
  // Islands join the phrase only while each sits within ISLAND_REACH of the content edge so
  // far (walked nearest-first, so a run of them chains). The edge gap can be long — the
  // speaker may say nothing for a minute while the other talks — and a laugh far out in it
  // is not this phrase's tail: taking it moved the insert point up to 43 s away (seen once,
  // once the labeller started finding laughs), leaving the two tracks offset for that long.
  const sorted = sortedByStart(noise);
  // The island walks below visit `sorted` in order and skip only islands they could never take
  // (each takes an island only past the edge so far, and the edge only moves outward), so the
  // edge they find is the full walk's.
  const maxE = maxEndTo(sorted, "t-e", spanT, spanE);
  if (dir === 1) {
    const stop = unplayed.find((u) => u.t >= words[i].e - EPS)?.t ?? Infinity;
    const gapEnd = Math.min(i + 1 < words.length ? words[i + 1].t : Infinity, stop);
    // outermost content edge in [wordEnd, gapEnd): the word end, or any noise island past it
    let edge = words[i].e;
    // islands ending at or before the first edge can't be taken (the edge only grows)
    let k = 0;
    if (maxE) {
      let a = 0, b = sorted.length;
      while (a < b) { const mid = (a + b) >>> 1; if (maxE[mid] > edge + EPS) b = mid; else a = mid + 1; }
      k = a;
    }
    for (; k < sorted.length; k++) {
      const n = sorted[k];
      // sorted by start: once one starts at/after the gap's end, or out of reach of an edge that
      // can then no longer move, so does every later one
      if (maxE && (n.t >= gapEnd - EPS || n.t - edge >= ISLAND_REACH)) break;
      if (n.e > edge + EPS && n.t < gapEnd - EPS && n.t - edge < ISLAND_REACH) edge = later(edge, n.e);
    }
    const at = plus(edge, Math.min((gapEnd - edge) / 2, TRAIL));
    return grid ? asTrack(snapInto(at, edge + GRID_MARGIN, Math.min(gapEnd - GRID_MARGIN, edge + 2 * TRAIL))) : at;
  }
  const stop = unplayed.reduce((at, u) => (u.e <= words[i].t + EPS ? Math.max(at, u.e) : at), 0);
  const gapStart = Math.max(i > 0 ? words[i - 1].e : 0, stop);
  let edge = words[i].t;
  // backward from the last island starting before the first edge (later ones can't be taken:
  // the edge only moves earlier); stop once nothing at or before can end within reach
  let k = maxE ? startsBefore(sorted, "t-e", spanT, spanE, edge - EPS) - 1 : sorted.length - 1;
  for (; k >= 0; k--) {
    const n = sorted[k];
    if (maxE && (maxE[k] <= gapStart + EPS || edge - maxE[k] >= ISLAND_REACH)) break;
    if (n.t < edge - EPS && n.e > gapStart + EPS && edge - n.e < ISLAND_REACH) edge = earlier(edge, n.t);
  }
  const at = plus(edge, -Math.min((edge - gapStart) / 2, TRAIL));
  return grid ? asTrack(snapInto(at, Math.max(gapStart + GRID_MARGIN, edge - 2 * TRAIL), edge - GRID_MARGIN)) : at;
}

/** Map a raw anchor to the sequence clock, nudging toward the word edge if the
 *  silence midpoint itself was cut/redacted out of the scene. */
function anchorToSeq(ctx: SpeakerCtx, anchor: TrackT, towardWord: TrackT): SeqT {
  for (const cand of [anchor, between(anchor, towardWord), towardWord]) {
    const p = trackToSeq(ctx.segs, cand);
    if (p != null) return p;
  }
  throw new SpreadRefusal(`spread: ${ctx.name}'s phrase-edge anchor at track time ${anchor.toFixed(2)}s is not in the sequence (cut/redacted)`);
}

/** Memoizing planner — build once, plan many. The lint rule labels every
 *  crosstalk row's two buttons with their cost (2 directions × N findings), so
 *  scene clocks and label files must be read once per lint, not per plan. */
export function spreadPlanner(project: ResolvedProject, labelsDir?: string, labelsOf: LabelsOf = labelsOnce(labelsDir)) {
  const clocks = sceneClocks(project);
  const cache = new Map<string, SpeakerCtx>();
  const ctx = (name: string): SpeakerCtx => {
    let c = cache.get(name.toLowerCase());
    if (!c) {
      c = speakerCtx(project, clocks, name, labelsOf);
      cache.set(name.toLowerCase(), c);
    }
    return c;
  };
  return {
    plan: (spec: Omit<SpreadSpec, "labelsDir" | "labelsOf">): SpreadPlan => planWith(ctx(spec.first), ctx(spec.second), spec),
    ctx,
    /** What a reader is told of the labels of the tracks planned on so far. */
    notes: (): string[] => [...cache.values()].flatMap((c) => c.note ?? []),
  };
}

/** Compute the plan (anchors + cost) for one direction. */
export function planSpread(project: ResolvedProject, spec: SpreadSpec): SpreadPlan {
  return spreadPlanner(project, spec.labelsDir, spec.labelsOf).plan(spec);
}

/** A spread's sequence span on one speaker's track. Refuses when none of it plays there. */
function spanOnTrack(ctx: SpeakerCtx, s0: SeqT, s1: SeqT, who: string): { t0: TrackT; t1: TrackT } {
  const span = seqSpanToTrack(ctx.segs, s0, s1);
  if (!span) {
    throw new SpreadRefusal(`spread: none of the span ${s0.toFixed(2)}–${s1.toFixed(2)}s plays on ${who}'s track (inside a spacer or cut material)`);
  }
  return span;
}

function planWith(first: SpeakerCtx, second: SpeakerCtx, spec: Omit<SpreadSpec, "labelsDir" | "labelsOf">): SpreadPlan {
  const gap = spec.gap ?? TURN_GAP;

  // the crosstalk span on each speaker's raw clock
  // An end of the span can sit where a track isn't playing — inside a spacer an earlier
  // spread of the same batch inserted, or in cut material. `seqSpanToTrack` steps inward to
  // where the track does play. (This used to fall back to the sequence time as if it were a
  // track time: on a real episode, 185 s of spacers in, that turned a 3 s span into a 172 s one and a
  // 0.17 s nudge into 78 s of silence.)
  const { t0: f0, t1: f1 } = spanOnTrack(first, spec.s0, spec.s1, spec.first);
  const { t0: s0, t1: s1 } = spanOnTrack(second, spec.s0, spec.s1, spec.second);

  const firstRaw = phraseEdgeAnchor(first.words, first.noise, f0, f1, 1, true, first.unplayed); // after first's phrase
  const secondRaw = phraseEdgeAnchor(second.words, second.noise, s0, s1, -1, true, second.unplayed); // before second's phrase
  const pFirst = anchorToSeq(first, firstRaw, later(f0, earlier(f1, plus(firstRaw, -0.02))));
  const pSecond = anchorToSeq(second, secondRaw, later(s0, earlier(s1, plus(secondRaw, 0.02))));

  if (pFirst - pSecond <= 0) {
    throw new SpreadRefusal(
      `spread: ${spec.first}'s phrase ends (${pFirst.toFixed(2)}s) before ${spec.second}'s begins (${pSecond.toFixed(2)}s) — nothing to spread`,
    );
  }
  const overlap = Math.max(0, Math.min(spec.overlap ?? spec.s1 - spec.s0, spec.s1 - spec.s0));
  // rounded UP to the grid: still clears every collision, and the spacer truncates to nothing
  const d = Math.ceil(
    minimalShift(seqWordsIn(first, pSecond, pFirst), seqWordsIn(second, pSecond, pFirst), overlap, gap, pFirst - pSecond + gap) / TRACK_GRID - 1e-6,
  ) / 10;
  return { first: spec.first, second: spec.second, pFirst, pSecond, d };
}

/** A speaker's words inside the sequence window (lo, hi), on the sequence clock.
 *  Words the scene cuts/redacts don't play and don't constrain (srcSpanToSeq
 *  nulls them; a PARTIALLY cut word is dropped too — rare enough that the
 *  post-spread relint is the backstop for any residual overlap it hides). */
function seqWordsIn(ctx: SpeakerCtx, lo: number, hi: number): { s0: number; s1: number }[] {
  const out: { s0: number; s1: number }[] = [];
  const ws = seqWords(ctx);
  const [from, to] = candidates(ws, "s0-s1", seqS0, seqS1, lo + EPS, hi - EPS); // the scan's own bounds (lib/span-index.ts)
  for (let k = from; k < to; k++) {
    const m = ws[k];
    if (m.s1 > lo + EPS && m.s0 < hi - EPS) out.push(m);
  }
  return out;
}
const seqS0 = (m: { s0: number }): number => m.s0;
const seqS1 = (m: { s1: number }): number => m.s1;

/** A speaker's played words on the sequence clock, mapped once per context. Mapping a word
 *  walks the scene's segments, and a lint pass plans two directions for hundreds of seams:
 *  mapping every word again for each plan was 6 of the tight-seam rule's 9 seconds on a
 *  two-hour interview. The context's words and segments are fixed for its lifetime (a new
 *  project state gets a new planner), and the identity check covers a caller that swaps them. */
const seqWordsMemo = new WeakMap<SpeakerCtx, { words: unknown; segs: unknown; mapped: { s0: number; s1: number }[] }>();
function seqWords(ctx: SpeakerCtx): { s0: number; s1: number }[] {
  const hit = seqWordsMemo.get(ctx);
  if (hit && hit.words === ctx.words && hit.segs === ctx.segs) return hit.mapped;
  const mapped: { s0: number; s1: number }[] = [];
  for (const w of ctx.words) {
    const m = srcSpanToSeq(ctx.segs, w.t, w.e);
    if (m) mapped.push(m);
  }
  seqWordsMemo.set(ctx, { words: ctx.words, segs: ctx.segs, mapped });
  return mapped;
}

/** Smallest shift d that clears every word collision — the spread's true cost.
 *
 *  After the paired inserts, the only pairs whose relative timing changes are
 *  first's words BEFORE pFirst vs second's words AFTER pSecond (second shifts
 *  +d at pSecond; first shifts +d at pFirst; everything else moves together).
 *  Each such pair (f, s) forbids the shifts that would land s on f:
 *  d ∈ (f.s0 − s.s1 − gap, f.s1 − s.s0 + gap). The flagged overlap itself seeds
 *  the floor (labels can under-report what the RMS rule heard). Scan the merged
 *  forbidden intervals upward from 0 — the first admissible d slots the moved
 *  phrase into the earliest silence of the staying speaker that fits it.
 *
 *  `cap` (the old whole-phrase formula, pFirst − pSecond + gap) is always
 *  admissible: at that shift every moved word starts past pFirst + gap, beyond
 *  every staying word in the window. So d ≤ cap by construction. */
export function minimalShift(
  F: { s0: number; s1: number }[],
  S: { s0: number; s1: number }[],
  overlap: number,
  gap: number,
  cap: number,
): number {
  const forbidden: [number, number][] = [[0, overlap + gap]];
  for (const f of F) {
    for (const s of S) {
      const lo = f.s0 - s.s1 - gap;
      const hi = f.s1 - s.s0 + gap;
      if (hi > EPS && lo < cap) forbidden.push([Math.max(0, lo), hi]);
    }
  }
  forbidden.sort((a, b) => a[0] - b[0]);
  let d = EPS;
  for (const [lo, hi] of forbidden) if (d >= lo - EPS && d < hi) d = hi;
  return Math.min(d, cap);
}

/** Sequence time stretched by `delta` at point `at` → renumber every comp
 *  clip that pins the sequence by value: offsets at/after `at` move +delta; a
 *  span containing `at` stretches +delta (it plays the longer version). Applied
 *  across ALL compositions and layers referencing the sequence(s) — reordered and reused
 *  clips are handled because the transform is by value, not position. Text
 *  passes through untouched; the caller's trailing full rebuild re-derives it.
 *
 *  REUSABLE for any future length-changing sequence edit (negative delta =
 *  deleting sequence time; a move = one negative + one positive stretch). */
export function stretchCompReferencesEdits(
  project: ResolvedProject,
  seqIds: Set<SeqRefId>,
  at: SeqT,
  delta: number,
): { edits: Edit[]; shifted: number; stretched: number } {
  const isSeqRef: ReadonlySet<string> = seqIds; // a clip's ref is of either kind
  // ONE edit, applied in a single pass over the clips (stretchCompReferences).
  // The counts are for the op's stats line only — same predicate as the apply.
  let shifted = 0;
  let stretched = 0;
  for (const { tau: { audioSegment: a } } of clipsCiting(project.doc, (id) => isSeqRef.has(id))) {
    if (a.offset == null || a.duration == null) continue;
    if (a.offset >= at - EPS) shifted++;
    else if (a.offset + a.duration > at + EPS) stretched++;
  }
  const edits: Edit[] = shifted + stretched > 0 ? [{ type: "stretchCompReferences", sequenceMediaRefIds: [...seqIds], at, delta }] : [];
  return { edits, shifted, stretched };
}

export interface SpreadStats {
  plan: SpreadPlan;
  compClipsShifted: number;
  compClipsStretched: number;
  /** the tracks it was planned for with no labels, or ones of older words */
  labelNotes?: string[];
}

/** A spread's two tracks, by speaker, and the sequence they are both on. */
function spreadTracks(project: ResolvedProject, first: string, second: string): { a: ResolvedTrack; b: ResolvedTrack; seqs: ResolvedSequence[] } | Refusal {
  const a = speakerTrack(project, first), b = speakerTrack(project, second);
  if ("reason" in a) return a;
  if ("reason" in b) return b;
  const seqs = project.sequences.filter((s) => s.tracks.includes(a) && s.tracks.includes(b));
  if (seqs.length === 0) return { reason: `no sequence contains both ${first} and ${second}` };
  // The two silences are the only ones put in: a third speaker would stay, and be early from there on.
  const third = seqs.flatMap((s) => s.tracks).find((t) => t !== a && t !== b);
  return third ? { reason: `the sequence has more than two tracks, and "${third.scene.name}" would no longer be in step` } : { a, b, seqs };
}
const speakerTrack = (project: ResolvedProject, name: string) => resolveTrack(project, trackByName(asTrackName(name.toLowerCase())));

/**
 * Build the Edit[] for an ALREADY-COMPUTED plan — the second half of computeSpreadEdits,
 * without the planning.
 *
 * Split out because REDO of a spread has to re-apply the recorded plan verbatim rather
 * than re-derive it: re-planning against the reverted document could anchor to different
 * phrase edges and yield a different `d`, so "redo" would silently not be the edit that
 * was undone. It also needs no labels, which a re-plan would.
 */
export function spreadEditsFromPlan(project: ResolvedProject, plan: SpreadPlan): { edits: Edit[]; stats: SpreadStats } | { reason: string } {
  const on = spreadTracks(project, plan.first, plan.second);
  if ("reason" in on) return { reason: `spread: ${on.reason}` };
  const { a, b, seqs } = on;
  const seqIds = new Set(seqs.map((s) => s.mediaRef.id));

  const edits: Edit[] = [
    // scene inserts — the ripple at the track level is by construction
    buildTrackInsertSilenceEdit(project, { track: trackById(b.mediaRef.id), atSeq: plan.pSecond, duration: plan.d }),
    buildTrackInsertSilenceEdit(project, { track: trackById(a.mediaRef.id), atSeq: plan.pFirst, duration: plan.d }),
  ];

  const stretch = stretchCompReferencesEdits(project, seqIds, plan.pFirst, plan.d);
  edits.push(...stretch.edits);

  for (const seq of seqs) {
    edits.push({ type: "adjustSequenceDuration", sequenceMediaRefId: seq.mediaRef.id, at: plan.pFirst, deltaSeconds: plan.d });
    edits.push({ type: "rebuildSequenceAlignment", sequenceMediaRefId: seq.mediaRef.id });
  }

  return { edits, stats: { plan, compClipsShifted: stretch.shifted, compClipsStretched: stretch.stretched } };
}

/** Build the full spread Edit[] — apply as ONE batch (one commit, one undo). */
export function computeSpreadEdits(project: ResolvedProject, spec: SpreadSpec): { edits: Edit[]; stats: SpreadStats } {
  const planner = spreadPlanner(project, spec.labelsDir, spec.labelsOf);
  const plan = planner.plan(spec);
  const r = spreadEditsFromPlan(project, plan);
  if ("reason" in r) throw new Error(r.reason);
  const labelNotes = planner.notes();
  return { edits: r.edits, stats: { ...r.stats, ...(labelNotes.length ? { labelNotes } : {}) } };
}

/** The provenance a spread records so it can be reverted later — the plan's two
 *  insert points + the injected duration + the two speakers. Stored on the action
 *  log entry (never the inverse edits themselves: those are recomputed against the
 *  LIVE doc at revert time, so a doc that drifted greys cleanly instead of
 *  applying a stale inverse — the revert.ts contract). */
export interface SpreadRecord {
  first: string;
  second: string;
  /** SEQUENCE-clock insert points at spread time (pFirst > pSecond). Used only as
   *  the fallback locator when `spacerIds` is absent — these positions drift under
   *  any later length-changing edit (another spread, a composition change). */
  pFirst: SeqT;
  pSecond: SeqT;
  /** The silence injected on each track (the operation's cost). */
  d: number;
  /** The two injected spacer taus, captured post-apply. The PRIMARY locator: a
   *  track-level identity nothing downstream of the tracks (comp/sequence edits,
   *  other spreads elsewhere) can move, so the revert derives the CURRENT insert
   *  position from the spacer itself and stays correct however the doc drifted. */
  spacerIds?: { first: string; second: string };
}

/** The gain:0 spacer tau id at sequence point `atSeq` on `trackName`'s scene, or
 *  null if there's no spacer there. Called post-apply on a fresh spread to capture
 *  the two injected spacers for a drift-proof revert (see SpreadRecord.spacerIds). */
function spacerIdAtSeq(project: ResolvedProject, trackName: string, atSeq: SeqT): string | null {
  const track = speakerTrack(project, trackName);
  if ("reason" in track) return null;
  const { taus } = track.scene.timeline.superTau;
  const starts = trackTauStarts(taus); // each clip's start on the sequence clock
  const at = taus[starts.findIndex((pos) => Math.abs(atSeq - pos) <= 1e-3)] as TrackTau | undefined;
  return at && isSpacer(at.audioSegment) ? at.id : null;
}

/** Capture the two injected spacer taus of a just-applied spread (both at their
 *  plan insert points), for the SpreadRecord. Null if either isn't findable. */
export function findSpreadSpacers(project: ResolvedProject, plan: SpreadPlan): { first: string; second: string } | null {
  const first = spacerIdAtSeq(project, plan.first, plan.pFirst);
  const second = spacerIdAtSeq(project, plan.second, plan.pSecond);
  return first && second ? { first, second } : null;
}

/** A live track spacer located by id: the track scene it is on, its CURRENT sequence
 *  position (the accumulated rendered time before it — the comp-stretch pivot), and
 *  its current duration. Null if the id is gone or no longer a gain:0 spacer. */
function locateTrackSpacer(project: ResolvedProject, tauId: string): { sceneId: string; seqPos: SeqT; duration: number } | null {
  const at = clipAt(project, tauId);
  if ("reason" in at || at.addr.on !== "track" || !isSpacer(at.tau.audioSegment)) return null;
  return { sceneId: at.addr.id, seqPos: trackTauStarts(at.taus.map(asTrackTau))[at.index], duration: at.tau.audioSegment?.duration ?? 0 };
}

/** Invert a recorded spread against the LIVE project: pull the two injected
 *  silences back out (remove-silence at each track's insert point), un-renumber the
 *  comp references (the same `stretchCompReferencesEdits` with a negated delta, at
 *  the SAME pFirst — the shifted clips are still ≥ pFirst, so −d lands them back),
 *  shrink the cached sequence duration, and re-run the standard cascade. Returns
 *  `{ reason }` when either injected silence is no longer there to remove (a later
 *  edit consumed it) — the caller greys the revert and falls back to global undo.
 *
 *  Round-trips with `computeSpreadEdits` on an untouched doc (spread-revert.test.ts):
 *  scene lengths, sequence duration, and every comp offset return to their pre-spread
 *  values, and the doc passes deep validation. */
export function computeSpreadRevertEdits(project: ResolvedProject, rec: SpreadRecord): { edits: Edit[] } | { reason: string } {
  return rec.spacerIds ? revertBySpacerIds(project, rec, rec.spacerIds) : revertByPosition(project, rec);
}

/** Sequence-clock anchor for a spread's History jump: the LIVE position of the first
 *  injected spacer (drift-proof — every later length change is already baked into it),
 *  or the recorded `pSecond` when no spacer id was captured (older rows) or it's been
 *  consumed. This is what lets a spread History row jump to where the crosstalk now
 *  sits regardless of the row's format or how far the sequence has drifted since. */
export function spreadSeqPos(project: ResolvedProject, rec: SpreadRecord): SeqT | null {
  if (rec.spacerIds) {
    const f = locateTrackSpacer(project, rec.spacerIds.first);
    if (f) return f.seqPos;
  }
  return rec.pSecond ?? rec.pFirst ?? null;
}

/** The drift-proof path: locate both injected spacers by their track-level id and
 *  derive the comp-stretch pivot (`pFirst`) from the FIRST spacer's current sequence
 *  position. Because that position is read live, every intervening length change —
 *  composition edits, other spreads — is already baked into it, so the inverse lands
 *  correctly however far the sequence clock has moved since the spread. */
function revertBySpacerIds(project: ResolvedProject, rec: SpreadRecord, ids: { first: string; second: string }): { edits: Edit[] } | { reason: string } {
  const f = locateTrackSpacer(project, ids.first);
  const s = locateTrackSpacer(project, ids.second);
  if (!f || !s) return { reason: "the spread's inserted silence is gone (a later edit consumed it) — use undo" };
  if (f.duration < rec.d - 1e-3 || s.duration < rec.d - 1e-3) return { reason: "the inserted silence was shortened by a later edit — use undo" };

  // by the spacers' own track scenes, not their recordings: a sequence over the same recordings
  // (lib/sequence-twins.ts) holds the same raw refs but not these spacers
  const seqs = project.sequences.filter(
    (sq) => sq.tracks.some((t) => t.scene.id === f.sceneId) && sq.tracks.some((t) => t.scene.id === s.sceneId),
  );
  if (seqs.length === 0) return { reason: `spread revert: no sequence contains both ${rec.first} and ${rec.second} — use undo` };
  const seqIds = new Set(seqs.map((sq) => sq.mediaRef.id));

  // Drop the spacer entirely (its audio neighbours are source-contiguous — the insert
  // split one clip around it) or shrink it by d if the insert had stretched a pre-existing
  // silence; the trailing rebuild re-derives the merge.
  const pull = (tauId: string, have: number): Edit => {
    const left = have - rec.d;
    return {
      type: "replaceTau",
      tauId,
      newTaus: left < MIN_TRIM_DUR ? [] : [spacerSpec(left)],
    };
  };
  const edits: Edit[] = [pull(ids.second, s.duration), pull(ids.first, f.duration)];
  edits.push(...stretchCompReferencesEdits(project, seqIds, f.seqPos, -rec.d).edits);
  for (const seq of seqs) {
    edits.push({ type: "adjustSequenceDuration", sequenceMediaRefId: seq.mediaRef.id, at: f.seqPos, deltaSeconds: -rec.d });
    edits.push({ type: "rebuildSequenceAlignment", sequenceMediaRefId: seq.mediaRef.id });
  }
  return { edits };
}

/** Fallback for entries without captured spacer ids: locate by the recorded sequence
 *  positions. Correct only while those positions still hold (no later length change
 *  before them) — greys otherwise. New spreads always carry spacerIds and take the
 *  path above; this covers any SpreadRecord built without capture. */
function revertByPosition(project: ResolvedProject, rec: SpreadRecord): { edits: Edit[] } | { reason: string } {
  const on = spreadTracks(project, rec.first, rec.second);
  if ("reason" in on) return { reason: `spread revert: ${on.reason} — use undo` };
  const { a, b, seqs } = on;

  const second = buildTrackRemoveSilenceEdit(project, { track: trackById(b.mediaRef.id), atSeq: rec.pSecond, duration: rec.d });
  if ("reason" in second) return second;
  const first = buildTrackRemoveSilenceEdit(project, { track: trackById(a.mediaRef.id), atSeq: rec.pFirst, duration: rec.d });
  if ("reason" in first) return first;

  const seqIds = new Set(seqs.map((s) => s.mediaRef.id));

  const edits: Edit[] = [second.edit, first.edit];
  edits.push(...stretchCompReferencesEdits(project, seqIds, rec.pFirst, -rec.d).edits);
  for (const seq of seqs) {
    edits.push({ type: "adjustSequenceDuration", sequenceMediaRefId: seq.mediaRef.id, at: rec.pFirst, deltaSeconds: -rec.d });
    edits.push({ type: "rebuildSequenceAlignment", sequenceMediaRefId: seq.mediaRef.id });
  }
  return { edits };
}
