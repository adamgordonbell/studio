/**
 * place-lines.ts — run each draft line through the matcher's steps, in draft order.
 *
 * In: the draft's segments, the speakers' routes and words, the steps (match-cascade.ts). Out: one
 * `LineOutcome` per speech segment. What a line gets from the lines before it is one thing: where
 * its speaker's last placed line ended, which is where it is looked for first; a heading forgets it.
 *
 * Knows nothing of the passes that come after (they read the outcomes), or of clips.
 */

import type { RefT } from "../clock-types.js";
import { isNarration, isQuote, NARRATOR, speakerKey, type ScriptSegment } from "../script.js";
import { asAudioTime, matchEnd } from "../types.js";
import type { AlignmentWord, SpeakerRoute } from "../types.js";
import { formatTime } from "../utils.js";
import type { CascadeTrace } from "./cascade-debug.js";
import { matchText } from "./draft-model.js";
import { HIGH_CONFIDENCE, judgedUnsaid, placedAt, type LineOutcome, type Outcomes } from "./line-outcome.js";
import { locateOne, locateOneWithTrace, type LocateOneResult, type MatchContext, type MatchQuery, type Step } from "./match-cascade.js";
import { preferImmediateRetake } from "./match-quote.js";
import type { RouteWords } from "./route-words.js";
import { whyUnplaced, type Unplaced } from "./unplaced.js";

/** A match under this is no match. */
const LOW_CONFIDENCE = 0.4;

/** Why every step fell through. "miss" is the LLM tier's: it named words the alignment doesn't have. */
function unplacedFrom({ reason, at }: Extract<LocateOneResult, { kind: "no-match" }>): Unplaced {
  if (reason === undefined) return { kind: "not-found" };
  if (reason === "miss") return { kind: "unlocatable" };
  if (reason === "ambiguous") return { kind: "ambiguous", at: (at ?? []).map((p) => p.startTime) };
  return { kind: reason };
}

export async function placeLines(
  segments: readonly ScriptSegment[],
  routes: ReadonlyMap<string, SpeakerRoute>,
  words: RouteWords,
  cascade: readonly Step[],
  opts: {
    skipNarration?: boolean;
    /** Filled (when given) with every line's run through every step: `--cascade-debug`. */
    traces?: CascadeTrace[];
    /** Where each line's result is said (default: the console). */
    say?: (line: string) => void;
    /** Finds one line (default: `locateOne`). For a caller that places nearly the same draft many
     *  times over and keeps the answers. */
    locate?: typeof locateOne;
  } = {},
): Promise<Outcomes> {
  const say = opts.say ?? console.log;
  const outcomes = new Map<ScriptSegment, LineOutcome>();

  /** No audio for this line: it goes into the composition as text, and into the report with why. */
  const leaveUnplaced = (seg: ScriptSegment, route: SpeakerRoute | undefined, why: Unplaced) => {
    outcomes.set(seg, { kind: "unplaced", why, route });
    const tag = judgedUnsaid(why) ? "[SCRIPT] ---      " : "[MISS] ---        ";
    say(`   ${tag} ${seg.speaker || "narrator"}: "${previewOf(seg)}" (${whyUnplaced(why)})`);
  };

  /** Where each speaker's last placed line ended, since the last heading. */
  const minTimes = new Map<string, number>();
  /** Whether a `{@t}` placed the first piece of the line being read, and whether that line goes on. */
  let linePinned = false;
  let lineGoesOn = false;

  for (const seg of segments) {
    if (seg.type === "heading") {
      // A section is not held to the last one's place on the tape; the narration, one recording
      // read in order, still is.
      const savedNarratorTime = minTimes.get(NARRATOR);
      minTimes.clear();
      if (savedNarratorTime !== undefined) minTimes.set(NARRATOR, savedNarratorTime);
      continue;
    }
    if (seg.type !== "speech") continue;
    if (!lineGoesOn) linePinned = false;
    lineGoesOn = !!seg.continuesAsParagraph;

    const speaker = speakerKey(seg);
    const route = routes.get(speaker);
    if (!route) {
      leaveUnplaced(seg, undefined, { kind: "no-mapping" });
      continue;
    }

    // When --skip-narration is set, narration becomes script clips without matching.
    // Used when narration hasn't been recorded yet — matching would hit interview
    // takes from the same speaker.
    if (opts.skipNarration && isNarration(seg)) {
      outcomes.set(seg, { kind: "script", route });
      say(`   [SCRIPT] ---       narrator: "${previewOf(seg)}" (narration → script clip)`);
      continue;
    }

    const speakerWords = words.of(route);
    // Where the line is looked for first: after this speaker's last line. The first line of a
    // speaker goes by the latest line of anyone in the same recording.
    const inRecording = [...minTimes].filter(([s]) => routes.get(s)?.mediaRefId === route.mediaRefId);
    const latest = Math.max(...inRecording.map(([, end]) => end), -Infinity);
    const after = minTimes.get(speaker) ?? (Number.isFinite(latest) ? latest : undefined);
    const priorEnd = after === undefined ? undefined : asAudioTime(after);

    const query: MatchQuery = {
      text: matchText(seg),
      speakerId: route.speakerId,
      preferredTime: priorEnd,
      anchor: seg.anchor === undefined ? undefined : asAudioTime(seg.anchor),
    };
    const ctx: MatchContext = {
      alignment: speakerWords,
      priorEnd,
      compositionText: route.speakerId ? undefined : route.compositionText,
      gapOccupied: words.occupied(route),
    };

    let located: LocateOneResult;
    if (opts.traces) {
      const trace = await locateOneWithTrace(query, ctx, cascade);
      opts.traces.push({ trace, speaker, preview: previewOf(seg), alignment: speakerWords as AlignmentWord<RefT>[] });
      located = trace.result;
    } else {
      located = await (opts.locate ?? locateOne)(query, ctx, cascade);
    }
    if (located.kind !== "matched") {
      leaveUnplaced(seg, route, unplacedFrom(located));
      continue;
    }

    // Narration recorded with retakes: a line said twice back-to-back means the second one —
    // unless the line's {@t} picked the take (Step 0): it keeps that, and its later pieces follow on.
    linePinned ||= located.path === "time-anchor";
    const match = isQuote(seg)
      ? located.match
      : preferImmediateRetake(located.match, speakerWords as AlignmentWord<RefT>[], undefined, { hop: !linePinned, line: query.text });
    if (match !== located.match) {
      say(`   [RETAKE] narrator: later take at ${formatTime(match.startTime)} (was ${formatTime(located.match.startTime)})`);
    }
    if (match.confidence < LOW_CONFIDENCE) {
      leaveUnplaced(seg, route, { kind: "low-confidence", confidence: match.confidence });
      continue;
    }
    outcomes.set(seg, placedAt(match, located.path, route));
    minTimes.set(speaker, matchEnd(match));
    // Tier tag rides at the end so `grep "[HIGH]"` keeps working, but a
    // build can be audited for LLM spend without a --cascade-debug re-run.
    say(
      `   [${match.confidence >= HIGH_CONFIDENCE ? "HIGH" : "LOW "}] ${formatTime(match.startTime)}-${formatTime(match.endTime)} ` +
        `${isQuote(seg) ? seg.speaker : "narrator"}: "${previewOf(seg)}"  (${match.confidence.toFixed(3)} · ${located.path})`,
    );
  }
  return outcomes;
}

const previewOf = (seg: ScriptSegment): string => seg.text.substring(0, 60) + (seg.text.length > 60 ? "..." : "");
