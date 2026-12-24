/**
 * lint/pauses.ts — where a composition falls silent, and where it plays on with no words, with each stretch
 * of time in one of the two.
 *
 *   in      a composition, how loud each recording is, the recordings' words
 *   out     the silence trim's plan, each pause with how long the clip there goes without words, for
 *           `tau-silence`; the wordless stretches that are not silent, for `tau-suspect-gap`
 *   owns    what counts as a wordless stretch, and which of the two a stretch is
 *   not     how a silence is found or cut (lib/audio/silence-plan.ts), what a row says
 */
import { asComp, asRef, playedLen, type CompT, type PlayDur } from "../clock-types.js";
import { clipOut, renderedDuration } from "../coordinate-clock.js";
import { planSilence, buildWordTimingMap, type SilenceItem } from "../audio/silence-plan.js";
import { clampedEnd } from "../load-heals.js";
import { spanLookup } from "../span-index.js";
import type { AlignmentWord } from "../types.js";
import type { CompView, HeardClip } from "./comp-view.js";
import type { LintInputs } from "./inputs.js";

const MIN_GAP_SEC: PlayDur = 2.0;
/** Longer between two words is a natural silence of the conversation, not an edit's doing. Not after a clip's
 *  LAST word: a pause ends in a word, and a clip that plays on this long after its last one is one whose end
 *  was read off a bad word (alignment-word-overlong). That word is repaired by the next save, and from then
 *  on the gap is the only sign of it. */
const MAX_GAP_SEC: PlayDur = 15.0;
/** A longer clip is a recording laid in whole, whose own pauses are not an edit's. */
const MAX_TAU_SEC: PlayDur = 60.0;
/** This much of a wordless stretch silent makes it a pause. */
const SILENT_SHARE = 0.5;

type Span = [start: CompT, end: CompT];
/** A stretch of one clip that no word covers. */
export interface Wordless {
  clip: HeardClip;
  /** all of it */
  size: PlayDur;
  /** how much of it is silent */
  silent: PlayDur;
  /** its longest piece that is not in a silence the trim would cut */
  sounding: Span;
  /** what of the whole clip no word covers */
  uncovered: PlayDur;
}
export interface Pauses {
  /** What the trim would cut; `wordless`: the stretch without words that the pause makes up, where there is
   *  one long enough to ask about. */
  silences: { item: SilenceItem; wordless?: PlayDur }[];
  /** At most one a clip, the longest. */
  gaps: Wordless[];
}

/** The words under a span of one recording, by index: a clip's cost is its own words, not the recording's. */
function wordsUnder(alignment: AlignmentWord[]): (start: number, end: number) => AlignmentWord[] {
  const range = spanLookup(alignment, (w) => w.startTime, clampedEnd);
  return (start, end) => {
    const [from, to] = range(start, end);
    return alignment.slice(from, to).filter((w) => w.startTime < end && clampedEnd(w) > start);
  };
}

/** The stretches of [start, end] of a recording that no word covers. `tail`: from the last word to the end. */
function uncoveredSpans(words: AlignmentWord[], start: number, end: number): { a: number; b: number; tail?: true }[] {
  if (words.length === 0) return [{ a: start, b: end }];
  return [
    { a: start, b: words[0].startTime },
    ...words.slice(1).map((w, i) => ({ a: clampedEnd(words[i]), b: w.startTime })),
    { a: clampedEnd(words[words.length - 1]), b: end, tail: true as const },
  ].filter((g) => g.b > g.a);
}

/** What of `span` is in none of `cuts`, which are in order. */
function outside([start, end]: Span, cuts: readonly Span[]): Span[] {
  const out: Span[] = [];
  let at = start;
  for (const [a, b] of cuts) {
    if (a > at) out.push([at, a]);
    if (b > at) at = b;
  }
  if (end > at) out.push([at, end]);
  return out;
}
const length = ([a, b]: Span): number => b - a;

const kept = new WeakMap<CompView, Pauses | null>(); // one run's two rules ask of the same view

/** A composition's pauses; null where the audio of a clip is not at hand, whose clip would read as silent. */
export function pausesOf({ mix, project, refById }: LintInputs<"mix" | "project">, view: CompView): Pauses | null {
  let p = kept.get(view);
  if (p === undefined) kept.set(view, (p = work(view)));
  return p;

  function work({ taus, heard }: CompView): Pauses | null {
    if (taus.some((t) => t.audioSegment?.mediaRefId && !mix.has(t.audioSegment.mediaRefId))) return null;
    const { items } = planSilence(taus, mix, buildWordTimingMap(project));
    const lookups = new Map<string, ReturnType<typeof wordsUnder>>();
    const gaps: Wordless[] = [], wordless = new Map<SilenceItem, PlayDur>();
    for (const clip of heard) {
      const { a: seg, start } = clip;
      if (renderedDuration(seg) > MAX_TAU_SEC) continue;
      const alignment = refById.get(seg.mediaRefId)?.voiceover?.metadata?.alignment;
      if (!alignment) continue;
      let wordsIn = lookups.get(seg.mediaRefId);
      if (!wordsIn) lookups.set(seg.mediaRefId, (wordsIn = wordsUnder(alignment)));
      const spans = uncoveredSpans(wordsIn(seg.offset, seg.offset + seg.duration), seg.offset, seg.offset + seg.duration);
      const uncovered = playedLen(spans.reduce((s, g) => s + g.b - g.a, 0), seg.speed);
      let widest: Wordless | undefined;
      for (const { a, b, tail } of spans) {
        const size = playedLen(b - a, seg.speed);
        if (size < MIN_GAP_SEC || (size > MAX_GAP_SEC && !tail)) continue;
        const span: Span = [clipOut(seg, start, asRef(a)), clipOut(seg, start, asRef(b))];
        const cuts = items.filter((i) => i.region.start < span[1] && i.region.end > span[0]);
        const pieces = outside(span, cuts.map((i): Span => [asComp(i.region.start), asComp(i.region.end)]));
        const silent = length(span) - pieces.reduce((s, x) => s + length(x), 0);
        if (silent >= SILENT_SHARE * length(span)) for (const i of cuts) wordless.set(i, Math.max(size, wordless.get(i) ?? 0));
        else if (!widest || size > widest.size) widest = { clip, size, silent, sounding: pieces.reduce((x, y) => (length(y) > length(x) ? y : x)), uncovered };
      }
      if (widest) gaps.push(widest);
    }
    return { silences: items.map((item) => ({ item, ...(wordless.has(item) ? { wordless: wordless.get(item) } : {}) })), gaps };
  }
}
