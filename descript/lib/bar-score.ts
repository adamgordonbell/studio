/**
 * bar-score.ts — a music bed written in bars and words: which bars of a take play, on which bar each line of the
 * talk starts, how loud. What `descript music add` reads; docs/music-beds.md has the format.
 *
 *   in      the parsed JSON of a score file
 *   out     its beds, checked, every default filled in but the two levels, which go by the music (fst/music-limits.ts)
 *   owns    the fields, what each may be, and the message for one that is not
 *   not     the project, the sound, or when anything plays in seconds (lib/bar-score-plan.ts)
 *
 * (`lib/score.ts` is another thing: cue marks in a script, for `descript beds --score`.)
 */

import { MUSIC_TIMES } from "./fst/music-limits.js";

export interface BarPiece {
  /** absolute path of the recording */
  file: string;
  /** s into the recording where its bar 0 starts */
  firstBeat: number;
  /** the bar of the recording it starts on, and how many it plays */
  bar: number;
  bars: number;
  /** plays on past its bars to the end of the recording: the last note, which lands after `bars` */
  toEnd: boolean;
  /** the bar of the bed it starts on */
  on: number;
  /** dB beside the other pieces, that of its take with it; on top of what evens the takes out (`match`) */
  gain: number;
}
/** A layer on top of the pieces: a lead, a pad. It goes up and down with them, and is part of the bed. */
export interface BarOver {
  file: string;
  firstBeat: number;
  bar: number;
  bars: number;
  toEnd: boolean;
  /** the bar of the bed it comes in on */
  on: number;
  /** dB beside the pieces, both as they are heard */
  level: number;
  /** s */
  fadeIn: number;
  fadeOut?: number;
}
/** A line of the talk, by its first word, and where its first sound goes. */
export interface BarLine {
  word: string;
  /** on this bar of the bed (2.5: half a bar on) … */
  bar?: number;
  /** … or this many seconds after the last sound before it */
  after?: number;
}
export interface BarBed {
  bpm: number;
  pieces: BarPiece[];
  /** the takes are brought to one loudness, by the bars of each that play */
  match: boolean;
  over: BarOver[];
  /** where the music starts: a time, "word:<w>#n" (its first sound) or "end:<w>#n" (its last), and seconds after that */
  in: string | number;
  inGap: number;
  talk: BarLine[];
  /** the first line after the music, which it does not play under on purpose */
  next?: BarLine;
  /** dB beside the voice while the talk is silent for `quiet` s or more, and under it, where the score says; a change takes `ramp` s */
  level: { alone?: number; under?: number; quiet: number; ramp: number };
  /** s after the last note lands: it starts to die, and is gone */
  ring?: { dieFrom: number; goneBy: number };
}

type Check = { ok: (v: unknown) => boolean; wants: string };
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const NUMBER: Check = { ok: num, wants: "a number" };
const ABOVE_0: Check = { ok: (v) => num(v) && v > 0, wants: "a number over 0" };
const FROM_0: Check = { ok: (v) => num(v) && v >= 0, wants: "a number, 0 or more" };
const BPM: Check = { ok: (v) => num(v) && v >= 40 && v <= 240, wants: "a tempo from 40 to 240" };
const TAKE: Check = { ok: (v) => typeof v === "string" && v !== "", wants: 'an absolute path, or a name from "takes"' };
const FILE: Check = { ok: (v) => typeof v === "string" && v.startsWith("/"), wants: "an absolute path" };
const YES_NO: Check = { ok: (v) => typeof v === "boolean", wants: "true or false" };
const WORD: Check = { ok: (v) => typeof v === "string" && /^word:.+/.test(v), wants: '"word:<w>#<n>"' };
const PLACE: Check = { ok: (v) => (num(v) && v >= 0) || (typeof v === "string" && /^(?:(?:word|end):.+|[\d:.]+)$/.test(v)), wants: 'a time, "word:<w>#<n>" or "end:<w>#<n>"' };
const OBJECT: Check = { ok: (v) => typeof v === "object" && v !== null && !Array.isArray(v), wants: "an object" };
const LIST: Check = { ok: (v) => Array.isArray(v) && v.length > 0, wants: "a list" };

