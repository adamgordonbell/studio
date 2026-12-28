/**
 * room.ts — where the room behind the voices changes in a way that stands out.
 *
 *   in      a level, one rms value per frame, as a listener hears it
 *   out     its holes and its stretches of noise, and how loud its room usually is
 *   owns    what a hole and a noise are
 *   not     whose clip a hole is in (lint/room.ts), what other shows have (lib/scorecard.ts)
 *
 * Levels are dB under the local voice, so a quiet file and a loud one compare fairly.
 *
 *   hole    a quiet moment far under the quiet moments around it, with a hard edge on both sides
 *   noise   a steady background far over the quiet moments around it
 *
 * Silence alone is no fault: a gated show is silent between all its words. What the ear catches is a change
 * against the room around it, so where the usual quiet cannot be heard there are no holes. Checked against 36
 * episodes of good shows (sound-reference.json) and against an episode whose holes were known.
 */
import { dbFromAmp } from "../energy-db.js";
import { kthSmallest } from "./order-stat.js";

/** dB under the usual quiet. */
const HOLE_DB = 25;
/** s */
const HOLE_S = 0.15;
/** dB, on each side, from the frame outside to the second frame inside. A word dying away falls slower. */
const EDGE_DB = 16;
/** dB under the voice — a room below this is not heard, so nothing is missing where it stops. */
const ROOM_HEARD_DB = -52;
/** dB — a hole is this far under all but the quietest tenth, too: elsewhere silences are the custom. */
const UNDER_QUIETEST_DB = 4;
/** dB over the usual quiet. */
const NOISE_DB = 10;
/** s */
const NOISE_S = 0.35;
/** dB, standard deviation: a voice or a breath moves more. */
const STEADY_DB = 3.5;

/** dB under the voice: under this nobody is talking. */
const QUIET_DB = -25;
/** dB under the voice: digital silence, or a gate shut. */
const DEAD_DB = -50;
/** s — the shortest quiet moment. */
const MOMENT_S = 0.04;
/** s — the voice's level is read a block at a time, from two blocks before to two after. */
const BLOCK_S = 5;
/** s — how far either way "around" is. */
const AROUND_S = 20;
/** Fewer quiet moments than this around one say nothing about what is usual. */
const ENOUGH_MOMENTS = 6;
/** s — a long pause counts for no more than this in what is usual. */
const MOST_WEIGHT_S = 1;
/** dB — a frame of silence, in place of minus infinity. */
const FLOOR_DB = -120;

export interface RoomSpot {
  start: number;
  end: number;
  /** dB under the voice: this moment, and the usual quiet around it */
  level: number;
  room: number;
}
export interface Room {
  holes: RoomSpot[];
  noise: RoomSpot[];
  /** dB under the voice, the middle one of the episode; undefined where there is too little quiet to say */
  level: number | undefined;
}

const percentile = (xs: ArrayLike<number>, p: number): number => { const a = Float64Array.from(xs); return kthSmallest(a, a.length, Math.min(a.length - 1, Math.floor(p * a.length))); };
const mean = (xs: Float64Array): number => xs.reduce((s, x) => s + x, 0) / xs.length;
const deviation = (xs: Float64Array): number => { const m = mean(xs); return Math.sqrt(xs.reduce((s, x) => s + (x - m) ** 2, 0) / xs.length); };

/** The runs of frames in [from, to) that `is` holds for, `least` frames or longer. */
function runs(from: number, to: number, least: number, is: (i: number) => boolean): [number, number][] {
  const out: [number, number][] = [];
  for (let i = from; i < to; i++) {
    if (!is(i)) continue;
    let j = i + 1;
    while (j < to && is(j)) j++;
    if (j - i >= least) out.push([i, j]);
    i = j;
  }
  return out;
}

/** `skip`: true at a time that is not talk, such as music; no hole or noise is looked for there. */
export function roomOf(rms: Float64Array, hz: number, skip: (t: number) => boolean = () => false): Room {
  const level = rms.map((x) => Math.max(FLOOR_DB, dbFromAmp(x)));
  const block = BLOCK_S * hz, under = new Float64Array(level.length); // the voice
  for (let i = 0; i < level.length; i += block) {
    const voice = percentile(level.subarray(Math.max(0, i - 2 * block), i + 3 * block), 0.9);
    for (let k = i; k < Math.min(level.length, i + block); k++) under[k] = level[k] - voice;
  }

  // the quiet moments; where one falls silent partway, the silence is a moment of its own
  const least = Math.round(MOMENT_S * hz);
  const moments: { i: number; j: number; level: number; weight: number }[] = [];
  const add = (i: number, j: number): void => { if (j - i >= least) moments.push({ i, j, level: percentile(under.subarray(i, j), 0.5), weight: Math.min(j - i, MOST_WEIGHT_S * hz) }); };
  for (const [i, j] of runs(0, under.length, least, (k) => under[k] < QUIET_DB)) {
    let from = i;
    for (const [p, r] of runs(i, j, least, (k) => under[k] < DEAD_DB)) {
      add(from, p);
      add(p, r);
      from = r;
    }
    add(from, j);
  }

  const out: Room = { holes: [], noise: [], level: undefined }, rooms: number[] = [];
  const middle = (m: { i: number; j: number }): number => (m.i + m.j) / 2 / hz;
  let lo = 0, hi = 0;
  for (const m of moments) {
    while (middle(moments[lo]) <= middle(m) - AROUND_S) lo++;
    while (hi < moments.length && middle(moments[hi]) < middle(m) + AROUND_S) hi++;
    const near = moments.slice(lo, hi).filter((x) => x !== m).sort((a, b) => a.level - b.level);
    if (near.length < ENOUGH_MOMENTS || skip(m.i / hz)) continue;
    const all = near.reduce((s, x) => s + x.weight, 0);
    const by = (share: number): number => { let sum = 0; return (near.find((x) => (sum += x.weight) >= share * all) ?? near[near.length - 1]).level; };
    const room = by(0.5), length = (m.j - m.i) / hz;
    rooms.push(room);
    const spot = { start: m.i / hz, end: m.j / hz, level: m.level, room };
    const drop = m.i > 0 ? level[m.i - 1] - level[m.i + 1] : 0, rise = m.j < level.length ? level[m.j] - level[m.j - 2] : 0;
    if (length >= HOLE_S && m.level <= room - HOLE_DB && m.level <= by(0.1) - UNDER_QUIETEST_DB && room >= ROOM_HEARD_DB && Math.min(drop, rise) >= EDGE_DB) out.holes.push(spot);
    if (length >= NOISE_S && m.level >= room + NOISE_DB && deviation(under.subarray(m.i, m.j)) < STEADY_DB) out.noise.push(spot);
  }
  if (rooms.length > 0) out.level = percentile(rooms, 0.5);
  return out;
}
