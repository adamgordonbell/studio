/**
 * clip-piece.ts — a span of an existing clip, as the spec that replaces it.
 *
 * A trim, a cut, a redact and their reverts all rewrite a clip as one or more spans of the same
 * recording. `makeTau` builds each new clip from its spec alone, so what the spec leaves out
 * comes out at its default: a piece plays the clip's recording at the clip's speed and gain, is
 * muted (`isBlocked`) if the clip is, and does not carry its fades. Its effects go to one piece
 * only (`withClipEffects`). Text is left out as well, so applyEdits carves it for the piece's
 * own span.
 *
 * Edits that carry something else spell out their own spec: a line swap keeps the effects, a
 * strike sets the mute flag, a word patch plays one piece at gain 0, a silence speed-up changes the speed.
 *
 * Type-only imports keep this safe for the browser bundle.
 */

import type { TauSpec } from "./store/types.js";
import type { Effect } from "./types.js";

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