type Read = Record<string, unknown>;
/** The fields of `raw`, checked against `fields`; those of `needs` have to be there. */
function read(raw: unknown, where: string, fields: Record<string, Check>, needs: string[] = []): Read {
  if (!OBJECT.ok(raw)) throw new Error(`${where}: wants an object`);
  const given = raw as Read;
  for (const [k, v] of Object.entries(given)) {
    if (!Object.hasOwn(fields, k)) throw new Error(`${where}: there is no "${k}"; it takes ${Object.keys(fields).join(", ")}`);
    if (!fields[k].ok(v)) throw new Error(`${where}.${k}: wants ${fields[k].wants}, got ${JSON.stringify(v)}`);
  }
  const missing = needs.filter((k) => given[k] === undefined);
  if (missing.length) throw new Error(`${where}: needs ${missing.join(" and ")}`);
  return given;
}
const either = (raw: Read, a: string, b: string, where: string): void => {
  if ((raw[a] === undefined) === (raw[b] === undefined)) throw new Error(`${where}: needs ${a} or ${b}, and only one`);
};

const BED_FIELDS = { take: TAKE, takes: OBJECT, over: LIST, bpm: BPM, firstBeat: FROM_0, pieces: LIST, match: YES_NO, in: PLACE, inGap: NUMBER, talk: { ...LIST, ok: Array.isArray }, next: OBJECT, level: OBJECT, ring: OBJECT };

function lineOf(raw: unknown, where: string): BarLine {
  const l = read(raw, where, { word: WORD, bar: FROM_0, after: FROM_0 }, ["word"]);
  either(l, "bar", "after", where);
  return l as unknown as BarLine;
}

interface TakeSaid { file: string; firstBeat: number; gain: number }
/** The take a piece names, or the bed's. */
type TakeOf = (p: Read, where: string) => TakeSaid;
function takeOf(bed: Read, where: string): TakeOf {
  const named = new Map(Object.entries((bed.takes ?? {}) as Read).map(([name, one]) => {
    const t = typeof one === "string" ? { file: one } : one, at = `${where}.takes.${name}`;
    const { file, firstBeat = 0, gain = 0 } = read(t, at, { file: FILE, firstBeat: FROM_0, gain: NUMBER }, ["file"]);
    return [name, { file, firstBeat, gain } as TakeSaid];
  }));
  const find = (name: unknown, at: string): TakeSaid => {
    const had = named.get(name as string);
    if (had) return had;
    // bar 0 of another recording is where that one says, not where the bed's own does
    if (FILE.ok(name)) return { file: name as string, firstBeat: name === bed.take ? ((bed.firstBeat ?? 0) as number) : 0, gain: 0 };
    throw new Error(`${at}: there is no take "${String(name)}"${named.size ? `; the takes are ${[...named.keys()].join(", ")}` : ': name it in "takes", or give an absolute path'}`);
  };
  return (p, at) => {
    const name = p.take ?? bed.take;
    if (name === undefined) throw new Error(`${at}: no recording: give "take" to it, or to the bed`);
    const t = find(name, `${at}.take`);
    return p.firstBeat === undefined ? t : { ...t, firstBeat: p.firstBeat as number };
  };
}
function lengthSaid(p: Read, where: string): { bars: number; toEnd: boolean } {
  if (p.bars === undefined && p.toEnd !== true) throw new Error(`${where}: needs bars, or toEnd`);
  return { bars: (p.bars ?? 0) as number, toEnd: p.toEnd === true };
}
function overOf(raw: unknown, take: TakeOf, where: string): BarOver {
  const o = read(raw, where, { take: TAKE, firstBeat: FROM_0, bar: FROM_0, bars: ABOVE_0, toEnd: YES_NO, on: FROM_0, level: NUMBER, fadeIn: FROM_0, fadeOut: FROM_0 }, ["take", "on"]);
  const { file, firstBeat, gain } = take(o, where);
  return { file, firstBeat, bar: (o.bar ?? 0) as number, ...lengthSaid(o, where), on: o.on as number, level: ((o.level ?? 0) as number) + gain, fadeIn: (o.fadeIn ?? 0.01) as number, ...(o.fadeOut === undefined ? {} : { fadeOut: o.fadeOut as number }) };
}

