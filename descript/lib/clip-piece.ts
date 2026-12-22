/**
 * clip-piece.ts — a span of an existing clip, as the spec that replaces it.
 *
 * A trim, a cut, a redact and their reverts all rewrite a clip as one or more spans of the same
 * recording. `makeTau` builds each new clip from its spec alone, so what the spec leaves out
 * comes out at its default: a piece plays the clip's recording at the clip's speed and gain, and
 * is muted (`isBlocked`) if the clip is. Its effects go to one piece only (`withClipEffects`).
 * Text is left out as well, so applyEdits carves it for the piece's own span. The rest of what a
 * piece keeps (`channels`, `ignoreAlignment`, the fades) applyEdits gives it from the clip it
 * replaces (`keptByPieces`), whoever wrote the spec.
 *
 * Edits that carry something else spell out their own spec: a line swap keeps the effects, a
 * strike sets the mute flag, a word patch plays one piece at gain 0, a silence speed-up changes the speed.
 *
 * Type-only imports keep this safe for the browser bundle.
 */

import type { TauSpec } from "./store/types.js";
import type { AudioSegment, Effect, Tau } from "./types.js";

/** `duration` seconds from `offset` of the recording clip `a` plays (`a` is the audio segment).
 *  `clip` is the clip `a` belongs to: the mute flag is on it, not on the segment. A composition
 *  clip must be passed; a track clip need not be, since only composition clips are ever muted.
 *  The span may reach past the clip, as when a trim is dragged outward. suppressAutoMerge keeps
 *  Descript from folding the piece into the clips beside it. */
export const pieceOf = (a: { mediaRefId?: string; speed?: number; gain?: number }, offset: number, duration: number, clip: { isBlocked?: boolean } = {}): TauSpec => ({
  mediaRefId: a.mediaRefId,
  offset,
  duration,
  speed: a.speed ?? 1,
  gain: a.gain ?? 1,
  suppressAutoMerge: true,
  ...(clip.isBlocked ? { isBlocked: true } : {}),
});

/** The pieces a clip is replaced by, with its effects on the first, which keeps the clip's id
 *  (applyEdits), and on no other: two effects with one id make Descript refuse every edit in the
 *  project (lib/effects.ts). Not for a track clip with a span of it silenced (a redact): its undo
 *  joins the pieces again, and clips carrying effects are never joined (tau-contiguous-split).
 *  A silence inserted between two pieces is taken out without joining them, so there it is used. */
export const withClipEffects = (a: { effects?: Effect[] }, pieces: TauSpec[]): TauSpec[] =>
  a.effects?.length ? pieces.map((p, i) => (i === 0 ? { ...p, effects: a.effects } : p)) : pieces;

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

/** What a piece keeps of its clip besides what its spec says. */
export type KeptFields = Pick<TauSpec, "channels" | "ignoreAlignment" | "audioFades" | "videoFades">;

/**
 * What each piece keeps of the clip it is cut from, as the Descript app does it
 * (docs/document-format.md, "Splitting and trimming a clip"): `channels` and `ignoreAlignment` on
 * every piece; the fade-in on the piece that starts where the clip did and the fade-out on the
 * one that ends where it did, none on a cut side. A clip replaced by one piece is a trim, and
 * keeps both, the moved edge's too. `specs` is everything the clip is replaced by, silences
 * included; one that plays another recording keeps nothing.
 */
export function keptByPieces(clip: Pick<Tau, "audioSegment" | "ignoreAlignment">, specs: TauSpec[]): KeptFields[] {
  const a = clip.audioSegment;
  const isPiece = (s: TauSpec) => !!a?.mediaRefId && s.mediaRefId === a.mediaRefId && s.offset !== undefined && s.duration !== undefined;
  if (!a || !specs.some(isPiece)) return specs.map(() => ({}));
  const near = (x: number, y: number) => Math.abs(x - y) < 1e-6;
  // No piece at the clip's own edge: the edge was trimmed, and the outermost piece has it, unless
  // a silence took its place there.
  const starts = specs.findIndex((s) => isPiece(s) && near(s.offset!, a.offset));
  const ends = specs.map((s) => isPiece(s) && near(s.offset! + s.duration!, a.offset + a.duration)).lastIndexOf(true);
  const head = starts >= 0 ? starts : 0;
  const tail = ends >= 0 ? ends : specs.length - 1;
  return specs.map((s, i) => {
    if (!isPiece(s)) return {};
    const audioFades = fadeSides(a.audioFades, i === head, i === tail);
    const videoFades = fadeSides(a.videoFades, i === head, i === tail);
    return {
      ...(a.channels ? { channels: a.channels } : {}),
      ...(clip.ignoreAlignment ? { ignoreAlignment: true } : {}),
      ...(audioFades ? { audioFades } : {}),
      ...(videoFades ? { videoFades } : {}),
    };
  });
}
