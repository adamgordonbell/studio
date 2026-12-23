/**
 * closest-take.ts — the pieces of a `... `-split draft line come from the takes closest together.
 *
 * A draft line split on ` ... ` is matched piece by piece, each piece on its own, the first
 * occurrence after the previous match winning (Tier 0, next-line). A short piece can then land on
 * an earlier instance of its words: "But ... this is all the possible states" took a "But" 25 s
 * before the "But this is all…" on the tape (episode 122, draft7, 7:14), so the clip played a
 * stray "But" from another sentence.
 *
 * So, after matching, each line of two or more matched pieces chooses its takes again, together:
 *
 * - **Candidates.** Every occurrence of a piece's exact words (normalized, said in one run by the
 *   piece's speaker) inside the line's window: after the previous line's match, before the next
 *   line's (a side is dropped when that neighbour is out of order with the line itself — a
 *   callback, a section reset; a line in another recording is passed over), and within `CLOSEST_REACH_SECONDS` of the line's own per-piece
 *   matches. The cascade (Step 0 → Tier 0 → Tier 2a → LLM) still decides whether and how a piece
 *   matches at all; this pass only re-chooses AMONG verbatim occurrences. So a piece the cascade
 *   could only place fuzzily (confidence < 1) or through the LLM, a `{@t}`-pinned piece, and one
 *   whose words aren't in the window keep the match they have — one candidate, a fixed point and
 *   an anchor. reconcileOverlaps runs after, on the chosen takes.
 * - **Cost.** Pieces stay in draft order (each starts after the previous one ends). A junction
 *   (end of piece i → start of piece i+1) costs √gap, plus `CROSS_SPEAKER_PENALTY` when another
 *   speaker talks in it. The cost is concave on purpose: with linear cost, any middle piece placed
 *   between two fixed ones costs the same (the gaps sum to the same span); √ makes one long jump
 *   and a run said together cheaper than two half-jumps, so a piece goes to the take said in one
 *   run with its neighbour — the old contiguous-take rule is the special case gap ≈ 0.
 * - **Choice.** Viterbi over pieces × candidates: the cheapest ordered path; ties go to the
 *   earliest candidate. Deterministic; the result is the line's sourcing (it is never compared
 *   with, or reverted to, the per-piece matches).
 * - **Guards.** A line needs an anchor — a piece that is pinned, kept as matched, has one
 *   candidate in the window, or is at least `ANCHOR_MIN_WORDS` words. A line of short common
 *   pieces ("But ... the") with none, or a piece with more than `MAX_CANDIDATES` occurrences, is
 *   too ambiguous to choose: it keeps its per-piece matches and is reported, asking for a longer
 *   piece or a `{@t}` pin. Equally cheap paths, a chosen piece more than
 *   `FAR_FROM_ANCHOR_SECONDS` from every anchor, and a line whose fixed pieces can't be put in
 *   order are reported too.
 *
 * `chooseClosestTakes` is pure: it returns the moves and the warnings. `moveToClosestTakes` applies
 * them to the build's outcomes and prints them.
 */

import type { RefT } from "../clock-types.js";
import type { AlignmentWord, MatchResult, SpeakerRoute } from "../types.js";
import { asConfidence, matchEnd } from "../types.js";
import { isQuote, type ScriptSegment } from "../script.js";
import { matchOf as placedMatch, placedAt, routeOf, type Outcomes } from "./line-outcome.js";
import type { RouteWords } from "./route-words.js";
import { matchText } from "./draft-model.js";
import { hasInternalGap, keysOf, normalizeWord, type GapOccupancy } from "./match-quote.js";
import { formatTime, formatTimeHundredths } from "../utils.js";

/** How far (s) from the line's own per-piece matches a candidate may be — Tier 0's reach. */
export const CLOSEST_REACH_SECONDS = 60;
/** Junction cost of another speaker talking between two pieces: what a 4 s gap costs (√4). */
export const CROSS_SPEAKER_PENALTY = 2;
/** A piece this long fixes the line's position even with several candidates. */
export const ANCHOR_MIN_WORDS = 4;
/** More occurrences than this in the window and the piece's words say nothing about where it is. */
export const MAX_CANDIDATES = 40;
/**
 * A chosen non-anchor piece further than this (s) from every anchor piece is reported. Pieces of
 * one line are one stretch of talk: said in a run they sit < 1 s apart, and a skip over an
 * interjection or an aside is seconds to a couple of dozen. Past 20 s a short piece's words are
 * more likely another sentence's than this line's.
 */
