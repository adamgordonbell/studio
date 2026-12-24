/**
 * levels.ts — how loud each speaker's track is over a stretch of the sequence, as edited and as recorded.
 *
 * In: a resolved project, its tracks' decoded files, a stretch of sequence time. Out: a LevelResponse, or
 * why there is none. Owns nothing. Must not know HTTP, or how it is printed (lib/level-text.ts).
 *
 * "As recorded" is on the sequence's clock too: a track's clips say which piece of the recording plays at
 * each instant, and under a silence the clips either side say which piece would (lib/fst/track-silences.ts).
 */
import { earlier, later, plus, type SeqT } from "../../lib/clock-types.js";
import { clip, trackSegs, type TrackSeg } from "../../lib/coordinate-clock.js";
import { trackMeta } from "../../lib/audio/resolve-energy.js";
import { PEAKS_CACHE_SR as SR, peaksFromArray, readMixWindow, type PeakMode } from "../../lib/audio/wav-peaks.js";
import { sequencesPlayed } from "../../lib/fst/goto.js";
import { laneWords } from "../../lib/fst/lane-words.js";
import { silencesOf } from "../../lib/fst/track-silences.js";
import type { LevelResponse, TrackLevel } from "../../lib/fst/routes.js";
import type { ResolvedComposition, ResolvedProject, ResolvedSequence, ResolvedTrack } from "../../lib/types.js";

/** More steps than this is a request for the audio itself. */
export const MOST_STEPS = 1000;

type Loud = { rms: number; peak: number };
/** What `segs` play of a file in [a, b), read as the lanes read it (`/peaks`): the loudest moment and the
 *  loudest sample, so that a short sound is not lost in a long step. Null when they play nothing there. */
function loud(file: string, segs: readonly TrackSeg[], a: SeqT, b: SeqT): Loud | null {
  const pieces = clip(segs, a, b).map((p) => readMixWindow([file], p.srcStart, p.srcEnd, SR));
  if (pieces.length === 0) return null;
  const most = (mode: PeakMode): number => Math.max(...pieces.flatMap((x) => peaksFromArray(x, 1, mode)[0].map(Math.abs)));
  return { rms: most("rms"), peak: most("peak") };
}

const round = (n: number): number => Number(n.toPrecision(3));

interface Asked {
  project: ResolvedProject;
  /** whose sequence is meant; null when none was named */
  comp: ResolvedComposition | null;
  /** a track's media ref → its decoded file */
  files: ReadonlyMap<string, string>;
  from: SeqT;
  to: SeqT;
  step: number;
  speaker: string | null;
}

export function levelsOf({ project, comp, files, from, to, step, speaker }: Asked): LevelResponse | { error: string } {
  if (!(from >= 0 && to > from)) return { error: "level needs a stretch: s0 from 0, and s1 after it" };
  if (!(step > 0)) return { error: "level needs a step above 0" };
  const steps = Math.ceil((to - from) / step - 1e-6);
  if (steps > MOST_STEPS) return { error: `that is ${steps} steps, and ${MOST_STEPS} is the most: a longer step, or a shorter stretch` };

  const nameOf = (t: ResolvedTrack): string => trackMeta(project, t, project.tracks.indexOf(t))?.name ?? t.scene.name ?? t.mediaRef.name ?? "?";
  const wanted = speaker?.toLowerCase();
  const has = (sq: ResolvedSequence): boolean => wanted === undefined || sq.tracks.some((t) => nameOf(t).toLowerCase() === wanted);
  const all = comp ? sequencesPlayed(project, comp) : project.sequences;
  const having = all.filter(has);
  if (having.length === 0) return { error: wanted === undefined ? "the composition plays no sequence" : `no speaker "${speaker}": there is ${all.flatMap((sq) => sq.tracks.map(nameOf)).join(", ") || "none"}` };
  if (!comp && having.length > 1) return { error: `the project has ${having.length} sequences, each with a clock of its own: name a composition that plays the one you mean` };
  const [sq] = having;

  const edges = Array.from({ length: steps }, (_, i) => [plus(from, i * step), earlier(plus(from, (i + 1) * step), to)] as const);
  const track = (t: ResolvedTrack): TrackLevel => {
    const taus = t.scene.timeline?.superTau?.taus ?? [];
    const file = files.get(t.mediaRef.id);
    const plays = trackSegs(taus);
    const silences = silencesOf(taus).filter((s) => s.end > from && s.start < to);
    const recording = [...plays, ...silences.flatMap((s) => (s.kind === "muted" ? [s.under] : []))].sort((a, b) => a.outStart - b.outStart);
    /** as edited, a stretch the track plays nothing in is silent; as recorded, there is nothing to say of it */
    const edited = (a: SeqT, b: SeqT, k: keyof Loud): number | null => (file === undefined ? null : round(loud(file, plays, a, b)?.[k] ?? 0));
    const recorded = (a: SeqT, b: SeqT, k: keyof Loud): number | null => {
      const l = file === undefined ? null : loud(file, recording, a, b);
      return l && round(l[k]);
    };
    return {
      speaker: nameOf(t),
      ...(file === undefined ? { noAudio: true as const } : {}),
      edited: edges.map(([a, b]) => edited(a, b, "rms")),
      recorded: edges.map(([a, b]) => recorded(a, b, "rms")),
      peak: { edited: edited(from, to, "peak"), recorded: recorded(from, to, "peak") },
      silences: silences.map((s) => {
        const [a, b] = [later(s.start, from), earlier(s.end, to)];
        return { from: a, to: b, kind: s.kind, edited: edited(a, b, "peak"), recorded: recorded(a, b, "peak") };
      }),
      words: laneWords(t, 0, sq.formattedWords).filter((w) => w.e > from && w.t < to).map((w) => ({ from: w.t, to: w.e, word: w.w, state: w.state })),
    };
  };
  return { sequence: sq.mediaRef.displayName ?? sq.mediaRef.name ?? "?", from, to, step, speakers: sq.tracks.filter((t) => wanted === undefined || nameOf(t).toLowerCase() === wanted).map(track) };
}
