/**
 * music-variety.ts — how much a bed repeats itself: its bars as they are heard, one after the other, and which of
 * them are the same bar.
 *
 *   in      a bed (music-view.ts) and the notes in the recordings it plays (lib/audio/note-frames.ts)
 *   out     a letter for each bar, the same for bars that sound alike; what of that is dull, and where
 *   owns    when two bars are the same, and how much of one bar is too much
 *   not     the recordings (lib/audio/music-sounds.ts), who is told (`music list`, `music add`, lint/rules/comp-music-repeats.ts)
 *
 * The limits are set by ear, on beds one listener was asked about: those he liked never play a bar twice running and
 * have 6 or more different bars in any 16; the one that bored him played one bar 7 times running, and had 2 in 16.
 * What plays over a bed (OVER) is not looked at: a lead over one bar for a minute is still that bar for a minute.
 */
import { plus, type CompT } from "../clock-types.js";
import { centred, likeness, NOTE_FPS, NOTES, type NoteFrames } from "../audio/note-frames.js";
import { formatTime } from "../utils.js";
import { barOf, landingOf, saidLanding, type MusicBed, type MusicLayer } from "./music-view.js";

/** From this likeness up two bars are one. */
const ALIKE = 0.85;
/** The same bar may be heard this many times running. */
const MOST_RUNNING = 3;
/** In any WINDOW bars running, at least this many are different; in a bed of SHORT bars or more, but not that many, SHORT_LEAST. */
const WINDOW = 16, LEAST = 5, SHORT = 8, SHORT_LEAST = 3;

/** By recording. One that is not in it could not be had. */
export type MusicSounds = ReadonlyMap<string, NoteFrames>;

/** Bars of a bed, counted from 1, both ends in. */
interface Bars { from: number; to: number }
export interface Dull extends Bars {
  /** one bar over and over, or few different ones */
  kind: "run" | "few";
  start: CompT;
  end: CompT;
  /** the layer its first bar is in */
  layer: string;
  says: string;
}
export interface Variety {
  bars: number;
  different: number;
  /** a letter for each bar, in fours; "-" where nothing plays */
  order: string;
  longest: Bars;
  /** the stretch of WINDOW bars, or the bed when it is shorter, with the fewest different ones; null in a bed too short to say */
  fewest: (Bars & { different: number }) | null;
  dull: Dull[];
}
/** Why a bed could not be looked at. */
export interface Unheard { not: string }

export const unheard = (v: Variety | Unheard): v is Unheard => "not" in v;

interface HeardBar { layer: string; notes: Float32Array }
/** The bars of a bed up to its last note, as they play: a bar that goes over from one layer to the next has the notes of both. */
function heardBars(bed: MusicBed, sounds: MusicSounds, bar: number): (HeardBar | null)[] {
  const line = bed.layers.slice(0, bed.line), [first] = line, lastTo = [...line].reverse(), long = Math.floor(bar * NOTE_FPS + 1e-6);
  // a bed of one layer has no ending of its own (MusicBed.ending), but its file's name may say where it lands
  const last = line[line.length - 1], said = saidLanding(last);
  const until = landingOf(bed) ?? (said === null ? last.end : plus(last.start, (said - last.offset) / last.speed));
  return Array.from({ length: Math.floor((until - first.start) / bar + 0.05) }, (_, b) => {
    const start = plus(first.start, b * bar), notes = new Float32Array(long * NOTES), from = new Map<MusicLayer, number>();
    let filled = 0, most: MusicLayer | undefined;
    for (let f = 0; f < long; f++) {
      const t = plus(start, f / NOTE_FPS), l = lastTo.find((x) => x.start <= t + 1e-3 && x.end > t), sound = l && sounds.get(l.ref);
      if (!l || !sound) continue;
      most ??= l;
      filled++;
      let base = from.get(l);
      if (base === undefined) from.set(l, (base = Math.round((l.offset + (start - l.start) * l.speed) * NOTE_FPS)));
      const at = (base + Math.round(f * l.speed)) * NOTES;
      if (at >= 0 && at < sound.strength.length) notes.set(sound.strength.subarray(at, at + NOTES), f * NOTES);
    }
    return most && filled > long / 2 ? { layer: most.id, notes: centred(notes) } : null;
  });
}

