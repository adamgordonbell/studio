/**
 * match-cascade.ts — Strategy × Scope × Step[] primitives for the matcher.
 *
 * The module factors the matcher along three orthogonal axes so
 * adding/removing/reordering a Step is a one-line `TODAY_CASCADE` edit:
 *
 *   1. Strategy — how text decides if it matches: (query, slice, ctx) → StrategyResult
 *   2. Scope    — what slice of alignment the strategy sees: (ctx, query) → AlignmentWord[] | null
 *   3. Iteration policy — order of (strategy × scope) cells; today: linear Step[]
 *
 * `locateOne(query, ctx, cascade)` walks `cascade` in order, asks each Step's
 * Scope for a slice, runs the Strategy on the slice, and returns the first
 * match that passes any `acceptIf` predicate. If every step falls through,
 * the most recent strategy-reported `NonMatchReason` (if any) is returned.
 *
 * See `descript/docs/match-pipeline.md` for the runtime reference and
 * `match-pipeline-design-axes.md` for the lens behind the factoring.
 */

import type { RefT } from "../clock-types.js";
import type {
  AlignmentWord,
  AudioTime,
  MatchResult,
  Passage,
  SpeakerAlignment,
  SpeakerId,
} from "../types.js";
import { asSpeakerAlignment, asConfidence } from "../types.js";
import {
  clampPassageToDraft,
  computeGapBreaks,
  findExactSubstring,
  findUniqueSubstringMatch,
  passageToTimestamps,
  NEXT_LINE_WINDOW_SECONDS,
  NEXT_LINE_FUZZY_THRESHOLD,
  type GapOccupancy,
  type MatchPath,
} from "./match-quote.js";
import { compactRuns, extraWordPlaces, fuzzyPlaces, PLACE_MIN_WORDS } from "./near-verbatim.js";

/**
 * Everything *about the segment being matched* — text + neighborhood + hints.
 *
 * Built once per segment iteration. Strategies receive a snapshot and never
 * mutate it.
 */
export interface MatchQuery {
  /** Draft segment text, with leading "... " continuation marker stripped. */
  text: string;
  /** Speaker for this segment ("narrator" for unattributed lines). */
  speakerId?: SpeakerId;
  /** Audio-time hint for ambiguous (multi-occurrence) passages — last match end. */
  preferredTime?: AudioTime;
  /**
   * Draft `{@t}` anchor: the source time of the take this line should come from.
   * Scopes the time-anchor Step to a window around it; absent → that Step is skipped.
   */
  anchor?: AudioTime;
}

/**
 * Everything *about the surroundings* of the current match — alignments,
 * precomputed lookups, document state.
 *
 * **Invariant: ctx is a read-only snapshot.** Strategies must not mutate it.
 * Non-match telemetry flows through the Strategy *return value*
 * (`StrategyResult.kind === "no-match"` with optional reason), not callbacks.
 */
export interface MatchContext {
  /** Alignment available to this segment (already filtered by speaker if applicable). */
  alignment: SpeakerAlignment;
  /** Words by speaker, looked up before `alignment`. The build leaves it unset: `alignment` is
   *  already the route's own words. The cascade tests drive several speakers through one map. */
  alignmentBySpeaker?: Map<SpeakerId, AlignmentWord<RefT>[]>;
  /** Most recent match end-time, for forward-window scopes (Tier 0 / next-line). */
  priorEnd?: AudioTime;
  /** Cleaned transcript text from non-blocked composition taus, when comps exist. */
  compositionText?: string;
  /**
   * Combined-timeline occupancy probe (all speakers). When present, an intra-
   * match gap is fatal only if OCCUPIED (other speaker's words inside) or
   * empty beyond MAX_UNOCCUPIED_GAP_SECONDS — lets matches span crosstalk-gate
   * mutes. Absent → legacy any-gap-fatal behavior.
   */
  gapOccupied?: GapOccupancy;
}

