/**
 * comp-pause.ts — a pause put into a composition where two of its clips meet.
 *
 *   in      a composition, a place in it (a composition time, or the clip on one side), a length;
 *           for the report, how loud each track is
 *   out     the join meant, or why there is not exactly one; the edit; what is heard on both sides
 *   owns    which places take a pause, how long one may be, and what counts as quiet in the report
 *   not     the silent clip itself (lib/spacer.ts), its undo (`invertGaps`, lib/fst/action-log.ts)
 *
 * The pause is a gap: a clip with a length and no recording, as the app's own "Add gap clip" makes.
 * docs/edits-and-undo.md ("A pause in a composition") says why it is not quiet tape.
 */
import { seqToTrack, sceneClocks } from "./audio/track-clock.js";
import type { TrackEnergy } from "./audio/resolve-energy.js";
import { plus, refAsSeq, type CompT, type PlayDur, type RefT } from "./clock-types.js";
import { clipName } from "./clip-name.js";
import { compPlaces, isActiveAudioTau, type PlacedClip } from "./coordinate-clock.js";
import { trackSpeakerName } from "./address.js";
import { Refused } from "./refused.js";
import { spacerSpec } from "./spacer.js";
import type { Edit } from "./store/types.js";
import type { ResolvedComposition, ResolvedProject, Tau } from "./types.js";
import { formatTimeHundredths } from "./utils.js";

/** s — shorter is no pause to the ear; longer is a hole in a conversation, not a breath. */
export const PAUSE_MIN_S = 0.1;
export const PAUSE_MAX_S = 5;
/** s — how far a typed time may be from the join it means: times are read off a screen, to a tenth. */
export const JOIN_REACH_S = 0.15;

/** The length a space gets when `wanted` is asked for: to a hundredth, and none under the least there is.
 *  `now`: how long it is already; the app makes longer ones than this does, and those may only get shorter. */
export function spaceLength(wanted: PlayDur, now: PlayDur = 0): PlayDur {
  const s = Math.round(wanted * 100) / 100;
  return s < PAUSE_MIN_S ? 0 : Math.min(s, Math.max(PAUSE_MAX_S, now));
}

/** Where two clips meet. */
export interface Join {
  at: CompT;
  before: PlacedClip<CompT>;
  after: PlacedClip<CompT>;
}

/** The places where one clip ends and the next that takes time starts. */
function joinsOf(rc: ResolvedComposition): Join[] {
  const timed = compPlaces(rc.taus).filter((p) => p.end > p.start);
  return timed.slice(1).map((after, i) => ({ at: after.start, before: timed[i], after }));
}

/** The words of a recording, on its own clock. */
export const wordsOfRef = (project: ResolvedProject, ref: string) =>
  project.sequenceWordsById.get(ref) ?? project.tracks.find((t) => t.mediaRef.id === ref)?.formattedWords ?? [];

/** The word of recording `ref` that `at` is inside of, when there is one. */
export const wordInside = (project: ResolvedProject, ref: string, at: RefT): string | undefined =>
  wordsOfRef(project, ref).find((w) => w.startTime < at - 1e-3 && w.endTime > at + 1e-3)?.bare;

/** A word a join stands inside: the recording runs on across it, and the word with it. */
function wordAcross(project: ResolvedProject, { before, after }: Join): string | undefined {
  const a = before.tau.audioSegment, b = after.tau.audioSegment;
  if (!a?.mediaRefId || !b || a.mediaRefId !== b.mediaRefId) return undefined;
  const cut = plus(a.offset, a.duration);
  return Math.abs(b.offset - cut) > 1e-3 ? undefined : wordInside(project, a.mediaRefId, cut);
}

/** `join`, if a pause may go there. */
function open(project: ResolvedProject, join: Join): Join {
  const where = formatTimeHundredths(join.at);
  for (const { tau, start, end } of [join.before, join.after]) {
    if (!tau.audioSegment?.mediaRefId) throw new Refused(`there is a pause at ${where} already: clip ${clipName(tau.id)}, ${(end - start).toFixed(2)} s. For another length, remove it first`);
  }
  const word = wordAcross(project, join);
  if (word !== undefined) throw new Refused(`${where} is inside the word "${word}", which runs on from one clip into the next`);
  return join;
}

