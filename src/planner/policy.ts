/**
 * Centralized policy: duration defaults, spring configs, and rendering conventions.
 * Both planner and renderer import from here — one place for all defaults.
 */

/** Camera zoom policy: breathing (slow zoom) and punch zoom defaults. */
export const CAMERA = {
  breathPeriodMs: 12000, // default full cycle (2 × 6000ms half-cycle from original)
  breathMinPeriodMs: 4000, // fastest full cycle (short segments compress toward this)
  breathMaxPeriodMs: 20000, // slowest full cycle (long segments stretch toward this)
  breathAmount: 0.1, // default amplitude
  breathMinAmount: 0.06, // minimum amplitude (long segments shrink toward this)
  breathCompressMs: 8000, // segments shorter than this start compressing
  breathStretchMs: 24000, // segments longer than this start stretching
  jumpCooldownMs: 300, // pause before breathing restarts after a jump cut
  jumpHoldDecayMs: 4000, // smooth cosine decay after jump-hold's hold period
  defaultJumpAmount: 0.2,
} as const;

/** Caption page grouping policy. */
export const CAPTIONS = {
  combineMs: 800, // group tokens within this window into one page
} as const;

/** List segment defaults. */
export const LIST = {
  defaultStyle: "bullet" as const,
  defaultLayout: "vertical" as const,
  leadMs: 500, // panel appears this long before first item
  trailMs: 2000, // fallback trail when no speech boundary found
  minDwellMs: 800, // minimum visible time after last item before exit starts
  exitMs: 500, // approximate exit animation duration (15 frames at 30fps)
} as const;

/** List section intro defaults. */
export const LIST_SECTION_INTRO = {
  durationMs: 5000,
} as const;

/** Verb run defaults (definition, gauge) when no range anchor. */
export const VERB_RUN = {
  defaultDurationMs: 5000, // fallback run length from anchor start
} as const;

/** Layout handoff: tile consecutive layout-affecting overlays. */
export const LAYOUT_HANDOFF = {
  marginMs: 3000, // max gap to bridge between consecutive layout overlays
} as const;

/** Named spring configs shared across modes and components. */
export const SPRING = {
  panel: { damping: 20, stiffness: 80, mass: 0.8 },
  item: { damping: 18, stiffness: 120, mass: 0.6 },
  tokenReveal: { damping: 14, stiffness: 150, mass: 0.8 },
  pop: { damping: 10, stiffness: 200, mass: 0.5 },
  imageSlide: { damping: 25, stiffness: 80, mass: 1 },
  gauge: { damping: 18, stiffness: 100, mass: 0.8 },
  needle: { damping: 12, stiffness: 40, mass: 1.2 },
  card: { damping: 16, stiffness: 120, mass: 0.7 },
  captionPop: { damping: 200, stiffness: 170, mass: 1 },
} as const;