/**
 * Why a Strategy returned `no-match` — telemetry routed back to the
 * orchestrator. Not a member of `MatchPath`.
 *
 * - `embedding-none` / `llm-none`: judged-not-in-audio (orchestrator emits
 *   `[SCRIPT]` and creates a script clip).
 * - `miss`: passages located but couldn't be placed in alignment (orchestrator
 *   emits `[MISS]`).
 * - `ambiguous`: the line fits more than one place (`at`). No later step may choose one, except a
 *   Step that reads for meaning (`settlesTies`).
 */
export type NonMatchReason = "embedding-none" | "llm-none" | "miss" | "ambiguous";

/**
 * What a Strategy returns. Discriminated so non-match telemetry travels
 * through the return value (not via mutation of MatchContext).
 *
 * - `matched`: at least one MatchResult; sorted by confidence descending.
 *   Today's strategies return at most one result; multi-result returns are
 *   reserved for future use (Viterbi DP, parallel-pick-best).
 * - `no-match`: nothing returned. Strategies that have a structured reason
 *   (LLM judged not-in-audio, located-but-unplaceable) include it; otherwise
 *   `reason` is omitted.
 */
export type StrategyResult =
  | { kind: "matched"; results: readonly MatchResult[] }
  | { kind: "no-match"; reason?: NonMatchReason; at?: readonly Passage[] };

/**
 * A match Strategy is a (query, slice, ctx) → StrategyResult function plus
 * a name. Strategies are pure: no I/O dependent on outer state, no mutation
 * of inputs. They may call cached LLM/embedding APIs.
 *
 * The `ctx` arg is the same MatchContext the Scope read; strategies that need
 * `compositionText` (alternative search transcript) read it from there.
 * Strategies that don't need ctx can ignore the parameter.
 */
export interface Strategy {
  readonly name: string;
  match(query: MatchQuery, slice: AlignmentWord<RefT>[], ctx: MatchContext): Promise<StrategyResult>;
}

/**
 * A Scope is (ctx, query) → AlignmentWord[] | null. `null` means "scope
 * unavailable for this query" (e.g. forward-window scope when no priorEnd
 * is set). The orchestrator skips both `null` and empty-array slices.
 */
export interface Scope {
  readonly name: string;
  slice(ctx: MatchContext, query: MatchQuery): AlignmentWord<RefT>[] | null;
}

/**
 * A cascade entry — one (strategy × scope) cell with optional acceptance
 * threshold and a static `path` tag attached on success.
 */
export interface Step {
  readonly strategy: Strategy;
  readonly scope: Scope;
  /** Optional confidence/quality predicate. If false, fall through to next Step. */
  readonly acceptIf?: (r: MatchResult, query: MatchQuery, slice: readonly AlignmentWord<RefT>[]) => boolean;
  /** Still runs after an earlier step found the line in more than one place. */
  readonly settlesTies?: boolean;
  /** MatchPath tag attached to the chosen MatchResult on success. */
  readonly path: MatchPath;
}

/** What a line is looked for in: a speaker's words as text. */
export interface TranscriptWindow {
  transcript: string;
  /** Word indices (into the transcript's whitespace tokens) followed by a jump in time: the words
   *  either side read as one sentence but were not said together (`computeGapBreaks`). */
  gapBreaks?: ReadonlySet<number>;
}

/** The passages of the transcript that say a line, verbatim and in order, or why there are none. */
export type FoundPassages =
  | { passages: string[] }
  | { passages: null; reason: "embedding-none" | "llm-none" };

/**
 * Finds a draft line in a transcript by meaning. The one way out of the matcher to a model:
 * `findPassagesByLlm` (llm-match.ts) is the real one, a test passes its own.
 */
export type FindPassages = (draftText: string, window: TranscriptWindow) => Promise<FoundPassages>;

/** Outcome of `locateOne`. */
export type LocateOneResult =
  | { kind: "matched"; match: MatchResult; path: MatchPath }
  | { kind: "no-match"; reason?: NonMatchReason; at?: readonly Passage[] };