/** The join at a composition time. A time inside a clip is refused, naming the joins around it. */
export function joinAt(project: ResolvedProject, rc: ResolvedComposition, at: CompT): Join {
  const joins = joinsOf(rc);
  const near = joins.filter((j) => Math.abs(j.at - at) <= JOIN_REACH_S);
  if (near.length === 1) return open(project, near[0]);
  const said = (j: Join) => `${formatTimeHundredths(j.at)} (before clip ${clipName(j.after.tau.id)})`;
  if (near.length > 1) throw new Refused(`${formatTimeHundredths(at)} could be any of ${near.length} joins: ${near.map(said).join(", ")}. Name the clip instead of the time`);
  const last = joins.filter((j) => j.at < at).at(-1), next = joins.find((j) => j.at > at);
  const inside = compPlaces(rc.taus).find((p) => p.start < at && p.end > at);
  const around = [last, next].flatMap((j) => (j ? [said(j)] : []));
  throw new Refused(`${formatTimeHundredths(at)} is ${inside ? `inside clip ${clipName(inside.tau.id)}` : "not between two clips"}, and a pause goes where two clips meet${around.length ? `: the nearest are ${around.join(" and ")}` : ""}`);
}

/** The join on one side of a clip. */
export function joinBeside(project: ResolvedProject, rc: ResolvedComposition, tau: Tau, side: "before" | "after"): Join {
  const join = joinsOf(rc).find((j) => (side === "before" ? j.after : j.before).tau.id === tau.id);
  if (!join) throw new Refused(`nothing plays ${side} clip ${clipName(tau.id)}: a pause goes where two clips meet`);
  return open(project, join);
}

/** The edit. It is hung on the clip after the pause, so a heading or a card on that clip goes with it,
 *  and it names no time, so nothing about it depends on what an earlier edit moved. */
export function pauseEdits(rc: ResolvedComposition, join: Join, seconds: PlayDur): Edit[] {
  const now = joinsOf(rc).find((j) => j.after.tau.id === join.after.tau.id);
  if (now?.before.tau.id !== join.before.tau.id) throw new Refused(`clips ${clipName(join.before.tau.id)} and ${clipName(join.after.tau.id)} no longer meet: an earlier edit of the batch changed that`);
  return [{ type: "insertTaus", beforeTauId: join.after.tau.id, newTaus: [spacerSpec(seconds)] }];
}

// ─── what is heard there ────────────────────────────────────────────────────

/** dB — a frame quieter than this on every track is quiet: under speech and breath, over room noise. */
const QUIET_DB = -45;
/** dB — between words, a recording louder than this has a room one can hear: the gap sounds like a hole. */
const ROOM_DB = -60;
/** s — how far from the join the room is listened for, and how much beside it is measured. */
const ROOM_S = 5, EDGE_S = 0.1;
/** Sound this loud in the last or first hundredths of a clip is cut off there, not dying away. */
const CUT_DB = -40, CUT_S = 0.02;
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
  const run = (side: Map<string, number>[]): PlayDur => { const n = side.findIndex((f) => loudest(f) >= QUIET_DB); return (n < 0 ? side.length : n) * STEP; };
  const edge = (side: Map<string, number>[], name: string, over = EDGE_S) => {
    const near = side.slice(0, Math.round(over / STEP)).map((f) => f.get(name) ?? 0);
    return db(Math.sqrt(near.reduce((s, x) => s + x * x, 0) / Math.max(1, near.length)));
  };
  const names = [...new Set([...left.slice(0, 1), ...right.slice(0, 1)].flatMap((f) => [...f.keys()]))];
  const still = [...left, ...right].map(loudest).filter((l) => l < QUIET_DB).sort((a, b) => a - b);
  return {
    quiet: [run(left), run(right)],
    tracks: names.map((name) => ({ name, before: edge(left, name), after: edge(right, name) })),
    cut: [Math.max(...names.map((n) => edge(left, n, CUT_S))), Math.max(...names.map((n) => edge(right, n, CUT_S)))],
    room: still.length * STEP >= EDGE_S ? still[Math.floor(still.length / 2)] : undefined,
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
  else if (heard.room > ROOM_DB) lines.push(`          NOTE the quiet near here is ${said(heard.room)}: a room one can hear, so the gap (digital silence) may sound like a hole. Listen to it`);
  else lines.push(`          the quiet near here is ${said(heard.room)}, close to the digital silence of the gap; no tape is borrowed`);
  const loud = ([["the clip before stops", heard.cut[0]], ["the clip after starts", heard.cut[1]]] as const).filter(([, l]) => l > CUT_DB);
  if (loud.length > 0) lines.push(`          NOTE ${loud.map(([what, l]) => `${what} at ${said(l)}`).join(", ")}: sound cut off there is masked now and will be bare beside silence. Listen to it`);
  return lines;
}
