/**
 * scorecard.ts — how a composition sounds beside good shows: a few figures, each with their range.
 *
 *   in      a composition as heard, its pauses, its room, the user's own past episodes
 *   out     a line for each figure: the figure, whether it is under, in or over the range, and the range
 *   owns    which figures, and the ranges (sound-reference.json; for fillers, the speaker's own episodes)
 *   not     where any of it is: that is the lint's rows
 *
 * Over is not a fault. The shows are far apart, one with ten times the long pauses of another, so each show's own
 * middle is given beside the range of them all.
 *
 * Fillers have no range from other shows: their transcripts leave the ums out. The gap before a reply is not here:
 * by level it came out right on one episode (0.17 s, a speech detector has 0.22) and wrong on another whose room is
 * louder (0.07, and 0.26).
 */
import reference from "../sound-reference.json";
import type { Baseline } from "./filler-baseline.js";
import { castOf, ratesOf, spokenOf } from "./filler-density.js";
import { ADDED_GAP } from "./lint/added-gap.js";
import type { CompRoom } from "./lint/room.js";
import { LONG, paceOf, SHORT, typicalPause } from "./pace.js";
import type { Heard } from "./plays.js";

type Range = readonly [least: number, most: number];
type Measure = "holes" | "noise" | "room" | "pausesInTurn" | "pausesAnywhere" | "typicalPause";
const shows: readonly ({ show: string } & Partial<Record<Measure, number[]>>)[] = reference.shows;

/** Words and shapes: nothing here is told by colour. */
export const markOf = (x: number, [least, most]: Range): string => (x < least ? "▼ under" : x > most ? "▲ over " : "● in   ");

/** A figure is rounded before it is held against its range: what is printed is what was compared. */
function line(what: string, x: number, digits: number, range: Range | undefined, beside: string): string {
  const shown = x.toFixed(digits);
  return `${what.padEnd(41)} ${shown.padStart(5)}  ${range ? markOf(Number(shown), range) : "       "}  ${beside}`;
}
function besideShows(what: string, x: number, of: Measure, digits: number): string {
  const has = shows.flatMap((s) => { const r = s[of]; return r ? [{ show: s.show, least: r[0], middle: r[1], most: r[2] }] : []; });
  const range: Range = [Math.min(...has.map((r) => r.least)), Math.max(...has.map((r) => r.most))];
  return line(what, x, digits, range, `${range.map((v) => v.toFixed(digits)).join(" to ")} (${has.map((r) => `${r.show} ${r.middle.toFixed(digits)}`).join(", ")})`);
}

function fillerLines(heard: Heard, baseline: Baseline | null): string[] {
  const words = spokenOf(heard.words), cast = castOf(words);
  return [...ratesOf(words)].filter(([speaker]) => cast.split(", ").includes(speaker)).map(([speaker, r]) => {
    const past = (baseline?.episodes ?? []).flatMap((e) => (e.cast === cast && e.counted === "um uh like right" && Object.hasOwn(e.speakers, speaker) ? [e.speakers[speaker].per100] : []));
    const range: Range | undefined = past.length > 0 ? [Math.min(...past), Math.max(...past)] : undefined;
    return line(`fillers in 100 words, ${speaker}`, (100 * r.fillers) / r.words, 1, range, range ? `${range.map((v) => v.toFixed(1)).join(" to ")} in ${past.length} of their own episodes` : "nothing to compare with: `descript filler-baseline` makes it from past episodes");
  });
}

/** `pauses`: audio/heard-pauses.ts. `room` null: the audio of a clip is not at hand. */
export function scorecard(o: { heard: Heard; pauses: Parameters<typeof paceOf>[0]; room: CompRoom | null; baseline: Baseline | null }): string[] {
  const { heard, pauses, room } = o, pace = paceOf(pauses, heard), typical = typicalPause(pauses, heard);
  const out = [
    ...fillerLines(heard, o.baseline),
    besideShows(`pauses of ${SHORT} s+ inside a turn, a minute`, pace.turn[1], "pausesInTurn", 2),
    besideShows(`pauses of ${LONG} s+ anywhere, a minute`, pace.anywhere[1], "pausesAnywhere", 2),
    ...(typical === undefined ? [] : [besideShows("typical pause inside a turn, s", typical, "typicalPause", 2)]),
  ];
  if (!room || room.minutes === 0) return [...out, "holes, noise and room: not measured, the audio of a clip is not at hand"];
  const added = room.holes.filter((h) => h.gap).length, a = (n: number) => n / room.minutes;
  return [
    ...out,
    besideShows("holes in the room, a minute", a(room.holes.length - added), "holes", 2),
    ...(added > 0 ? [besideShows(`  and with ${added} pause(s) put in`, a(room.holes.length), "holes", 2), `  (${ADDED_GAP.says})`] : []),
    besideShows("steady noise, a minute", a(room.noise.length), "noise", 2),
    room.level === undefined ? "room: too little quiet to say" : besideShows("room, dB under the voice", room.level, "room", 0),
  ];
}