/**
 * Walk the cascade in order. For each step:
 *   1. ask its Scope for a slice; skip on null or empty
 *   2. run its Strategy on the slice
 *   3. accept the first match whose `acceptIf` (if any) passes
 *
 * On a match, returns `{ kind: "matched", match, path }`. Otherwise returns
 * `{ kind: "no-match", reason? }`, where `reason` is the most recent
 * strategy-reported NonMatchReason (last-write-wins across the cascade, but for
 * `ambiguous`, which stands: the words are there, twice).
 */
export async function locateOne(
  query: MatchQuery,
  ctx: MatchContext,
  cascade: readonly Step[],
): Promise<LocateOneResult> {
  let last: { reason?: NonMatchReason; at?: readonly Passage[] } = {};

  for (const step of cascade) {
    if (last.reason === "ambiguous" && !step.settlesTies) continue;
    const slice = step.scope.slice(ctx, query);
    if (!slice || slice.length === 0) continue;

    const out = await step.strategy.match(query, slice, ctx);
    if (out.kind === "no-match") {
      if (out.reason && last.reason !== "ambiguous") last = { reason: out.reason, at: out.at };
      continue;
    }
    if (out.results.length === 0) continue; // defensive — kind="matched" should imply non-empty

    const top = out.results[0];
    if (step.acceptIf && !step.acceptIf(top, query, slice)) continue;

    return { kind: "matched", match: top, path: step.path };
  }
  return { kind: "no-match", ...last };
}

// ─── Counterfactual / debug variant ─────────────────────────────────────────

/** Per-Step record produced by `locateOneWithTrace`. */
export interface StepTrace {
  readonly path: MatchPath;
  readonly scopeName: string;
  readonly strategyName: string;
  /** Did the Scope return a non-empty slice? (Step is otherwise skipped.) */
  readonly scopeAvailable: boolean;
  /** Number of words in the slice; 0 when scope unavailable. */
  readonly sliceSize: number;
  /** What the Strategy returned. `no-match` when scope was unavailable. */
  readonly result: StrategyResult;
  /** True iff `result.kind === "matched"` AND `acceptIf` (if any) passes. */
  readonly wouldAccept: boolean;
}

/** Trace produced by `locateOneWithTrace`. */
export interface LocateOneTrace {
  readonly steps: readonly StepTrace[];
  /** Index of the first Step whose `wouldAccept` is true; null if none. */
  readonly winnerIdx: number | null;
  /** Same value `locateOne` would return for the same inputs. */
  readonly result: LocateOneResult;
}

/**
 * Counterfactual variant of `locateOne`: runs *every* Step regardless of
 * earlier wins, records a per-Step trace, and returns the same first-wins
 * `LocateOneResult` along with the trace.
 *
 * Use only behind a debug flag. Cost: every Step's strategy runs for every
 * segment instead of short-circuiting. Cached strategies (LLM, embedding)
 * are still cheap on repeat runs; first-time runs against an un-cached LLM
 * step will hit the API once per segment.
 */
