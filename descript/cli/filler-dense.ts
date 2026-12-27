/**
 * cli/filler-dense.ts — `descript problems list --rule filler --dense`: where the fillers are thickest.
 *
 * In: the words a composition plays and its open filler rows. Out: what to print: each speaker's rate beside what is
 * usual for them in published episodes (lib/filler-baseline.ts), then the thick stretches with their words, the
 * suggested fillers marked by id, and a command that mutes them. It writes nothing and decides nothing.
 */
import { readBaseline, usualFor, type Usual } from "../lib/filler-baseline.js";
import { castOf, isFiller, ratesOf, spokenOf, spreadOf, thickStretches, type Candidate, type Spread, type Stretch } from "../lib/filler-density.js";
import { isUm } from "../lib/filler-keep.js";
import { whyNotTogether } from "../lib/filler-quiet.js";
import type { IdRow } from "../lib/problem-loop.js";
import type { HeardWord } from "../lib/plays.js";
import { formatTime } from "../lib/utils.js";

interface OfSpeaker { speaker: string; words: number; fillers: number; per100: number; perMinute: number; window: Spread; usual?: Usual }
export interface ThickReport { cast: string; speakers: OfSpeaker[]; stretches: Stretch[] }

/** Heard right, free to mute, nobody else talking: what may be suggested. */
const could = (rows: readonly IdRow[]): Candidate[] =>
  rows.flatMap((r) => (r.rule === "tau-filler" && !whyNotTogether(r) && !r.otherTalking && r.speaker && r.text && r.compTime != null && r.compTimeEnd != null
    ? [{ id: r.id, speaker: r.speaker, text: r.text, from: r.compTime, to: r.compTimeEnd }] : []));

export function thickReport(heard: readonly HeardWord[], rows: readonly IdRow[]): ThickReport {
  const words = spokenOf(heard), cast = castOf(words), baseline = readBaseline();
  const speakers = [...ratesOf(words)].map(([speaker, r]) => ({
    speaker, words: r.words, fillers: r.fillers, per100: (100 * r.fillers) / r.words, perMinute: r.fillers / r.minutes, window: spreadOf(r.windows), usual: usualFor(baseline, speaker, cast),
  }));
  return { cast, speakers, stretches: thickStretches(words, could(rows)) };
}

const spreadText = (s: Spread): string => `middle ${s.median}, nine in ten at most ${s.p90}, most ${s.max}`;
const times = (n: number): string => (n >= 1.95 ? `${n.toFixed(n < 9.95 ? 1 : 0)} times` : n > 1.1 ? `${Math.round((n - 1) * 100)}% over` : n < 0.9 ? `${Math.round((1 - n) * 100)}% under` : "about");
const episodes = (n: number): string => `${n} published episode${n === 1 ? "" : "s"}`;
/** Fewer than this many episodes is a hint, not a norm. */
const FEW = 5;
/** Stretches printed without --all, and the columns their words are folded to. */
const MOST = 10, WIDE = 110;

/** The words of a stretch, a line per turn: a suggested filler as [um id], one that is counted and stays as *um*. */
function inContext(heard: readonly HeardWord[], s: Stretch): string[] {
  const out: string[] = [];
  let line = "", who = "";
  const end = () => { if (line) out.push(line); line = ""; };
  for (const w of heard.filter((x) => x.start >= s.from && x.start <= s.to)) {
    const speaker = w.speaker.toLowerCase(), mine = speaker === s.speaker && isFiller(w.text);
    const goes = mine && s.suggested.find((c) => w.start >= c.from - 0.15 && w.start <= c.to + 0.15);
    const text = goes ? `[${w.text} ${goes.id}]` : mine ? `*${w.text}*` : w.text;
    if (speaker !== who) { end(); who = speaker; line = `    ${speaker}: ${text}`; }
    else if (line.length + text.length >= WIDE) { end(); line = `      ${text}`; }
    else line += ` ${text}`;
  }
  end();
  return out;
}

export function thickLines(report: ThickReport, heard: readonly HeardWord[], mute: (ids: string[]) => string, all: boolean): string[] {
  const out = ["um, uh, like and right, speaker by speaker. In any 20 s = within 10 s either side of one of them."];
  const usual = new Map(report.speakers.map((s) => [s.speaker, s.usual]));
  for (const s of report.speakers) {
    out.push(`  ${s.speaker}: ${s.fillers} in ${s.words} words, ${s.per100.toFixed(1)} per 100 words, ${s.perMinute.toFixed(1)} a minute talking; in any 20 s ${spreadText(s.window)}`);
    if (s.usual?.window) out.push(`    ${times(s.per100 / s.usual.per100)} the usual ${s.usual.per100.toFixed(1)} per 100 words (${episodes(s.usual.episodes)} with ${report.cast}; in any 20 s ${spreadText(s.usual.window)})${s.usual.episodes < FEW ? ": few episodes, so a rough guide" : ""}`);
  }
  if (report.speakers.every((s) => !s.usual)) out.push(`  no published episodes with ${report.cast} to compare with (\`descript filler-baseline\` makes that file)`);
  const { stretches } = report;
  if (stretches.length === 0) return [...out, "no stretch stands out: nobody goes far over their own normal"];
  const shown = all ? stretches : stretches.slice(0, MOST);
  out.push(`${stretches.length} thick stretch(es), worst first${shown.length < stretches.length ? `: the first ${shown.length} (--all for the rest)` : ""}. [um id] is a suggestion, *um* is counted and stays.`,
    "The count cannot tell a filler from a word doing work (\"it's like chess\"): read each one, and drop the ids to keep.");
  for (const s of shown) {
    const norm = usual.get(s.speaker)?.window?.median;
    out.push("", `${formatTime(s.from + 10)}  ${s.speaker}: ${s.count} in 20 s, normal here ${s.normal}${norm ? `, ${(s.count / norm).toFixed(1)} times the published ${norm}` : ""}${s.suggested.length ? `; ${s.left} without the ${s.suggested.length} marked` : "; none can go cleanly (no quiet before it, a doubtful label, or someone else talking)"}`);
    out.push(...inContext(heard, s));
  }
  const marked = shown.flatMap((s) => s.suggested), idsOf = (cs: Candidate[]) => [...new Set(cs.map((c) => c.id))];
  const ums = idsOf(marked.filter((c) => isUm(c.text))), words = idsOf(marked.filter((c) => !isUm(c.text)));
  if (ums.length > 0) out.push("", `The ${ums.length} marked um / uh, silenced on their speaker's own track with their time kept (nothing is done until you run it):`, `  ${mute(ums)}`);
  if (words.length > 0) out.push("", `The ${words.length} marked like / right / hmm go by the ids you choose, once read: ${words.join(" ")}`);
  return out;
}
