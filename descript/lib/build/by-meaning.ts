/**
 * by-meaning.ts — a copy of a line that paraphrases the tape, as a model finds it. Only with `--llm-match`.
 *
 * In: the seam to the model (`FindPassages`), a line, its route and words. Out: the passages the model
 * names, found in the words, as one copy (find-copies.ts). `prewarmPassages` asks about every line at
 * once, before any is placed; the answers land in the tier's cache.
 */

import { isUnlabelled, speakerKey, type ScriptSegment } from "../script.js";
import { asConfidence, asSpeakerAlignment, matchEnd, type AudioTime, type MatchResult, type SpeakerRoute } from "../types.js";
import { matchText } from "./draft-model.js";
import type { LineCopy } from "./find-copies.js";
import { clampPassageToDraft, computeGapBreaks, passageToTimestamps } from "./match-quote.js";
import type { RouteWords, SpeakerRoutes } from "./route-words.js";
import type { Unplaced } from "./unplaced.js";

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

/** A match under this is no match. */
const LOW_CONFIDENCE = 0.4;

/** The compositions' text of the recording when there is any (it has no retakes, and no times), else its words. */
function windowOf(route: SpeakerRoute, words: RouteWords): TranscriptWindow {
  if (!route.speakerId && route.compositionText !== undefined) return { transcript: route.compositionText, gapBreaks: undefined };
  const own = words.of(route);
  return { transcript: own.map((w) => w.word).join(" "), gapBreaks: computeGapBreaks(own) };
}

/** Where the model says the line is, or why nowhere. `after`: of a passage said more than once, the one nearest this time. */
export async function copyByMeaning(find: FindPassages, text: string, route: SpeakerRoute, words: RouteWords, after?: AudioTime): Promise<{ copy: LineCopy } | { why: Unplaced }> {
  const said = await find(text, windowOf(route, words));
  if (said.passages === null) return { why: { kind: said.reason } };
  // The model may go on past the line's own end when the next words feel like the same utterance. The
  // first passage's head and the last one's tail are the line's; those between have no edge to hold to.
  const passages = [...said.passages];
  for (const i of new Set([0, passages.length - 1])) if (passages[i] !== undefined) passages[i] = clampPassageToDraft(text, passages[i]);
  const results: MatchResult[] = [];
  for (const passage of passages) {
    const r = passageToTimestamps(passage, asSpeakerAlignment(words.of(route)), after, words.occupied(route));
    if (r) results.push(r);
    else console.log(`   [V2-WARN] Could not locate passage in alignment: "${passage.substring(0, 60)}..."`);
  }
  if (results.length === 0) return { why: { kind: "unlocatable" } };
  results.sort((a, b) => a.startTime - b.startTime);
  const confidence = asConfidence(Math.max(...results.map((r) => r.confidence)));
  if (confidence < LOW_CONFIDENCE) return { why: { kind: "low-confidence", confidence } };
  const match: MatchResult = {
    startTime: results[0].startTime,
    endTime: results[0].endTime,
    confidence,
    llmSegments: results.map((r) => ({ startTime: r.startTime, endTime: r.endTime })),
  };
  return { copy: { ref: route.mediaRefId, start: match.startTime, end: matchEnd(match), match, path: "llm", route } };
}

const CONCURRENCY = 5;

export async function prewarmPassages(
  find: FindPassages,
  lines: readonly ScriptSegment[],
  routes: SpeakerRoutes,
  words: RouteWords,
  opts: { skipNarration?: boolean } = {},
): Promise<void> {
  const tasks: { seg: ScriptSegment; speaker: string; route: SpeakerRoute }[] = [];
  for (const seg of lines) {
    if (isUnlabelled(seg) && opts.skipNarration) continue;
    if (seg.anchor !== undefined) continue; // a `{@t}` places it, or nothing near does and it is asked about then
    const speaker = speakerKey(seg);
    for (const route of routes.get(speaker) ?? []) tasks.push({ seg, speaker, route });
  }

  let completed = 0;
  const ask = async ({ seg, speaker, route }: (typeof tasks)[number]) => {
    await find(matchText(seg), windowOf(route, words));
    completed++;
    const preview = seg.text.substring(0, 40) + (seg.text.length > 40 ? "..." : "");
    console.log(`   [pre-warm ${completed}/${tasks.length}] ${speaker}: "${preview}"`);
  };
  const queue = tasks.values();
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    for (const task of queue) await ask(task);
  }));
}
