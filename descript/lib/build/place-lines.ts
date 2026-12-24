/**
 * place-lines.ts — give every line of a draft its place on the tape.
 *
 * In: the draft's segments, the speakers' routes and words. Out: one `LineOutcome` per speech segment.
 * The one way in: the build, `pull`, `apply`, `check` and `pins` all call it. It finds each line's copies
 * (find-copies.ts), has one chosen for every line at once (choose-places.ts), and puts what the sequence
 * gave to another speaker in the gap it was said in (gap-bridge.ts).
 *
 * Knows nothing of the passes that come after (they read the outcomes), or of clips.
 */

import { isQuote, isUnlabelled, speakerKey, type ScriptSegment } from "../script.js";
import { asAudioTime, type SpeakerRoute } from "../types.js";
import { formatTime } from "../utils.js";
import { copyByMeaning, type FindPassages } from "./by-meaning.js";
import { choosePlaces, type Asked, type Chosen } from "./choose-places.js";
import { matchText } from "./draft-model.js";
import { copiesOf, wordCount, type LineCopy } from "./find-copies.js";
import { bridgeFragments } from "./gap-bridge.js";
import { HIGH_CONFIDENCE, judgedUnsaid, placedAt, type LineOutcome, type Outcomes } from "./line-outcome.js";
import type { RouteWords, SpeakerRoutes } from "./route-words.js";
import { whyUnplaced, type Unplaced } from "./unplaced.js";

/** s — two copies this near one `{@t}`, in two recordings, are both the one it names. */
const SAME_TIME = 0.02;

/** A line that is looked for: what the chooser is asked, and where it was looked for. */
interface Line extends Asked<LineCopy> {
  seg: ScriptSegment;
  who: string;
  routes: readonly SpeakerRoute[];
}

export async function placeLines(
  segments: readonly ScriptSegment[],
  routes: SpeakerRoutes,
  words: RouteWords,
  opts: {
    skipNarration?: boolean;
    /** Where each line's result is said (default: the console). */
    say?: (line: string) => void;
    /** The LLM tier: asked of a line the words alone do not place. */
    findPassages?: FindPassages;
  } = {},
): Promise<Outcomes> {
  const say = opts.say ?? console.log;
  const speech = segments.filter((s) => s.type === "speech");
  // Narration not recorded yet would be found in the same speaker's interview.
  const asked = linesOf(speech.filter((s) => !(opts.skipNarration && isUnlabelled(s))), routes, words);
  let chosen = choosePlaces(asked);
  const unsaid = new Map<Line, Unplaced>();
  if (opts.findPassages) {
    await askByMeaning(opts.findPassages, asked, chosen, words, unsaid);
    chosen = choosePlaces(asked);
  }

  const by = new Map(asked.map((line, i) => [line.seg, { line, c: chosen[i] }]));
  const outcomes = new Map<ScriptSegment, LineOutcome>();
  for (const seg of speech) {
    const route = routes.get(speakerKey(seg))?.at(0), at = by.get(seg);
    if (!route) outcomes.set(seg, { kind: "unplaced", why: { kind: "no-mapping" } });
    else if (!at) outcomes.set(seg, { kind: "script", route });
    else outcomes.set(seg, outcomeOf(at.line, at.c, unsaid.get(at.line)));
    say(described(seg, outcomes.get(seg)));
    const tie = at && namesTwo(at.line, at.c);
    if (tie) say(`   [TIE]     ${seg.speaker ?? "narrator"}: "${seg.text.substring(0, 60)}" is said at ${formatTime(tie.start)} in two of its speaker's recordings, and its {@t} names either: "${tie.route.sequenceName}" is taken`);
  }
  return bridgeFragments(speech, outcomes, words, say);
}

/** Each line with its copies. */
function linesOf(speech: readonly ScriptSegment[], routes: SpeakerRoutes, words: RouteWords): Line[] {
  const lines: Line[] = [];
  for (let i = 0; i < speech.length; ) {
    const pieces = [speech[i++]];
    while (pieces[pieces.length - 1].continuesAsParagraph && i < speech.length) pieces.push(speech[i++]);
    const who = speakerKey(pieces[0]);
    const found = inOneRecording(pieces.map((seg) => (routes.get(who) ?? []).map((route) => ({ route, copies: copiesOf(matchText(seg), route, words) }))));
    pieces.forEach((seg, k) => lines.push({
      seg,
      who,
      ...(seg.anchor === undefined ? {} : { pin: seg.anchor }),
      follows: k > 0,
      words: wordCount(matchText(seg)),
      routes: found[k].map((f) => f.route),
      copies: found[k].flatMap((f) => f.copies),
    }));
  }
  return lines;
}

