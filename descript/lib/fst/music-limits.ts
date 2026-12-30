/**
 * music-limits.ts — how loud music is to be beside the voice, and how far off that is said. The one table of it.
 *
 *   out     by kind of music, what `descript music add` aims for and the range `comp-music-level` leaves alone
 *   not     measuring any of it (lib/audio/music-levels.ts), or saying it (music-levels.ts)
 *
 * All in dB beside the voice near the bed, as heard. The ranges were set around the beds one listener liked, so that
 * none of them is named: alone −3.9 to −6.6 in any stretch, under talk −8.8 to −12.4 in any 8 s, and steps of up to
 * 4.1 where one recording follows another. Both kinds have the same numbers until there are measurements to tell them apart.
 */

/** Whether the music is mostly bass, which a voice hides less of and small speakers more, or has a middle and top too. */
export type MusicKind = "bass" | "full";
export interface Range { least: number; most: number }
export interface KindLimits {
  /** what `music add` aims for where a score does not say */
  aim: { alone: number; under: number };
  /** where the talk is silent, and under it: outside of this is said */
  alone: Range;
  under: Range;
}

export const MUSIC_LEVELS: Readonly<Record<MusicKind, KindLimits>> = {
  bass: { aim: { alone: -5.5, under: -10 }, alone: { least: -8, most: -3 }, under: { least: -13.5, most: -8 } },
  full: { aim: { alone: -5.5, under: -10 }, alone: { least: -8, most: -3 }, under: { least: -13.5, most: -8 } },
};
/** Music with this much of its energy in the low octaves (lib/audio/low-share.ts) is bass. Bass riffs have 0.29 to 0.50
 *  there, a lead 0.1. */
export const BASS_FROM = 0.25;
export const kindOf = (low: number): MusicKind => (low >= BASS_FROM ? "bass" : "full");

/** s — the talk is silent for this long before the music comes up, and the change takes `ramp`. */
export const MUSIC_TIMES = { quiet: 1.3, ramp: 0.45 } as const;
/** dB — one piece this much louder or quieter than the piece before it, under a volume line that stays where it is. */
export const STEP_MOST = 4.5;
/** dB — bars this far from the rest of their recording are named when a score is built. */
export const PHRASE_MOST = 2.5;
