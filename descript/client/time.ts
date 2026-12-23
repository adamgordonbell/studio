/**
 * time.ts — the FST client's clock types. They ARE lib/clock-types.ts (one set of brands
 * for the server and the client), re-exported here so client modules have one import.
 *
 * Where each shows up in the client:
 *   SeqT   — fold-lane x-axis, /peaks, /labels, refClips, srcWords  (the combined sequence clock)
 *   CompT  — composition output; headC, foldSel, /audio c0/c1
 *   RefT   — a clip's own clock; /audition s0/s1, trim toSrcTime
 *   TrackT — one speaker's recording; a track-clock finding's span, redact
 *
 * Conversions go through the coordinate-clock hops (resolve/toOutput/toSource in
 * lib/coordinate-clock.ts) — never bare arithmetic across clocks.
 */
import type { Clocked } from "../lib/clock-types.js";

export type { TrackT, SeqT, CompT, RefT, Clocked } from "../lib/clock-types.js";
export { asTrack, asSeq, asComp, asRef, plus, earlier, later, between } from "../lib/clock-types.js";

/** Strip the brand back to a plain number (a URL query param, a duration sum). Explicit, so
 *  an un-branding is visible. */
export const unbrand = (t: Clocked): number => t as number;
