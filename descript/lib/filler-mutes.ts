/**
 * lib/filler-mutes.ts — `descript problems list --rule filler --mutes`: which fillers may be muted, and who decides.
 *
 * In: the words a composition plays and its open filler rows. Out: three lists, and what to print of them. `auto`: an um or
 * an uh with lasting quiet before it and a label that can be trusted, to mute with no reading. `judge`: the likes and rights
 * that sound free to mute, those said on from the word before them too; which of them do no work only a reader can say, a
 * person or a model, so each comes with the words around it and who says them. `unsafe`: the rest, each with why. It writes nothing.
 */
import { isUm, mayBeKept } from "./filler-keep.js";
import { joinedOn, quietSides, whyNotTogether } from "./filler-quiet.js";
import type { HeardWord } from "./plays.js";
import type { IdRow } from "./problem-loop.js";
import { formatTimeTenths } from "./utils.js";
import { tokenKey } from "./word-key.js";

export interface ToMute {
  id: string;
  /** s, in the composition */
  at: number;
  /** the same as m:ss.s */
  time: string;
  speaker: string;
  text: string;
  /** the filler in [brackets], a few words each side */
  sentence: string;
  /** the same with enough on each side to judge what it means, "name:" wherever the speaker changes */
  context: string;
  /** someone else is talking over it: they are not touched */
  under: boolean;
  /** where there is quiet beside it; absent where that is not known */
  quiet?: "both" | "before" | "after";
  /** said on from the word before it: a mute starts at its own edge, so it is one to listen to after */
  joined?: true;
  /** why it may be doing work: a hint, never a decision */
  keep?: string;
}
export type Unsafe = ToMute & { why: string };
export interface Mutes { auto: ToMute[]; judge: ToMute[]; unsafe: Unsafe[] }

/** Words to show each side: in a sentence, and to judge by. */
const SIDE = 9, BEFORE = 25, AFTER = 15;

/** The word a row is of, among those played; -1 when its word is not in the transcript there. */
function wordOf(words: readonly HeardWord[], r: IdRow): number {
  const from = (r.compTime ?? 0) - 0.3, to = (r.compTimeEnd ?? 0) + 0.1, said = (r.text ?? "").toLowerCase().split(/\s+/);
  return words.findIndex((w) => w.start >= from && w.start <= to && w.speaker.toLowerCase() === r.speaker && said.includes(w.key));
}

/** `words[i]` … `words[i + n - 1]` in brackets among those around them. */
function around(words: readonly HeardWord[], i: number, n: number, [before, after]: readonly [number, number], names: boolean): string {
  const from = Math.max(0, i - before);
  return words.slice(from, i + n + after).map((w, k) => {
    const at = from + k, turn = names && (k === 0 || words[at - 1].speaker !== w.speaker);
    return `${turn ? `${w.speaker}: ` : ""}${at === i ? "[" : ""}${w.text}${at === i + n - 1 ? "]" : ""}`;
  }).join(" ");
}

/** The words with the row's own put in where it is heard. Said under somebody else, it is on its speaker's track and not in
 *  the transcript of the two together. */
function withIt(words: readonly HeardWord[], r: IdRow): { words: readonly HeardWord[]; i: number } {
  const start = r.compTime ?? 0, next = words.findIndex((w) => w.start > start), i = next < 0 ? words.length : next;
  const speaker = words.find((w) => w.speaker.toLowerCase() === r.speaker)?.speaker ?? r.speaker ?? "?";
  const own = (r.text ?? "").split(/\s+/).map((text): HeardWord => ({ text, key: tokenKey(text), speaker, clip: "", start, end: r.compTimeEnd ?? start }));
  return { words: [...words.slice(0, i), ...own, ...words.slice(i)], i };
}

export function mutesOf(heard: readonly HeardWord[], rows: readonly IdRow[]): Mutes {
  const out: Mutes = { auto: [], judge: [], unsafe: [] };
  for (const r of rows) {
    if (r.rule !== "tau-filler" || r.compTime == null) continue;
    const found = wordOf(heard, r), { words, i } = found < 0 && r.otherTalking ? withIt(heard, r) : { words: heard, i: found }, n = (r.text ?? "").split(/\s+/).length, um = isUm(r.text);
    const keep = i < 0 || um ? undefined : Array.from({ length: Math.min(n, words.length - i) }, (_, k) => mayBeKept(words, i + k)).find(Boolean);
    const lone = `[${r.text ?? ""}]`, why = whyNotTogether(r) ?? (i < 0 ? "the transcript has no such word there" : undefined);
    const m: ToMute = {
      id: r.id, at: r.compTime, time: formatTimeTenths(r.compTime), speaker: r.speaker ?? "?", text: r.text ?? "",
      sentence: i < 0 ? lone : around(words, i, n, [SIDE, SIDE], false), context: i < 0 ? lone : around(words, i, n, [BEFORE, AFTER], true),
      under: !!r.otherTalking, ...(r.quiet || joinedOn(r) ? { quiet: quietSides(r) } : {}), ...(joinedOn(r) ? { joined: true as const } : {}), ...(keep ? { keep } : {}),
    };
    if (why !== undefined) out.unsafe.push({ ...m, why });
    else (um ? out.auto : out.judge).push(m);
  }
  return out;
}

export function mutesLines({ auto, judge, unsafe }: Mutes, mute: (ids: string[]) => string, fromFile: string): string[] {
  const line = (m: ToMute) => `  ${m.id}  ${m.time.padStart(8)}  ${m.speaker}: ${m.sentence}${m.under ? "  (someone else is talking: they are not touched)" : ""}${m.joined && !("why" in m) ? "  (joined to the word before)" : ""}${m.keep ? `  KEEP? ${m.keep}` : ""}`;
  const out = [`${auto.length} um / uh with quiet before them, free to mute together with no reading:`, ...auto.map(line)];
  if (auto.length > 0) out.push("", `  ${mute(auto.map((m) => m.id))}`);
  out.push("", `${judge.length} like / right that may be muted too. Read each sentence, and mute the ones that do no work by id. KEEP? is a hint, not a decision:`, ...judge.map(line));
  if (judge.length > 0) out.push("", `  (--json has more of what is said around each; ids chosen from it go in a file: ${fromFile})`);
  if (unsafe.length > 0) out.push("", `${unsafe.length} not safe with others. Listen to each, then mute it by itself:`, ...unsafe.map((m) => `${line(m)}  — ${m.why}`));
  return out;
}