type InRecording = { route: SpeakerRoute; copies: LineCopy[] };
/** By piece of one line, by recording: only the recordings that say the most of its pieces, word for word if any does. */
function inOneRecording(pieces: InRecording[][]): InRecording[][] {
  if (pieces[0].length < 2) return pieces;
  for (const says of [(c: LineCopy) => !c.loose, (c: LineCopy) => !c.onlyNear]) {
    const count = pieces[0].map((_, r) => pieces.filter((p) => p[r].copies.some(says)).length);
    const most = Math.max(...count);
    if (most > 0) return pieces.map((p) => p.filter((_, r) => count[r] === most));
  }
  return pieces;
}

/** The copies a model finds for the lines the words do not place: those said nowhere, and those said nearly so in
 *  several places with none near. `unsaid` gets why a line has none. */
async function askByMeaning(find: FindPassages, lines: readonly Line[], chosen: readonly Chosen<LineCopy>[], words: RouteWords, unsaid: Map<Line, Unplaced>): Promise<void> {
  const last = new Map<string, number>(); // where each recording was left
  for (const [i, line] of lines.entries()) {
    const { place, why } = chosen[i];
    if (place) last.set(place.ref, place.end);
    if (place && !place.dropped && !(why === "nothing-near" && place.loose)) continue;
    const found: LineCopy[] = [];
    for (const route of line.routes) {
      const after = last.get(route.mediaRefId);
      const said = await copyByMeaning(find, matchText(line.seg), route, words, after === undefined ? undefined : asAudioTime(after));
      if ("copy" in said) found.push(said.copy);
      else if (!unsaid.has(line)) unsaid.set(line, said.why);
    }
    if (found.length) line.copies = found;
  }
}

function outcomeOf({ routes: [route] }: Line, { place, why, others, run }: Chosen<LineCopy>, unsaid: Unplaced | undefined): LineOutcome {
  if (!place) return { kind: "unplaced", why: unsaid ?? { kind: "not-found" }, route };
  if (place.dropped) return { kind: "unplaced", why: { kind: "under", at: place.start }, route: place.route };
  const guess = why === "nothing-near" && [place, ...others].map((c) => c.start).sort((a, b) => a - b);
  return { ...placedAt(place.match, why === "pin" ? "time-anchor" : place.path, place.route), ...(guess ? { guess } : {}), ...(run ? { takes: run.map(({ start, end }) => ({ start, end })) } : {}) };
}

/** The copy a `{@t}` was given, when one in another recording is at the same time. */
function namesTwo({ pin }: Line, { place, why, others }: Chosen<LineCopy>): LineCopy | undefined {
  if (pin === undefined || why !== "pin" || !place) return undefined;
  const off = (c: LineCopy) => Math.abs(c.start - pin);
  return others.some((c) => c.ref !== place.ref && off(c) - off(place) < SAME_TIME) ? place : undefined;
}

const previewOf = (seg: ScriptSegment): string => seg.text.substring(0, 60) + (seg.text.length > 60 ? "..." : "");

/** The line's row in the build's log. The way it was found is at the end, so `grep "[HIGH]"` works and LLM use can be counted. */
function described(seg: ScriptSegment, o: LineOutcome | undefined): string {
  const who = isQuote(seg) ? seg.speaker : "narrator";
  if (o?.kind === "script") return `   [SCRIPT] ---       narrator: "${previewOf(seg)}" (narration → script clip)`;
  if (o?.kind === "unplaced") return `   ${judgedUnsaid(o.why) ? "[SCRIPT] ---      " : "[MISS] ---        "} ${who}: "${previewOf(seg)}" (${whyUnplaced(o.why)})`;
  if (o?.kind !== "placed") return "";
  const { match, path, guess } = o;
  return `   [${guess ? "GUESS" : match.confidence >= HIGH_CONFIDENCE ? "HIGH" : "LOW "}] ${formatTime(match.startTime)}-${formatTime(match.endTime)} ${who}: "${previewOf(seg)}"  (${match.confidence.toFixed(3)} · ${path})`;
}