/** Which bar each is: the first one heard that it is like. -1 for none. */
function sameBars(bars: readonly (HeardBar | null)[]): number[] {
  const known: Float32Array[] = [];
  return bars.map((b) => {
    if (!b) return -1;
    const is = known.findIndex((k) => likeness(k, b.notes) >= ALIKE);
    return is >= 0 ? is : known.push(b.notes) - 1;
  });
}

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const inFours = (which: readonly number[]): string => which.map((k) => (k < 0 ? "-" : (LETTERS[k] ?? "?"))).join("").replace(/.{4}(?=.)/g, "$& ");
const differentIn = (which: readonly number[]): number => new Set(which.filter((k) => k >= 0)).size;

function runsIn(which: readonly number[]): Bars[] {
  const runs: Bars[] = [];
  which.forEach((k, i) => {
    if (k < 0) return;
    if (i > 0 && which[i - 1] === k) runs[runs.length - 1].to = i + 1;
    else runs.push({ from: i + 1, to: i + 1 });
  });
  return runs;
}
function fewestIn(which: readonly number[]): (Bars & { different: number }) | null {
  if (which.length < SHORT) return null;
  const long = Math.min(WINDOW, which.length);
  return Array.from({ length: which.length - long + 1 }, (_, i) => ({ from: i + 1, to: i + long, different: differentIn(which.slice(i, i + long)) }))
    .reduce((least, w) => (w.different < least.different ? w : least));
}
const lengthOf = ({ from, to }: Bars): number => to - from + 1;

/** Why nothing can be said of the bars of a bed, whatever is in its recordings: null when something can. */
export const noBars = (bed: MusicBed): string | null => (barOf(bed.layers[bed.loop.from].file) === null ? NO_TEMPO : null);
const NO_TEMPO = "no tempo in the name of its file";
/** Likewise, that a recording of it could not be had. */
export const unhadIn = (bed: MusicBed, sounds: MusicSounds): string | null => (bed.layers.slice(0, bed.line).every((l) => sounds.has(l.ref)) ? null : "its recording is not at hand");

export function varietyOf(bed: MusicBed, sounds: MusicSounds): Variety | Unheard {
  const loop = bed.layers[bed.loop.from], tempo = barOf(loop.file), why = unhadIn(bed, sounds);
  if (tempo === null) return { not: NO_TEMPO };
  if (why !== null) return { not: why };
  const bar = tempo / loop.speed, bars = heardBars(bed, sounds, bar), which = sameBars(bars), runs = runsIn(which);
  if (!runs.length) return { not: "it has no whole bar before its last note" };
  const longest = runs.reduce((a, b) => (lengthOf(b) > lengthOf(a) ? b : a)), fewest = fewestIn(which);
  const dull = (kind: Dull["kind"], { from, to }: Bars, says: string): Dull => {
    const at = (n: number): CompT => plus(bed.layers[0].start, n * bar);
    return { kind, from, to, start: at(from - 1), end: at(to), layer: bars[from - 1]?.layer ?? bed.id, says };
  };
  const few = fewest !== null && fewest.different < (which.length < WINDOW ? SHORT_LEAST : LEAST) ? fewest : null;
  return {
    bars: which.length, different: differentIn(which), order: inFours(which), longest, fewest,
    dull: [
      ...runs.filter((r) => lengthOf(r) > MOST_RUNNING).map((r) => dull("run", r, `same bar ${lengthOf(r)} times`)),
      ...(few ? [dull("few", few, `only ${few.different} different bar${few.different === 1 ? "" : "s"} in ${lengthOf(few)}`)] : []),
    ],
  };
}

/** The same with the bars in order, and what of it is dull and where, as lines. */
export function varietyLines(v: Variety | Unheard): string[] {
  if (unheard(v)) return [`variety: ${varietySaid(v)}`];
  return [`variety: ${varietySaid(v)}`, `         ${v.order}`, ...v.dull.map((d) => `         ${d.says}, ${formatTime(d.start)}–${formatTime(d.end)} (bars ${d.from}–${d.to})`)];
}
/** In one line: "9 different bars of 38, longest run 7 (bars 27–33)". */
export function varietySaid(v: Variety | Unheard): string {
  if (unheard(v)) return `not known: ${v.not}`;
  const run = lengthOf(v.longest);
  return `${v.different} different bar${v.different === 1 ? "" : "s"} of ${v.bars}, ${run === 1 ? "none twice running" : `longest run ${run} (bars ${v.longest.from}–${v.longest.to})`}`;
}
