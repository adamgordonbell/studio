/**
 * music-limits.ts — how loud music is to be beside the voice, and how far off that is said. The one table of it.
 *
 *   out     by kind of music, what `descript music add` aims for and the range `comp-music-level` leaves alone
 *   not     measuring any of it (lib/audio/music-levels.ts), or saying it (music-levels.ts)
 *
 * All in dB beside the voice near the bed, as heard. From 165 beds in 28 published episodes of several shows (Dec 2026):
 * the aim is about the middle, the range about what most of them keep to. Bass and fuller music are alike alone; under
 * talk fuller music sits about 5 dB lower, as its middle and top cover words. The beds one listener liked are all inside.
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
  bass: { aim: { alone: -5.5, under: -10.5 }, alone: { least: -9, most: -3 }, under: { least: -13, most: -7 } },
  full: { aim: { alone: -5, under: -15 }, alone: { least: -12, most: 0 }, under: { least: -20, most: -10 } },
};
/** Music with this much of its energy under 250 Hz (lib/audio/low-share.ts) is bass. Solo bass has 0.8 to 0.99 there,
 *  whole songs 0.59 to 0.78, a marimba 0.6, a piano or a lead less than 0.4. */
export const BASS_FROM = 0.8;
export const kindOf = (low: number): MusicKind => (low >= BASS_FROM ? "bass" : "full");

/** s — the talk is silent for this long before the music comes up, and the change takes `ramp`. */
export const MUSIC_TIMES = { quiet: 1.3, ramp: 0.45 } as const;
/** dB — one piece this much louder or quieter than the piece before it, under a volume line that stays where it is. */
export const STEP_MOST = 4;
/** dB — bars this far from the rest of their recording are named when a score is built. */
export const PHRASE_MOST = 2.5;
