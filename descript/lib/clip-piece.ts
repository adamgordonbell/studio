/**
 * clip-piece.ts — a span of an existing clip, as the spec that replaces it.
 *
 * A trim, a cut, a redact and their reverts all rewrite a clip as one or more spans of the same
 * recording. `makeTau` builds each new clip from its spec alone, so what the spec leaves out
 * comes out at its default: a piece plays the clip's recording at the clip's speed and gain, and
 * is muted (`isBlocked`) if the clip is. Text is left out as well, so applyEdits carves it for
 * the piece's own span. The rest of what a piece keeps (`effects`, `channels`, `ignoreAlignment`,
 * the fades) applyEdits gives it from the clip it replaces (`keptByPieces`), whoever wrote the spec.
 *
 * Edits that carry something else spell out their own spec: a strike sets the mute flag, a word
 * patch plays one piece at gain 0, a silence speed-up changes the speed.
 *
 * Type-only imports keep this safe for the browser bundle.
 */

import { plus } from "./clock-types.js";
import type { RefT } from "./clock-types.js";
import { isRecordingSpec, type RecordingSpec, type TauSpec } from "./store/types.js";
import type { AudioSegment, Tau, TimedTau } from "./types.js";
import { effectsOfPiece } from "./clip-effects.js";

/** `duration` seconds from `offset` of the recording clip `a` plays (`a` is the audio segment).
 *  `clip` is the clip `a` belongs to: the mute flag is on it, not on the segment. A composition
 *  clip must be passed; a track clip need not be, since only composition clips are ever muted.
 *  The span may reach past the clip, as when a trim is dragged outward. suppressAutoMerge keeps
 *  Descript from folding the piece into the clips beside it. */
export const pieceOf = <A extends { mediaRefId?: string; speed?: number; gain?: number }>(a: A, offset: RefT, duration: number, clip: { isBlocked?: boolean } = {}): TauSpec & { mediaRefId: A["mediaRefId"]; offset: RefT; duration: number } => ({
  mediaRefId: a.mediaRefId,
  offset,
  duration,
  speed: a.speed ?? 1,
  gain: a.gain ?? 1,
  suppressAutoMerge: true,
  ...(clip.isBlocked ? { isBlocked: true } : {}),
});

/** What `playsDifferently` and `joinChanges` read of a clip: a stored one or a recorded one. */
type JoinedClip = Pick<Tau, "isBlocked" | "ignoreAlignment"> & {
  audioSegment?: Partial<Pick<AudioSegment, "speed" | "gain" | "channels">>;
  defaultSpeaker?: { speakerId?: string };
};

/** What differs in how two clips play their recording, or null: struck or not, the speed, the gain.
 *  What is not stored is what the app takes it for: not struck, speed 1, gain 1. */
export function playsDifferently(a: JoinedClip, b: JoinedClip): string | null {
  const sa = a.audioSegment, sb = b.audioSegment;
  if (Boolean(a.isBlocked) !== Boolean(b.isBlocked)) return "differing isBlocked (one side muted)";
  if ((sa?.speed ?? 1) !== (sb?.speed ?? 1)) return "differing speed";
  if ((sa?.gain ?? 1) !== (sb?.gain ?? 1)) return "differing gain";
  return null;
}

/** What one clip in place of these two would change, or null when nothing: how they play, whose
 *  words they are, whether their text follows the recording, which of its channels they take. Fades
 *  and effects are the caller's: they sit on a clip's edges and span, not on the whole of it. */
export function joinChanges(a: JoinedClip, b: JoinedClip): string | null {
  const plays = playsDifferently(a, b);
  if (plays) return plays;
  if (a.defaultSpeaker?.speakerId !== b.defaultSpeaker?.speakerId) return "differing speaker";
  if (Boolean(a.ignoreAlignment) !== Boolean(b.ignoreAlignment)) return "differing ignoreAlignment";
  if (a.audioSegment?.channels !== b.audioSegment?.channels) return "differing channels";
  return null;
}

type Fades = Record<string, unknown>;
const IN = ["fadeInDuration", "fadeInShape", "headTransitionEffect"];
const OUT = ["fadeOutDuration", "fadeOutShape", "tailTransitionEffect"];

/** A clip's fades with only the sides asked for, copied; undefined when nothing is left. */
function fadeSides(fades: Fades | undefined, head: boolean, tail: boolean): Fades | undefined {
  const kept = Object.entries(fades ?? {}).filter(([k, v]) => v !== undefined && (head || !IN.includes(k)) && (tail || !OUT.includes(k)));
  return kept.length > 0 ? (JSON.parse(JSON.stringify(Object.fromEntries(kept))) as Fades) : undefined;
}