export const FAR_FROM_ANCHOR_SECONDS = 20;

const EPS = 0.02;
const COST_EPS = 1e-9;

export type ClosestMove = { seg: ScriptSegment; from: MatchResult; to: MatchResult };

export type ClosestWarning = {
  kind: "ambiguous" | "tie" | "far" | "no-path";
  /** The line's pieces (draft order). */
  line: ScriptSegment[];
  /** The piece the warning is about, when it is about one. */
  seg?: ScriptSegment;
  message: string;
};

export type ClosestResult = { moves: ClosestMove[]; warnings: ClosestWarning[] };

/**
 * Every occurrence of `passage`'s words, whole words and in one run (the cascade's contiguity
 * rule, `hasInternalGap`), starting at or after `lo` and ending by `hi`.
 */
export function exactOccurrences(
  passage: string,
  corpus: readonly AlignmentWord<RefT>[],
  lo: number,
  hi: number,
  gapOccupied?: GapOccupancy,
): MatchResult[] {
  const p = passage.split(/\s+/).map(normalizeWord).filter(Boolean);
  const n = p.length;
  if (n === 0 || corpus.length === 0) return [];
  const norm = keysOf(corpus);
  let a = 0, b = corpus.length;
  while (a < b) {
    const mid = (a + b) >> 1;
    if (corpus[mid].startTime < lo - EPS) a = mid + 1;
    else b = mid;
  }
  const out: MatchResult[] = [];
  for (let k = a; k + n <= corpus.length && corpus[k].startTime < hi; k++) {
    let same = true;
    for (let i = 0; i < n && same; i++) same = norm[k + i] === p[i];
    if (!same) continue;
    if (corpus[k + n - 1].endTime > hi + EPS) break;
    if (hasInternalGap(corpus, k, k + n - 1, gapOccupied)) continue;
    out.push({
      startTime: corpus[k].startTime,
      endTime: corpus[k + n - 1].endTime,
      confidence: asConfidence(1),
    });
  }
  return out;
}

const same = (a: MatchResult, b: MatchResult) =>
  Math.abs(a.startTime - b.startTime) < 0.001 && Math.abs(a.endTime - b.endTime) < 0.001;
const preview = (seg: ScriptSegment) => {
  const t = seg.text.replace(/\s+/g, " ");
  return t.length > 50 ? t.slice(0, 50) + "…" : t;
};

/**
 * The lines (runs of segments joined by `continuesAsParagraph`, i.e. the pieces of one
 * ellipsis-split draft line) whose pieces should move to the closest takes. Quotes only (a
 * narration line keeps its retake rule). Left to right, so a line's window starts after the
 * previous line's chosen takes.
 */
