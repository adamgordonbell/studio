/**
 * raw-clips.ts — the clips of one placed line, by the transcript's word times alone.
 *
 * In: a draft segment and where it was placed. Out: its clips in order, the words at each clip's
 * edges for the passes that follow, and the words the match asked for. An edge here is a word's time
 * less a small margin, never past the word next to it; the sound is not read. Knows nothing of the
 * lines around it: whether two clips play as one is merge-clips.ts, where a cut lands place-edges.ts.
 */

import { isQuote, type ScriptSegment } from "../script.js";
import type { TauSpec } from "../store/types.js";
import { passagesOf, type AlignmentWord } from "../types.js";
import type { SnapMeta } from "./clip-words.js";
import { CONTINUATION } from "./draft-model.js";
import type { Placed } from "./line-outcome.js";

/** s — the most of the pause before a clip's first word, or after its last, that it takes in. */
const PRE_ROLL = 0.12;
/** s — how far a word's marks may stand outside the match and still be in it. */
const EDGE_SLACK = 0.001;

export interface RawClip {
  spec: TauSpec;
  meta: SnapMeta;
}

/** Indices into the words of the match, both inclusive. */
type Run = { first: number; last: number };

export function rawClips(seg: ScriptSegment, { match, route }: Placed): { clips: RawClip[]; asked: AlignmentWord[] } {
  const { alignment, mediaRefId } = route;
  // A match can place one draft segment across disjoint source spans; its start and end are the
  // first one's only.
  const passages = passagesOf(match);
  const passageOf = (w: AlignmentWord): number =>
    passages.findIndex((p) => w.startTime >= p.startTime - EDGE_SLACK && w.endTime <= p.endTime + EDGE_SLACK);
  const words = alignment.filter((w) => passageOf(w) >= 0);

  if (words.length === 0) {
    // No word of the recording inside the match: the gap bridge's line, whose words the sequence
    // dropped, or a match on nothing (rare). It plays the match's own span, whose ends stand in for
    // the edges of its words: without them the merge would take the lines around it for a cut with
    // unspoken sound between, and the edge placement would take this line back out.
    const offset = Math.max(0, match.startTime - PRE_ROLL);
    const spec: TauSpec = { mediaRefId, offset, duration: match.endTime - offset, suppressAutoMerge: true };
    if (seg.continuesAsParagraph) spec.continuesAsParagraph = true;
    const meta: SnapMeta = {
      startWordOnset: match.startTime,
      prevWordEnd: alignment.filter((w) => w.endTime <= match.startTime + EDGE_SLACK).at(-1)?.endTime ?? null,
      endWordStart: match.startTime,
      endWordOffset: match.endTime,
      nextWordStart: alignment.find((w) => w.startTime >= match.endTime - EDGE_SLACK)?.startTime ?? null,
    };
    return { clips: [{ spec, meta }], asked: alignment.filter((w) => w.startTime >= offset && w.startTime < match.endTime) };
  }

  const runs = splitRuns(words, passageOf);
  const starts = runs.map(({ first }) => {
    const at = alignment.indexOf(words[first]);
    const gapBefore = at > 0 ? words[first].startTime - alignment[at - 1].endTime : words[first].startTime;
    return words[first].startTime - Math.min(PRE_ROLL, gapBefore);
  });

  const clips = runs.map((run, i): RawClip => {
    const first = words[run.first];
    const last = words[run.last];
    const isLastRun = i === runs.length - 1;
    const prevSrcWord = alignment[alignment.indexOf(first) - 1] ?? null;
    const nextSrcWord = alignment[alignment.indexOf(last) + 1] ?? null;
    // Internal split → end at the next run's start (lossless; the merge re-collapses it, or a real
    // pause turns it into a real cut). Final run — or a run ending its passage (extending to the
    // next run's start would play the skipped between-passage audio) → extend to just shy of the
    // next source word.
    let end: number;
    if (!isLastRun && passageOf(words[runs[i + 1].first]) === passageOf(last)) end = starts[i + 1];
    else end = nextSrcWord ? nextSrcWord.startTime - Math.min(PRE_ROLL, nextSrcWord.startTime - last.endTime) : last.endTime;

    const spec: TauSpec = { mediaRefId, offset: starts[i], duration: end - starts[i], suppressAutoMerge: true };
    // Ellipsis-split pieces (see splitOnEllipsis): pieces 2..N carry a leading "... " marker that
    // must reach the clip's text so the dump round-trip preserves the split. Pieces 1..N-1 carry
    // continuesAsParagraph so adjacent same-speaker clips render as one paragraph, as do the
    // intermediate runs of a length-split segment.
    if (i === 0 && isQuote(seg) && seg.text.startsWith(CONTINUATION)) spec.prependText = CONTINUATION;
    if (seg.continuesAsParagraph || !isLastRun) spec.continuesAsParagraph = true;
    return {
      spec,
      meta: {
        startSpeaker: first.speaker?.speakerId,
        startWordOnset: first.startTime,
        prevWordEnd: prevSrcWord ? prevSrcWord.endTime : null,
        endSpeaker: last.speaker?.speakerId,
        endWordStart: last.startTime,
        endWordOffset: last.endTime,
        nextWordStart: nextSrcWord ? nextSrcWord.startTime : null,
      },
    };
  });
  return { clips, asked: words };
}

/**
 * The runs of the match's words that are a clip each: split where its passages do — bridging that
 * would play the audio the match skipped — and then only when a clip would exceed MAX_TAU_LEN
 * (default 3 min), a safety cap: probing showed Descript doesn't flag clips by length up to 10 min,
 * and real quotes top out at ~31 s. A run over it splits at its *longest* internal silence. Splitting
 * at every gap over SPLIT_GAP stays available by that environment variable (default off).
 */
function splitRuns(words: readonly AlignmentWord[], passageOf: (w: AlignmentWord) => number): Run[] {
  const maxLength = process.env.MAX_TAU_LEN ? parseFloat(process.env.MAX_TAU_LEN) : 180;
  const splitGap = process.env.SPLIT_GAP ? parseFloat(process.env.SPLIT_GAP) : Infinity;
  const gapBefore = (i: number) => words[i].startTime - words[i - 1].endTime;

  const out: Run[] = [];
  const splitByLength = (a: number, b: number): void => {
    if (b <= a || words[b].endTime - words[a].startTime <= maxLength) {
      out.push({ first: a, last: b });
      return;
    }
    let widest = a + 1;
    for (let i = a + 2; i <= b; i++) if (gapBefore(i) > gapBefore(widest)) widest = i;
    splitByLength(a, widest - 1);
    splitByLength(widest, b);
  };

  let start = 0;
  for (let i = 1; i <= words.length; i++) {
    if (i < words.length && gapBefore(i) <= splitGap && passageOf(words[i]) === passageOf(words[i - 1])) continue;
    splitByLength(start, i - 1);
    start = i;
  }
  return out;
}