/** The fades of a clip made by joining `first` … `last` end to end: in as the first, out as the last. */
export const joinedFades = (first: Fades | undefined, last: Fades | undefined): Fades => ({ ...fadeSides(first, true, false), ...fadeSides(last, false, true) });

/** Does a fade cross the seam between two clips, the first's end or the second's start? */
export const fadeAtSeam = (a: Pick<AudioSegment, "audioFades" | "videoFades">, b: Pick<AudioSegment, "audioFades" | "videoFades">): boolean =>
  !!(fadeSides(a.audioFades, false, true) ?? fadeSides(a.videoFades, false, true) ?? fadeSides(b.audioFades, true, false) ?? fadeSides(b.videoFades, true, false));

/** Within this (s) a piece reaches its clip's edge. Far under the shortest cut (MIN_TRIM_DUR). */
const EDGE = 1e-4;

/** What a piece keeps of its clip besides what its spec says. */
export type KeptFields = Pick<TauSpec, "effects" | "channels" | "ignoreAlignment" | "audioFades" | "videoFades">;

/**
 * What each piece keeps of the clip it is cut from, as the Descript app does it
 * (docs/document-format.md, "Splitting and trimming a clip"): the effects (lib/clip-effects.ts),
 * `channels` and `ignoreAlignment` on every piece; the fade-in on the piece that holds the clip's
 * start and the fade-out on the one that holds its end, none on a cut side. When no piece holds an
 * edge, it was cut off and its fade is gone, unless `trim`: the edge was moved, and the outermost
 * piece has it (a silence that took the edge's place has not). `specs` is everything the clip is replaced by, silences
 * included; one that plays another recording, or none of the clip's own span (another take of the
 * line), is no piece of it and keeps none of the three. The effects have the clip's ids on every piece: applyEdits
 * leaves them on the first and gives the others new ones.
 */
export function keptByPieces(clip: Pick<Tau, "audioSegment" | "ignoreAlignment">, specs: TauSpec[], trim = false): KeptFields[] {
  const a = clip.audioSegment;
  const isPiece = (s: TauSpec): s is RecordingSpec => !!a?.mediaRefId && isRecordingSpec(s, a.mediaRefId);
  if (!a || !specs.some(isPiece)) return specs.map(() => ({}));
  const lo = a.offset, hi = plus(a.offset, a.duration);
  const holds = (s: TauSpec, t: RefT): s is RecordingSpec => isPiece(s) && s.offset <= t + EDGE && s.offset + s.duration >= t - EDGE;
  // the first piece to start at the clip's start or run over it, the last to end at its end or run over it
  const starts = specs.findIndex((s) => holds(s, lo) && s.offset + s.duration > lo + EDGE);
  const ends = specs.map((s) => holds(s, hi) && s.offset < hi - EDGE).lastIndexOf(true);
  const head = starts >= 0 ? starts : trim ? 0 : -1;
  const tail = ends >= 0 ? ends : trim ? specs.length - 1 : -1;
  return specs.map((s, i) => {
    if (!isPiece(s)) return {};
    const audioFades = fadeSides(a.audioFades, i === head, i === tail);
    const videoFades = fadeSides(a.videoFades, i === head, i === tail);
    const plays = s.offset < a.offset + a.duration && s.offset + s.duration > a.offset;
    return {
      ...(a.effects?.length && plays ? { effects: effectsOfPiece(a, s.offset, s.duration) } : {}),
      ...(a.channels && plays ? { channels: a.channels } : {}),
      ...(clip.ignoreAlignment && plays ? { ignoreAlignment: true } : {}),
      ...(audioFades ? { audioFades } : {}),
      ...(videoFades ? { videoFades } : {}),
    };
  });
}

/**
 * The fades of clip `host` once an undo has grown it into `specs` (the pieces it becomes): its own
 * on the edges it had, and those of `was`, the clip a cut took it from, on an edge of that clip it
 * now reaches again. Only what the host itself did not hold comes from `was`: a fade changed since
 * stays changed.
 */
export function fadesGivenBack(was: AudioSegment, host: TimedTau, specs: TauSpec[]): Pick<TauSpec, "audioFades" | "videoFades">[] {
  const h = host.audioSegment;
  const head = h.offset > was.offset + EDGE;
  const tail = h.offset + h.duration < was.offset + was.duration - EDGE;
  const own = keptByPieces(host, specs);
  return keptByPieces({ audioSegment: was }, specs).map((k, i) => {
    const audioFades = { ...fadeSides(k.audioFades, head, tail), ...own[i].audioFades };
    const videoFades = { ...fadeSides(k.videoFades, head, tail), ...own[i].videoFades };
    return { ...(Object.keys(audioFades).length ? { audioFades } : {}), ...(Object.keys(videoFades).length ? { videoFades } : {}) };
  });
}
