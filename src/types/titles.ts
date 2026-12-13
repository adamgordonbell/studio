// Stat counters, title cards and lower thirds (docs/titles-stats.md): the actions the `stat`, `title style=` and
// `tag` verbs make (src/verbs-titles.ts). The planner adds word times and face samples (src/planner/titles-block.ts);
// the compositor draws them (src/compositor/titles.ts).
import type { AnchorRef } from "./timeline";

interface Timing {
  padStart?: number;
  padEnd?: number;
  dur?: number;
}

/** Which side of the person a stat, tag or lower third goes; absent (`side=auto`): the freer one. */
export type TitleSide = "left" | "right";

/** A number as written in `stat "$1.2M"`: what goes round it, and how it is formatted while it counts. */
export interface StatNumber {
  /** text before the number (`$`, `~`, `+`) */
  prefix: string;
  /** text after it (`%`, `x`, `K`, `M`, ` ms`) */
  suffix: string;
  /** the value it lands on */
  to: number;
  /** digits after the decimal point, as written (`3.2x` → 1) */
  decimals: number;
  /** thousands separators, as written (`12,400`) */
  commas: boolean;
}

/** `stat "3.2x" label="faster deploys" from=0`: a number that counts up, lands with a pop, and a label under it. */
export interface StatAction extends Timing {
  anchor: AnchorRef;
  verb: "stat";
  number: StatNumber;
  /** where the count starts (default 0) */
  from: number;
  label?: string;
  /** seconds the count takes (default: 1.2, or 60% of a shorter block) */
  count?: number;
  side?: TitleSide;
  /** the label's rule colour (CSS) */
  accent?: string;
  color?: string;
}

export type TitleStyle = "chapter" | "terminal" | "stamp" | "later";

/** `title "Chapter 2: The Migration" style=chapter`: the typed-title family. */
export interface TitleStyleAction extends Timing {
  anchor: AnchorRef;
  verb: "title-style";
  style: TitleStyle;
  /** the lines, as written (`/` between them) */
  lines: string[];
  /** chapter and later: a full-frame card (`card`, the chapter default) or over the picture (`over`, later's) */
  bg?: "card" | "over";
  /** terminal: the panel behind the text (default on) */
  panel?: boolean;
  side?: TitleSide;
  accent?: string;
  color?: string;
}

/** `tag "KubeCon NA 2026"` (chips beside the person) or `tag "Name / Role" style=name` (a lower third). */
export interface TagAction extends Timing {
  anchor: AnchorRef;
  verb: "tag";
  style: "chip" | "name";
  /** chips: one per line; name: the name, then the role */
  lines: string[];
  side?: TitleSide;
  /** chips: a light plate with dark text or a dark plate with white text (default: pill light, edge dark) */
  tone?: "light" | "dark";
  /** chips: pill (a bold white chip, the default), edge (a dark chip with an accent edge) or bare (text and a
   * shadow, no plate) */
  look?: "edge" | "pill" | "bare";
  /** chips: serif sets the text in DM Serif Display instead of Montserrat Bold */
  font?: "serif";
  accent?: string;
}

export type TitleFamilyAction = StatAction | TitleStyleAction | TagAction;
