/**
 * clip-piece.ts — a span of an existing clip, as the spec that replaces it.
 *
 * A trim, a cut, a redact and their reverts all rewrite a clip as one or more spans of the same
 * recording. `makeTau` builds each new clip from its spec alone, so what the spec leaves out
 * comes out at its default: a piece plays the clip's recording at the clip's speed and gain, and
 * does not carry its mute flag (`isBlocked`), effects or fades. Text is left out as well, so
 * applyEdits carves it for the piece's own span.
 *
 * Edits that carry something else spell out their own spec: a line swap and a strike set the
 * mute flag and effects, a word patch plays one piece at gain 0, a silence speed-up changes the speed.
 *
 * Type-only imports keep this safe for the browser bundle.
 */

import type { TauSpec } from "./store/types.js";

/** `duration` seconds from `offset` of the recording clip `a` plays (`a` is the audio segment).
 *  The span may reach past the clip, as when a trim is dragged outward. suppressAutoMerge keeps
 *  Descript from folding the piece into the clips beside it. */
export const pieceOf = (a: { mediaRefId?: string; speed?: number; gain?: number }, offset: number, duration: number): TauSpec => ({
  mediaRefId: a.mediaRefId,
  offset,
  duration,
  speed: a.speed ?? 1,
  gain: a.gain ?? 1,
  suppressAutoMerge: true,
});
