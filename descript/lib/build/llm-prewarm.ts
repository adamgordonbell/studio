/**
 * llm-prewarm.ts — ask the LLM tier about every line at once, before the lines are placed in order.
 *
 * In: the seam (`FindPassages`), the draft's lines, the routes and their words. Out: nothing; the
 * answers land in the tier's cache, and `llmExtract` finds them there. So the question asked here
 * has to be, to the letter, the one `llmExtract` asks. Only run with `--llm-match`.
 */

import { isUnlabelled, speakerKey, type ScriptSegment } from "../script.js";
import type { SpeakerRoute } from "../types.js";
import { matchText } from "./draft-model.js";
import type { FindPassages } from "./match-cascade.js";
import { computeGapBreaks } from "./match-quote.js";
import type { SpeakerRoutes } from "./line-recording.js";
import type { RouteWords } from "./route-words.js";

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
    if (seg.anchor !== undefined) continue; // anchored lines place on Step 0; LLM only if that fails
    const speaker = speakerKey(seg);
    // each of the speaker's recordings: which one the line is in is told as the lines are placed
    for (const route of routes.get(speaker) ?? []) tasks.push({ seg, speaker, route });
  }

  let completed = 0;
  const ask = async ({ seg, speaker, route }: (typeof tasks)[number]) => {
    const compositionText = route.speakerId ? undefined : route.compositionText;
    const own = words.of(route);
    await find(matchText(seg), {
      transcript: compositionText ?? own.map((w) => w.word).join(" "),
      gapBreaks: compositionText ? undefined : computeGapBreaks(own),
    });
    completed++;
    const preview = seg.text.substring(0, 40) + (seg.text.length > 40 ? "..." : "");
    console.log(`   [pre-warm ${completed}/${tasks.length}] ${speaker}: "${preview}"`);
  };
  const queue = tasks.values();
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    for (const task of queue) await ask(task);
  }));
}
