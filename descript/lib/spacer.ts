/**
 * spacer.ts — the silent clip that holds time open.
 *
 * A spacer is a clip with no media and gain 0: it takes up its duration on the clock of the
 * track or composition that holds it and plays nothing. A redact leaves one where the words
 * were, an inserted pause is one, and so is the gap a music bed plays through. A muted media
 * clip (it has a mediaRefId, at gain 0) is not a spacer: its picture and words are still there.
 *
 * Type-only imports keep this safe for the browser bundle.
 */

import { asRef, recordedLen, type PlayDur } from "./clock-types.js";
import type { SpacerSpec } from "./store/types.js";

/** A spacer `duration` seconds long (it has speed 1, so its stored length is what it plays).
 *  suppressAutoMerge keeps Descript from folding it into
 *  the clips beside it. */
export const spacerSpec = (duration: PlayDur): SpacerSpec => ({ mediaRefId: undefined, offset: asRef(0), duration: recordedLen(duration, 1), gain: 0, suppressAutoMerge: true });

/** Is this audio segment (a stored clip's, or a TauSpec) a spacer? No segment at all is not
 *  one, and neither is a no-media segment whose gain is missing (that means 1) or not 0. */
export const isSpacer = (a: { mediaRefId?: string; gain?: number } | undefined): boolean => !a?.mediaRefId && (a?.gain ?? 1) === 0;
