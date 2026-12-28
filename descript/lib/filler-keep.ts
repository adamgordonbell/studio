/**
 * filler-keep.ts — which "like"s and "right"s are probably doing work, from the words around them.
 *
 *   in      the words a composition plays, in order, and one of them
 *   out     why it may be one to keep, or nothing. A hint for whoever reads the sentence, never a decision:
 *           "it's like chess" and "it was, like, huge" can only be told apart by reading
 *
 * An um or an uh carries no meaning, so with quiet before it, it may go with others, unread (`isUm`). A "hmm" or a "mm" is
 * an answer, or a quoted one, and is not offered (`isReaction`).
 */
import type { HeardWord } from "./plays.js";
import { HESITATIONS } from "./filler-detect.js";

const bare = (w: string): string => w.toLowerCase().replace(/[^a-z0-9'$%]/g, "");
const REACTIONS: ReadonlySet<string> = new Set(["hmm", "mm", "mhm"]);
/** Nothing but hmm, mm and their kind: an answer, or somebody quoted at one. */
export const isReaction = (text: string | undefined): boolean => {
  const said = (text ?? "").split(/\s+/).map(bare).filter(Boolean);
  return said.length > 0 && said.every((w) => REACTIONS.has(w));
};
/** Nothing but um, uh and their kind. */
export const isUm = (text: string | undefined): boolean => {
  const said = (text ?? "").split(/\s+/).map(bare).filter(Boolean);
  return said.length > 0 && said.every((w) => HESITATIONS.has(w) && !REACTIONS.has(w));
};

/** "he was like, no way": what comes before a quote */
const QUOTES = /^((i|you|he|she|we|they|who|everyone|everybody|people)('m|'re|'s)|am|is|are|was|were|be|being)$/;
const COMPARES = /^(it's|that's|this|looks?|looked|feels?|felt|sounds?|sounded|seems?|seemed|just|more|much|something|anything|nothing|things?|stuff)$/;
const NUMBER = /^([$]?\d.*|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|half|hundreds?|thousands?|millions?|billions?)$/;
const AMOUNT = /^(hundreds?|thousands?|millions?|billions?|dozens?|couple|half|few|percent|%|years?|minutes?|hours?|days?|times)$/;
const PLACES = /^(now|here|there|away|after|before|next|at|in|on|up|down|back|side|hand|answer|move|thing|way|place|time)$/;
/** s — a reply comes this soon */
const REPLY = 1.5;

export function mayBeKept(words: readonly HeardWord[], i: number): string | undefined {
  const at = words[i], w = bare(at.text), before = words[i - 1] as HeardWord | undefined, after = words[i + 1] as HeardWord | undefined;
  const own = (x: HeardWord | undefined) => (x && x.speaker === at.speaker ? bare(x.text) : "");
  if (w === "like") {
    const [p, n, n2] = [own(before), own(after), own(words[i + 2])];
    if (NUMBER.test(n) && (!/^an?$/.test(n) || AMOUNT.test(n2))) return "may mean “about”";
    if (QUOTES.test(p)) return "may be quoting, or a comparison";
    if (COMPARES.test(p)) return "may be a comparison";
  }
  if (w === "right") {
    if (after && after.speaker !== at.speaker && after.start - at.end < REPLY) return `${after.speaker} answers it`;
    if (!/[?,]$/.test(at.text) && PLACES.test(own(after))) return "may be the word itself";
  }
  return undefined;
}