export async function locateOneWithTrace(
  query: MatchQuery,
  ctx: MatchContext,
  cascade: readonly Step[],
): Promise<LocateOneTrace> {
  const steps: StepTrace[] = [];
  let winnerIdx: number | null = null;
  let last: { reason?: NonMatchReason; at?: readonly Passage[] } = {};

  for (let i = 0; i < cascade.length; i++) {
    const step = cascade[i];
    const slice = step.scope.slice(ctx, query);
    const scopeAvailable = !!slice && slice.length > 0;
    const tied = last.reason === "ambiguous" && !step.settlesTies;

    let stepResult: StrategyResult;
    let wouldAccept = false;

    if (!scopeAvailable) {
      stepResult = { kind: "no-match" };
    } else {
      stepResult = await step.strategy.match(query, slice, ctx);
      if (stepResult.kind === "matched" && stepResult.results.length > 0) {
        wouldAccept = !step.acceptIf || step.acceptIf(stepResult.results[0], query, slice);
      } else if (stepResult.kind === "no-match" && stepResult.reason && last.reason !== "ambiguous") {
        last = { reason: stepResult.reason, at: stepResult.at };
      }
    }

    steps.push({
      path: step.path,
      scopeName: step.scope.name,
      strategyName: step.strategy.name,
      scopeAvailable,
      sliceSize: slice?.length ?? 0,
      result: stepResult,
      wouldAccept,
    });

    if (winnerIdx === null && wouldAccept && !tied) winnerIdx = i;
  }

  let result: LocateOneResult;
  if (winnerIdx !== null) {
    const winner = steps[winnerIdx];
    // wouldAccept guarantees matched + non-empty results
    const top = (winner.result as { kind: "matched"; results: readonly MatchResult[] }).results[0];
    result = { kind: "matched", match: top, path: winner.path };
  } else {
    result = { kind: "no-match", ...last };
  }

  return { steps, winnerIdx, result };
}

// ─── alignmentBySpeaker precompute ──────────────────────────────────────────

/**
 * Each speaker's words out of a set of routes: what `routeAlignment` (route-words.ts) asks
 * for one route, and the map `MatchContext.alignmentBySpeaker` carries.
 *
 * For each route with a `speakerId`, filter its alignment to that speaker's
 * words. Routes without `speakerId` (single-speaker / narrator) don't enter
 * the map; those callers fall through to `ctx.alignment`.
 *
 * **First-wins semantics:** if multiple routes share a `speakerId` (one voice
 * in two recordings), only the first route's words are stored, and a lookup by
 * speakerId gives them to the later route too. So the build never makes one map
 * of all its routes: it calls `routeAlignment` for each.
 *
 * **`oneSpeaker`** (`--one-speaker`): a solo recording. Diarization can still tag
 * stray words as a phantom second speaker (29 of 5,934 words in one solo video), and filtering
 * would drop them, so a verbatim line containing one can't place. Each route
 * keeps its whole alignment instead.
 */
export function buildAlignmentBySpeaker(
  routes: Iterable<{ speakerId?: SpeakerId; alignment: AlignmentWord<RefT>[] }>,
  opts?: { oneSpeaker?: boolean },
): Map<SpeakerId, AlignmentWord<RefT>[]> {
  const map = new Map<SpeakerId, AlignmentWord<RefT>[]>();
  for (const route of routes) {
    if (!route.speakerId) continue;
    if (map.has(route.speakerId)) continue;
    map.set(
      route.speakerId,
      opts?.oneSpeaker
        ? route.alignment
        : route.alignment.filter((w) => w.speaker?.speakerId === route.speakerId),
    );
  }
  return map;
}

// ─── Scopes ─────────────────────────────────────────────────────────────────

/**
 * Tier 0 scope — speaker-filtered alignment, sliced to `[priorEnd, priorEnd + 60s]`.
 * Returns null when priorEnd is unset (e.g. very first segment in a section).
 */
export const forwardFromPriorEnd: Scope = {
  name: "forward-from-prior-end",
  slice(ctx, query) {
    const { priorEnd } = ctx;
    if (priorEnd === undefined) return null;
    const base =
      (query.speakerId && ctx.alignmentBySpeaker?.get(query.speakerId)) ?? ctx.alignment;
    const windowEnd = priorEnd + NEXT_LINE_WINDOW_SECONDS;
    const out = base.filter((w) => w.startTime >= priorEnd && w.startTime < windowEnd);
    return out.length === 0 ? null : out;
  },
};

/**
 * Step 0 scope — speaker-filtered alignment inside `[anchor - W, anchor + W]`.
 * Null when the line carries no anchor, so unanchored drafts never see this Step.
 * The window only has to contain the take; the strategy picks the occurrence
 * nearest the anchor, so a loose anchor is fine (a verbatim solo script: 104/104 identical
 * takes placed at ±300 s).
 */