function piecesOf(raw: unknown[], take: TakeOf, where: string): BarPiece[] {
  let on = 0;
  const pieces = raw.map((one, i): BarPiece => {
    const at = `${where}.pieces[${i}]`;
    const p = read(one, at, { take: TAKE, firstBeat: FROM_0, bar: FROM_0, bars: ABOVE_0, toEnd: YES_NO, on: FROM_0, gain: NUMBER }, ["bar"]);
    const { file, firstBeat, gain } = take(p, at), { bars, toEnd } = lengthSaid(p, at);
    if (toEnd && i < raw.length - 1) throw new Error(`${at}: only the last piece can play to the end`);
    const starts = (p.on ?? on) as number;
    if (starts < on - 1e-6) throw new Error(`${at}: starts on bar ${starts} of the bed, and the piece before it plays until bar ${on}`);
    if (i === 0 && starts !== 0) throw new Error(`${at}: the first piece starts on bar 0; "in" says where that is`);
    on = starts + bars;
    return { file, firstBeat, bar: p.bar as number, bars, toEnd, on: starts, gain: gain + ((p.gain ?? 0) as number) };
  });
  return pieces;
}

function bedOf(raw: Read, where: string): BarBed {
  const b = read(raw, where, BED_FIELDS, ["bpm", "pieces", "in"]);
  const level = read(b.level ?? {}, `${where}.level`, { alone: NUMBER, under: NUMBER, quiet: ABOVE_0, ramp: ABOVE_0 });
  const take = takeOf(b, where), pieces = piecesOf(b.pieces as unknown[], take, where);
  const ring = b.ring === undefined ? undefined : read(b.ring, `${where}.ring`, { dieFrom: FROM_0, goneBy: ABOVE_0 }, ["dieFrom", "goneBy"]) as unknown as BarBed["ring"];
  if (ring && ring.goneBy <= ring.dieFrom) throw new Error(`${where}.ring: goneBy has to be after dieFrom`);
  if (ring && !pieces[pieces.length - 1].toEnd) throw new Error(`${where}.ring: nothing rings: the last piece stops on its bar. Give it "toEnd": true`);
  return {
    bpm: b.bpm as number, pieces, match: b.match !== false, over: ((b.over ?? []) as unknown[]).map((o, i) => overOf(o, take, `${where}.over[${i}]`)), in: b.in as string | number, inGap: (b.inGap ?? 0) as number,
    talk: ((b.talk ?? []) as unknown[]).map((l, i) => lineOf(l, `${where}.talk[${i}]`)),
    ...(b.next === undefined ? {} : { next: lineOf(b.next, `${where}.next`) }),
    level: { ...MUSIC_TIMES, ...level },
    ...(ring ? { ring } : {}),
  };
}

/** The beds of a score: one bed, or `beds`, a list, where what stands beside the list goes for each of them. */
export function parseBarScore(raw: unknown): BarBed[] {
  if (!OBJECT.ok(raw)) throw new Error('a score is an object: {"take": …, "bpm": …, "pieces": […], "in": …}');
  const { beds, ...all } = raw as Read;
  if (beds === undefined) return [bedOf(all, "the bed")];
  if (!Array.isArray(beds) || !beds.length) throw new Error("beds: wants a list of beds");
  return beds.map((b: unknown, i) => {
    if (!OBJECT.ok(b)) throw new Error(`beds[${i}]: wants an object`);
    return bedOf({ ...all, ...(b as Read) }, `beds[${i}]`);
  });
}

/** s — a bar, four beats to it. */
export const barSeconds = (bed: Pick<BarBed, "bpm">): number => 240 / bed.bpm;
/** The bar the last piece's own bars are over: where its last note lands, or where the music stops. */
export const lastBar = ({ pieces }: Pick<BarBed, "pieces">): number => { const p = pieces[pieces.length - 1]; return p.on + p.bars; };
