/**
 * place-edges.ts — where each cut lands: the start and end of every clip that does not play straight
 * into the next.
 *
 * In: the merged clips, and the edge inputs (edge-inputs.ts). Out: the clips with their edges placed,
 * and every move, for the assembly check. How an edge is placed is start-edge.ts and end-edge.ts.
 * Knows nothing of the draft, the match or the headings. See docs/snap-cut-points.md.
 *
 * Each cut is judged on the KEPT speaker's own track, by the same post the cut lints use
 * (lib/snap-boundaries.ts), so the build and the lints cannot disagree. Every real cut is between two
 * stretches of tape that are not next to each other, so placing its two sides apart from one another
 * cannot make them overlap.
 */

import type { AssemblyDeviation } from "./assembly-verify.js";
import type { AudioClip, BuildClip } from "./build-clip.js";
import type { EdgeInputs, RecordingSound, VoiceSound } from "./edge-inputs.js";
import { edgeOf, runStages, unplaced, type EdgeState } from "./edge-sound.js";
import { END_STAGES } from "./end-edge.js";
import { START_STAGES } from "./start-edge.js";

type Moved = Omit<AssemblyDeviation, "mediaRefId">;
/** A stretch of tape a move added or took away, unless there is nothing in it. */
const stretch = (t0: number, t1: number, kind: Moved["kind"], side?: Moved["side"]): Moved[] => (t1 > t0 + 1e-6 ? [{ t0, t1, kind, ...(side && { side }) }] : []);

/** What a start's move did to what plays. The slide's own part is words taken back in on purpose. */
function startMoves(raw: number, { at, slid }: EdgeState): Moved[] {
  const settled = slid?.from ?? at;
  return [
    ...stretch(at, settled, "refine-loud-cuts", "start"),
    ...stretch(settled, raw, "start-expand"),
    ...stretch(raw, settled, "start-trim"),
  ];
}

/** The same of an end; after a slide comes the pause it took in. */
function endMoves(raw: number, { at, slid }: EdgeState): Moved[] {
  const settled = slid?.from ?? at;
  return [
    ...stretch(raw, settled, "trail-carry"),
    ...stretch(settled, raw, "end-trim"),
    ...(slid ? [...stretch(slid.from, slid.to, "refine-loud-cuts", "end"), ...stretch(slid.to, at, "trail-carry")] : []),
  ];
}

/** The sound of the recording a clip plays. */
function soundFor(edges: EdgeInputs, mediaRefId: string): RecordingSound {
  const voices = new Map<string, VoiceSound>();
  const add = (id: string, more: VoiceSound) => voices.set(id, { ...voices.get(id), ...more });
  for (const [id, level] of edges.trackSnap?.bySpeaker ?? []) add(id, { level });
  for (const [id, words] of edges.labelAnchors ?? []) add(id, { words });
  for (const [id, noise] of edges.labelNoise ?? []) add(id, { noise });
  return { mix: edges.snap?.get(mediaRefId), voices };
}

/** Each end that is a cut placed, and each start after one; an edge that plays on stays where the join put it. */
export function placeEdges(clips: readonly BuildClip[], edges: EdgeInputs): { clips: BuildClip[]; moved: AssemblyDeviation[] } {
  if (!edges.snap && !edges.trackSnap && !edges.labelAnchors) return { clips: [...clips], moved: [] };
  const sounds = new Map<string, RecordingSound>();
  const moved: AssemblyDeviation[] = [];
  const place = (c: AudioClip, before: BuildClip | undefined): AudioClip => {
    let sound = sounds.get(c.mediaRefId);
    if (!sound) sounds.set(c.mediaRefId, (sound = soundFor(edges, c.mediaRefId)));
    const rawEnd = c.offset + c.duration;
    const playedInto = before?.kind === "audio" && before.end === "plays-on";
    const start = playedInto ? unplaced(c.offset) : runStages(START_STAGES, c.offset, edgeOf(c.first, sound, edges.refine));
    const end = c.end === "plays-on" ? unplaced(rawEnd) : runStages(END_STAGES, rawEnd, edgeOf(c.last, sound, edges.refine));
    if (end.at <= start.at) return c;
    for (const m of [...startMoves(c.offset, start), ...endMoves(rawEnd, end)]) moved.push({ mediaRefId: c.mediaRefId, ...m });
    return { ...c, offset: start.at, duration: end.at - start.at };
  };
  return { clips: clips.map((c, i) => (c.kind === "audio" ? place(c, clips[i - 1]) : c)), moved };
}