export const ANCHOR_WINDOW_SECONDS = 120;
export const anchoredWindow: Scope = {
  name: "anchored-window",
  slice(ctx, query) {
    if (query.anchor === undefined) return null;
    const base =
      (query.speakerId && ctx.alignmentBySpeaker?.get(query.speakerId)) ?? ctx.alignment;
    const lo = query.anchor - ANCHOR_WINDOW_SECONDS, hi = query.anchor + ANCHOR_WINDOW_SECONDS;
    const out = base.filter((w) => w.startTime >= lo && w.startTime < hi);
    return out.length === 0 ? null : out;
  },
};

/**
 * Tier 2 scope — speaker-filtered alignment via the precomputed map. Falls
 * back to `ctx.alignment` for routes without a speakerId (single-speaker /
 * narrator).
 */
export const speakerFiltered: Scope = {
  name: "speaker-filtered",
  slice(ctx, query) {
    const out =
      (query.speakerId && ctx.alignmentBySpeaker?.get(query.speakerId)) ?? ctx.alignment;
    return out.length === 0 ? null : out;
  },
};

// ─── Strategies ─────────────────────────────────────────────────────────────

/**
 * Tier 0 strategy — `passageToTimestamps` on the forward-window slice.
 * Exact substring (confidence 1.0) → Smith-Waterman fuzzy fallback (≥0.5).
 *
 * Does NOT pass `preferredTime` to `passageToTimestamps`: the slice is
 * already constrained to `[priorEnd, priorEnd + 60s]`, and within that
 * window the legacy behavior was first-occurrence wins. Adding preferredTime
 * here would make `findExactSubstring` pick closest-to-time which differs
 * from first-occurrence whenever multiple verbatim occurrences exist in the
 * 60s window.
 */
export function fuzzySubstring(): Strategy {
  return {
    name: "fuzzy-substring",
    async match(query, slice, ctx) {
      const result = passageToTimestamps(query.text, asSpeakerAlignment(slice), undefined, ctx.gapOccupied);
      return result ? { kind: "matched", results: [result] } : { kind: "no-match" };
    },
  };
}

/**
 * Step 0 strategy — `passageToTimestamps` with the anchor as preferredTime: of
 * several verbatim occurrences in the window, the one NEAREST the anchor wins
 * (first-occurrence got 24/50 later-take lines right at ±30 s; nearest got 50/50).
 */
export function nearestToAnchor(): Strategy {
  return {
    name: "nearest-to-anchor",
    async match(query, slice, ctx) {
      const result = passageToTimestamps(query.text, asSpeakerAlignment(slice), query.anchor, ctx.gapOccupied);
      return result ? { kind: "matched", results: [result] } : { kind: "no-match" };
    },
  };
}

/**
 * Build the transcript string a text-search strategy will scan. Prefers
 * `ctx.compositionText` (cleaned-of-retakes composition text) when set;
 * otherwise reconstructs from the alignment slice.
 */
function searchTranscript(slice: AlignmentWord<RefT>[], ctx: MatchContext): string {
  return ctx.compositionText ?? slice.map((w) => w.word).join(" ");
}

/**
 * Tier 2a — globally-unique verbatim substring inside the speaker-filtered
 * transcript. Catches pull-quotes a human copied verbatim. The compositions' text first, which has no
 * retakes in it; then the recording's words, for a line two compositions have, or whose text in them
 * was edited.
 */
export function uniqueSubstring(): Strategy {
  return {
    name: "unique-substring",
    async match(query, slice, ctx) {
      const own = slice.map((w) => w.word).join(" ");
      for (const transcript of new Set([ctx.compositionText ?? own, own])) {
        const passage = findUniqueSubstringMatch(query.text, transcript);
        // the slice's own words are found exactly, or (across a real-time gap) not at all
        const result = passage === null ? null : findExactSubstring(passage, slice, query.preferredTime, ctx.gapOccupied);
        if (result) return { kind: "matched", results: [result] };
      }
      return { kind: "no-match" };
    },
  };
}