export function chooseClosestTakes(
  segments: readonly ScriptSegment[],
  opts: {
    matchOf: (seg: ScriptSegment) => MatchResult | null | undefined;
    /** The recording a segment's match is in: only a neighbour in the line's own bounds its window. */
    recordingOf?: (seg: ScriptSegment) => string | undefined;
    corpusOf: (seg: ScriptSegment) => readonly AlignmentWord<RefT>[] | undefined;
    /** Any speaker's words — the cascade's in-run contiguity rule for one candidate. */
    gapOccupied?: (seg: ScriptSegment) => GapOccupancy | undefined;
    /** Other speakers' words than `seg`'s — the junction penalty. */
    otherSpeakerOccupied?: (seg: ScriptSegment) => GapOccupancy | undefined;
  },
): ClosestResult {
  const moved = new Map<ScriptSegment, MatchResult>();
  const matchOf = (seg: ScriptSegment) => moved.get(seg) ?? opts.matchOf(seg) ?? null;
  const moves: ClosestMove[] = [];
  const warnings: ClosestWarning[] = [];

  for (let s = 0; s < segments.length; ) {
    let e = s;
    while (e < segments.length - 1 && segments[e].continuesAsParagraph) e++;
    const line = segments.slice(s, e + 1);
    const start = s;
    s = e + 1;
    if (line.length < 2) continue;
    const speaker = line[0].speaker?.toLowerCase();
    if (!speaker || line.some((p) => p.type !== "speech" || p.speaker?.toLowerCase() !== speaker)) continue;
    const placed = line.flatMap((p) => {
      const m = matchOf(p);
      return m ? [{ p, m }] : [];
    });
    const pieces = placed.map((x) => x.p);
    if (pieces.length < 2) continue;
    const corpus = opts.corpusOf(pieces[0]);
    if (!corpus) continue;

    // window: the neighbours' matches when they are in order with the line, and the reach
    const own = placed.map((x) => x.m);
    const lineLo = Math.min(...own.map((m) => m.startTime));
    const lineHi = Math.max(...own.map(matchEnd));
    let lo = lineLo - CLOSEST_REACH_SECONDS;
    let hi = lineHi + CLOSEST_REACH_SECONDS;
    const recording = opts.recordingOf?.(pieces[0]);
    const matchHere = (seg: ScriptSegment) => (opts.recordingOf?.(seg) === recording ? matchOf(seg) : null);
    for (let j = start - 1; j >= 0; j--) {
      const m = matchHere(segments[j]);
      if (!m) continue;
      if (matchEnd(m) <= lineLo + EPS) lo = Math.max(lo, matchEnd(m) - EPS);
      break;
    }
    for (let j = e + 1; j < segments.length; j++) {
      const m = matchHere(segments[j]);
      if (!m) continue;
      if (m.startTime >= lineHi - EPS) hi = Math.min(hi, m.startTime + EPS);
      break;
    }

    // candidates per piece; anchors
    const cands: MatchResult[][] = [];
    const anchor: boolean[] = [];
    let tooMany: ScriptSegment | undefined;
    for (const { p, m } of placed) {
      const words = matchText(p).split(/\s+/).filter(Boolean).length;
      // the cascade's fixed points: a pin, an LLM match, a fuzzy one (its words aren't verbatim)
      const fixed = p.anchor !== undefined || m.llmSegments !== undefined || m.confidence < 1;
      let c = fixed ? [] : exactOccurrences(matchText(p), corpus, lo, hi, opts.gapOccupied?.(p));
      const kept = c.length === 0;
      if (kept) c = [m];
      if (c.length > MAX_CANDIDATES) tooMany ??= p;
      cands.push(c);
      anchor.push(kept || c.length === 1 || words >= ANCHOR_MIN_WORDS);
    }
    if (tooMany || !anchor.some(Boolean)) {
      warnings.push({
        kind: "ambiguous",
        line,
        seg: tooMany,
        message: tooMany
          ? `"${preview(tooMany)}" occurs ${cands[pieces.indexOf(tooMany)].length} times near the line — per-piece matches kept; lengthen the piece or pin it with {@t}`
          : `no piece long or unique enough to anchor "${preview(line[0])}" — per-piece matches kept; lengthen a piece or pin one with {@t}`,
      });
      continue;
    }

    // Viterbi: cost[i][c], best predecessor, number of optimal paths
    const occ = opts.otherSpeakerOccupied?.(pieces[0]);
    const junction = (a: MatchResult, b: MatchResult): number => {
      const gap = b.startTime - matchEnd(a);
      if (gap < -EPS) return Infinity;
      return Math.sqrt(Math.max(0, gap)) + (gap > 0.05 && occ?.(matchEnd(a), b.startTime) ? CROSS_SPEAKER_PENALTY : 0);
    };
    const cost: number[][] = [cands[0].map(() => 0)];
    const back: number[][] = [cands[0].map(() => -1)];
    const ways: number[][] = [cands[0].map(() => 1)];
    for (let i = 1; i < pieces.length; i++) {
      cost.push([]);
      back.push([]);
      ways.push([]);
      for (const c of cands[i]) {
        let best = Infinity, arg = -1, n = 0;
        cands[i - 1].forEach((pc, k) => {
          const v = cost[i - 1][k] + junction(pc, c);
          if (!Number.isFinite(v)) return;
          if (v < best - COST_EPS) {
            best = v;
            arg = k;
            n = ways[i - 1][k];
          } else if (Math.abs(v - best) <= COST_EPS) n += ways[i - 1][k]; // tie: keep the earlier
        });
        cost[i].push(best);
        back[i].push(arg);
        ways[i].push(n);
      }
    }
    const last = pieces.length - 1;
    let end = -1, total = Infinity, nWays = 0;
    cost[last].forEach((v, k) => {
      if (!Number.isFinite(v)) return;
      if (v < total - COST_EPS) {
        total = v;
        end = k;
        nWays = ways[last][k];
      } else if (Math.abs(v - total) <= COST_EPS) nWays += ways[last][k];
    });
    if (end < 0) {
      warnings.push({
        kind: "no-path",
        line,
        message: `the pieces of "${preview(line[0])}" can't be put in draft order — per-piece matches kept`,
      });
      continue;
    }
    const pick: MatchResult[] = new Array(pieces.length);
    for (let i = last, k = end; i >= 0; k = back[i][k], i--) pick[i] = cands[i][k];

    if (nWays > 1) {
      warnings.push({
        kind: "tie",
        line,
        message: `${nWays} equally close sets of takes for "${preview(line[0])}" — took the earliest; pin a piece with {@t} to choose`,
      });
    }
    const anchors = pick.filter((_, i) => anchor[i]);
    placed.forEach(({ p, m: from }, i) => {
      const to = pick[i];
      if (!anchor[i]) {
        const d = Math.min(
          ...anchors.map((a) => Math.max(0, a.startTime - to.endTime, to.startTime - matchEnd(a))),
        );
        if (d > FAR_FROM_ANCHOR_SECONDS) {
          warnings.push({
            kind: "far",
            line,
            seg: p,
            message: `"${preview(p)}" at ${formatTimeHundredths(to.startTime)} is ${d.toFixed(1)} s from the line's anchor piece(s)`,
          });
        }
      }
      if (same(from, to)) return;
      moved.set(p, to);
      moves.push({ seg: p, from, to });
    });
  }
  return { moves, warnings };
}

