/**
 * comp-pause-heard.ts — what is heard on both sides of a pause, for the report made before it is put in.
 *
 *   in      a join of a composition (lib/comp-pause.ts), a length, how loud each track is
 *   out     the quiet, the levels and the room there, and the lines that say so
 *   owns    what counts as quiet in the report
 *   not     where a pause goes, how long one may be, the edit (lib/comp-pause.ts)
 */
import { trackSpeakerName } from "./address.js";
import type { TrackEnergy } from "./audio/resolve-energy.js";
import { seqToTrack, sceneClocks } from "./audio/track-clock.js";
import { clipName } from "./clip-name.js";
import { plus, refAsSeq, type PlayDur, type RefT } from "./clock-types.js";
import type { Join } from "./comp-pause.js";
import { levelShift, loudDb, quietDb } from "./energy-db.js";
import { compPlaces, isActiveAudioTau } from "./coordinate-clock.js";
import type { ResolvedComposition, ResolvedProject, Tau } from "./types.js";
import { formatTimeHundredths } from "./utils.js";

// A frame is quiet when it is under `quietDb` on every track: under speech and breath, over room noise.
/** dB — between words, a recording louder than this has a room one can hear: the gap sounds like a hole.
 *  On a track at the normal level, as energy-db.ts has it; on another it goes with the voice too. */
const ROOM_DB = -60;
/** s — how far from the join the room is listened for, and how much beside it is measured. */
const ROOM_S = 5, EDGE_S = 0.1;
/** s — sound that is loud (`loudDb`) this close to the edge of a clip is cut off there, not dying away. */
const CUT_S = 0.02;
/** s — the step of a level. */
const STEP = 0.01;

const db = (rms: number): number => Math.max(-100, 20 * Math.log10(rms || 1e-9));

export interface Heard {
  /** s of quiet on every track, up to the join and on from it */
  quiet: [PlayDur, PlayDur];
  /** dB on each track in the tenth of a second on each side */
  tracks: { name: string; before: number; after: number }[];
  /** dB of the loudest track right at the cut, on each side */
  cut: [number, number];
  /** dB of the quiet stretches near the join, the middle one; undefined when there are none */
  room: number | undefined;
  /** the room is one a listener can hear */
  roomHeard: boolean;
  /** sound is cut off on each side */
  cutOff: [boolean, boolean];
}