/** What a search that must not choose returns: its one place, or that there are several. */
function onlyPlace(places: readonly MatchResult[]): StrategyResult {
  if (places.length === 0) return { kind: "no-match" };
  if (places.length > 1) return { kind: "no-match", reason: "ambiguous", at: places };
  return { kind: "matched", results: places };
}

/** Every draft word on tape in order, with a few extra tape words among them, in one place. */
export function extraTapeWords(): Strategy {
  return {
    name: "extra-tape-words",
    async match(query, slice, ctx) {
      return onlyPlace(extraWordPlaces(query.text, slice, ctx.gapOccupied));
    },
  };
}

/** Tier 0's fuzzy search and gate with no window, and no second place that passes the gate. */
export function fuzzyAnywhere(): Strategy {
  return {
    name: "fuzzy-anywhere",
    async match(query, slice, ctx) {
      return onlyPlace(fuzzyPlaces(query.text, slice, (r) => nextLineGate(r, query, slice), ctx.gapOccupied));
    },
  };
}

/** The line's letters in one run of tape words, the word breaks aside, in one place. */
export function gluedWords(minWords = 1): Strategy {
  return {
    name: "glued-words",
    async match(query, slice, ctx) {
      if (query.text.split(/\s+/).filter(Boolean).length < minWords) return { kind: "no-match" };
      return onlyPlace(compactRuns(query.text, slice, ctx.gapOccupied));
    },
  };
}

/**
 * Tier 2c+d — what `find` says the line's passages are, located in the slice. `find` is the LLM
 * tier (embedding pre-filter and LLM in one call: the pre-filter's scores choose the transcript
 * the LLM reads), or a test's stand-in.
 */
export function llmExtract(find: FindPassages): Strategy {
  return {
    name: "llm-extract",
    async match(query, slice, ctx) {
      const transcript = searchTranscript(slice, ctx);
      // Gap breaks only apply when the transcript is the slice's own words
      // (indices line up 1:1); compositionText has no per-word times.
      const gapBreaks = ctx.compositionText ? undefined : computeGapBreaks(slice);
      const v2 = await find(query.text, { transcript, gapBreaks });
      if (v2.passages === null) {
        // Embedding pre-filter or LLM said "not in audio". The reason rides
        // out via the StrategyResult so the orchestrator emits [SCRIPT].
        return { kind: "no-match", reason: v2.reason };
      }
      // Clamp the outermost passages to the draft's own boundary words —
      // the LLM sometimes keeps transcribing past the draft's end when the
      // speaker's next words feel like the same utterance (a name
      // the speaker goes on to spell out). Head-clamp the first passage and tail-clamp the last;
      // middle passages are interior content with no draft boundary to anchor.
      const passages = [...v2.passages];
      if (passages.length > 0) {
        passages[0] = clampPassageToDraft(
          query.text,
          passages[0],
        );
        if (passages.length > 1) {
          const last = passages.length - 1;
          passages[last] = clampPassageToDraft(query.text, passages[last]);
        }
      }
      const results: MatchResult[] = [];
      for (const passage of passages) {
        const r = passageToTimestamps(passage, asSpeakerAlignment(slice), query.preferredTime, ctx.gapOccupied);
        if (r) results.push(r);
        else console.log(`   [V2-WARN] Could not locate passage in alignment: "${passage.substring(0, 60)}..."`);
      }
      if (results.length === 0) {
        // LLM returned passages but none could be located in the alignment.
        return { kind: "no-match", reason: "miss" };
      }

      // Multi-passage: pack into llmSegments on a single MatchResult —
      // the composition builder splits them into separate taus.
      results.sort((a, b) => a.startTime - b.startTime);
      const merged: MatchResult = {
        startTime: results[0].startTime,
        endTime: results[0].endTime,
        confidence: asConfidence(Math.max(...results.map((r) => r.confidence))),
        llmSegments: results.map((r) => ({ startTime: r.startTime, endTime: r.endTime })),
      };
      return { kind: "matched", results: [merged] };
    },
  };
}