/**
 * Re-choose the takes of every split line among the build's outcomes. A narration line is not
 * re-chosen, but its match still bounds the window of the lines around it.
 */
export function moveToClosestTakes(
  lines: readonly ScriptSegment[],
  outcomes: Outcomes,
  words: RouteWords,
  say: (line: string) => void = console.log,
): { outcomes: Outcomes; warnings: ClosestWarning[] } {
  /** `ask` of the line's own route, when it is a quote with one. */
  const ofRoute = <T>(ask: (route: SpeakerRoute) => T) => (seg: ScriptSegment): T | undefined => {
    const route = isQuote(seg) ? routeOf(outcomes.get(seg)) : undefined;
    return route && ask(route);
  };
  const { moves, warnings } = chooseClosestTakes(lines, {
    matchOf: (seg) => placedMatch(outcomes.get(seg)),
    recordingOf: (seg) => routeOf(outcomes.get(seg))?.mediaRefId,
    corpusOf: ofRoute(words.of),
    gapOccupied: ofRoute(words.occupied),
    otherSpeakerOccupied: ofRoute(words.occupiedByOthers),
  });
  const moved = new Map(outcomes);
  for (const mv of moves) {
    say(
      `   [CLOSEST] ${formatTime(mv.to.startTime)}-${formatTime(mv.to.endTime)} ${mv.seg.speaker}: "${mv.seg.text.substring(0, 60)}" ` +
        `(closest take to the line's other pieces; was ${formatTime(mv.from.startTime)}-${formatTime(mv.from.endTime)})`,
    );
    const at = outcomes.get(mv.seg);
    if (at?.kind === "placed") moved.set(mv.seg, placedAt(mv.to, at.path, at.route));
  }
  for (const w of warnings) say(`   [CLOSEST-${w.kind.toUpperCase()}] ${w.line[0].speaker}: ${w.message}`);
  return { outcomes: moved, warnings };
}