/** How loud each track of the clips around a join is; undefined where that is not known. */
export function heardAround(project: ResolvedProject, rc: ResolvedComposition, join: Join, energy: readonly TrackEnergy[]): Heard | undefined {
  const clocks = sceneClocks(project);
  const byName = new Map(energy.map((e) => [e.name, e]));
  /** the tracks a recording is made of, each read at a moment of it */
  const reads = (ref: string) => {
    const seq = project.sequences.find((s) => s.mediaRef.id === ref);
    const tracks = seq?.tracks ?? project.tracks.filter((t) => t.mediaRef.id === ref);
    return tracks.map((t) => {
      const name = trackSpeakerName(project, t), e = name && byName.get(name), segs = name && clocks.get(name);
      if (!e || !segs) return undefined;
      return { name: String(name), at: (s: RefT): number => { const at = seq ? seqToTrack(segs, refAsSeq(s)) : s; return at === null ? 0 : e.rms[Math.floor(at * e.hz)] ?? 0; } };
    });
  };
  /** levels by track, a step at a time, away from the join; the clips after the first are the room's */
  const walk = (way: -1 | 1) => {
    const places = compPlaces(rc.taus).filter((p) => p.end > p.start);
    const first = places.findIndex((p) => p.tau.id === (way < 0 ? join.before : join.after).tau.id);
    const out: Map<string, number>[] = [];
    for (let i = first; places[i] && out.length * STEP < ROOM_S; i += way) {
      const { tau } = places[i];
      if (!isActiveAudioTau(tau)) continue;
      const { offset, duration, mediaRefId, speed = 1 } = tau.audioSegment;
      const muted = (tau.audioSegment.gain ?? 1) <= 0;
      const tracks = reads(mediaRefId);
      if (tracks.length === 0 || tracks.includes(undefined)) return undefined;
      for (let s = (STEP * speed) / 2; s < duration && out.length * STEP < ROOM_S; s += STEP * speed) {
        const at = plus(offset, way < 0 ? duration - s : s);
        out.push(new Map(tracks.flatMap((t) => (t ? [[t.name, muted ? 0 : t.at(at)] as const] : []))));
      }
    }
    return out;
  };
  const [left, right] = [walk(-1), walk(1)];
  if (!left || !right) return undefined;
  const loudest = (f: Map<string, number>) => db(Math.max(...f.values()));
  /** what is quiet, loud, and a room one can hear, on each track */
  const barsOf = (e: { rms: Float64Array | readonly number[] }) => ({ quiet: quietDb(e), loud: loudDb(e), room: ROOM_DB + levelShift(e) });
  const bars = new Map(energy.map((e) => [String(e.name), barsOf(e)])), normal = barsOf({ rms: [] });
  const bar = (name: string) => bars.get(name) ?? normal;
  const isQuiet = (f: Map<string, number>) => [...f].every(([name, x]) => db(x) < bar(name).quiet);
  const run = (side: Map<string, number>[]): PlayDur => { const n = side.findIndex((f) => !isQuiet(f)); return (n < 0 ? side.length : n) * STEP; };
  const edge = (side: Map<string, number>[], name: string, over = EDGE_S) => {
    const near = side.slice(0, Math.round(over / STEP)).map((f) => f.get(name) ?? 0);
    return db(Math.sqrt(near.reduce((s, x) => s + x * x, 0) / Math.max(1, near.length)));
  };
  const names = [...new Set([...left.slice(0, 1), ...right.slice(0, 1)].flatMap((f) => [...f.keys()]))];
  const still = [...left, ...right].filter(isQuiet).sort((a, b) => loudest(a) - loudest(b));
  const middle = still.length * STEP >= EDGE_S ? still[Math.floor(still.length / 2)] : undefined;
  const cutOff = (side: Map<string, number>[]) => names.some((n) => edge(side, n, CUT_S) > bar(n).loud);
  return {
    quiet: [run(left), run(right)],
    tracks: names.map((name) => ({ name, before: edge(left, name), after: edge(right, name) })),
    cut: [Math.max(...names.map((n) => edge(left, n, CUT_S))), Math.max(...names.map((n) => edge(right, n, CUT_S)))],
    room: middle && loudest(middle),
    roomHeard: !!middle && [...middle].some(([name, x]) => db(x) > bar(name).room),
    cutOff: [cutOff(left), cutOff(right)],
  };
}

const said = (level: number): string => (level <= -90 ? "silent" : `${level.toFixed(0)} dB`);
const tail = (s: string): string => (s.length > 60 ? `…${s.slice(-59)}` : s), head = (s: string): string => (s.length > 60 ? `${s.slice(0, 59)}…` : s);

/** The report of one pause, before it is made. */
export function describePause(join: Join, seconds: PlayDur, heard?: Heard): string[] {
  const words = ({ tau }: { tau: Tau }) => tau.text.string.replace(/\s+/g, " ").trim() || "(no words)";
  const lines = [
    `pause   ${seconds.toFixed(2)} s at ${formatTimeHundredths(join.at)}, between ${clipName(join.before.tau.id)} and ${clipName(join.after.tau.id)}`,
    `          before: ${tail(words(join.before))}`,
    `          after:  ${head(words(join.after))}`,
  ];
  if (!heard) return [...lines, "          quiet there: not measured (the audio of a track could not be had)"];
  const [l, r] = heard.quiet;
  lines.push(
    `          quiet there now ${(l + r).toFixed(2)} s (${l.toFixed(2)} before the cut, ${r.toFixed(2)} after); with the pause ${(l + r + seconds).toFixed(2)} s`,
    `          beside the cut: ${heard.tracks.map((t) => `${t.name} ${said(t.before)} | ${said(t.after)}`).join(";  ")}`,
  );
  if (heard.room === undefined) lines.push("          the room: no quiet near here to compare the gap with");
  else if (heard.roomHeard) lines.push(`          NOTE the quiet near here is ${said(heard.room)}: a room one can hear, so the gap (digital silence) may sound like a hole. Listen to it`);
  else lines.push(`          the quiet near here is ${said(heard.room)}, close to the digital silence of the gap; no tape is borrowed`);
  const loud = ([["the clip before stops", heard.cut[0]], ["the clip after starts", heard.cut[1]]] as const).filter((_, i) => heard.cutOff[i]);
  if (loud.length > 0) lines.push(`          NOTE ${loud.map(([what, l]) => `${what} at ${said(l)}`).join(", ")}: sound cut off there is masked now and will be bare beside silence. Listen to it`);
  return lines;
}