// ─── Today's cascade ─────────────────────────────────────────────────────────

/**
 * Tier 0 coverage gate — a fuzzy-forward win must actually SPAN the draft
 * line. Smith-Waterman happily returns a high-confidence *local* alignment
 * (a suffix/fragment of the line), which used to win over a verbatim
 * unique-substring match of the full line — truncating up to 16s of intended
 * audio (observed: 7 disagreements, all next-line suffix wins; worst
 * Δstart −16.5s / 57 words lost). Count alignment words inside the matched
 * span; require them to cover most of the query's words. Denominator is
 * query words; mid-line cuts only INCREASE span words, so they can't fail
 * the gate.
 */
const NEXT_LINE_MIN_COVERAGE = 0.8;
function coversQuery(r: MatchResult, query: MatchQuery, slice: readonly AlignmentWord<RefT>[]): boolean {
  const queryWords = query.text.split(/\s+/).filter(Boolean).length;
  if (queryWords === 0) return true;
  const spanWords = slice.filter(
    (w) => w.startTime >= r.startTime - 0.01 && w.startTime < r.endTime + 0.01,
  ).length;
  return spanWords >= NEXT_LINE_MIN_COVERAGE * queryWords;
}

/** What a fuzzy match has to pass wherever one is accepted: the score, and spanning the line. */
function nextLineGate(r: MatchResult, query: MatchQuery, slice: readonly AlignmentWord<RefT>[]): boolean {
  return r.confidence >= NEXT_LINE_FUZZY_THRESHOLD && coversQuery(r, query, slice);
}

/**
 * The current cascade as data, cheapest and surest first. Every Step is free: words compared with
 * words. `cascadeWith` adds the LLM tier behind them.
 *
 * `--cascade-debug` says what each Step is worth. Two were deleted on its evidence (wide-context
 * and short-phrase, 2026-05): on every corpus another Step made each of their matches.
 */
export const TODAY_CASCADE: readonly Step[] = [
  // Step 0 — draft {@t} anchor: nearest occurrence in the anchor's window (skipped without one)
  {
    strategy: nearestToAnchor(),
    scope: anchoredWindow,
    acceptIf: nextLineGate,
    path: "time-anchor",
  },

  // Tier 0 — fuzzy substring on speaker-filtered, forward 60s from priorEnd
  {
    strategy: fuzzySubstring(),
    scope: forwardFromPriorEnd,
    acceptIf: nextLineGate,
    path: "next-line",
  },

  // Tier 2a — globally-unique verbatim substring
  { strategy: uniqueSubstring(), scope: speakerFiltered, path: "unique-substring" },

  // The tape has a few words the draft left out: one such place in the window, else in the recording
  { strategy: extraTapeWords(), scope: forwardFromPriorEnd, path: "extra-words" },
  { strategy: extraTapeWords(), scope: speakerFiltered, path: "extra-words" },

  // Tier 0's fuzzy match, anywhere in the recording
  { strategy: fuzzyAnywhere(), scope: speakerFiltered, path: "whole-recording" },

  // The transcriber joined or split words the draft writes the other way
  { strategy: gluedWords(), scope: forwardFromPriorEnd, path: "glued-words" },
  { strategy: gluedWords(PLACE_MIN_WORDS), scope: speakerFiltered, path: "glued-words" },
];

/** The free Steps, then `find` (Tier 2c+d) when there is one. */
export function cascadeWith(find?: FindPassages): readonly Step[] {
  if (!find) return TODAY_CASCADE;
  return [...TODAY_CASCADE, { strategy: llmExtract(find), scope: speakerFiltered, settlesTies: true, path: "llm" }];
}
