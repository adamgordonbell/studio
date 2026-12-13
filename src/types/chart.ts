// Animated bar and line charts (docs/charts.md): the `chart` verb's action, as the compiler leaves it in the
// timeline. The table is filled in from the script (inline pairs or a small table) by the verb, or from a CSV next to
// the script by the compile (src/compiler/chart-data.ts).
import type { AnchorRef } from "./timeline";

export type ChartKind = "bar" | "line";
export type ChartTheme = "dark" | "light";
/** beside the head (face-aware, the side with more room; or the side asked for) or a full-frame card */
export type ChartPlace = "auto" | "left" | "right" | "full";

/** A value as written: the number, and what goes round it ("58%", "$1.2M", "2:41" a time in h:mm or m:ss). */
export interface ChartValue {
  /** the number; a time is in seconds */
  v: number;
  /** exactly as written, for the label at rest */
  text: string;
}

/** The data: one row per category (a bar, or a point along x), one column per series. */
export interface ChartTable {
  /** the series names (a bar chart has one; a line chart one per line). Pairs leave the one series unnamed: "" */
  series: string[];
  rows: { label: string; values: (ChartValue | null)[] }[];
  /** how the numbers are written: the prefix and suffix round them, decimals, thousands commas, or a clock time */
  format: ChartFormat;
}

export interface ChartFormat {
  prefix: string;
  suffix: string;
  decimals: number;
  commas: boolean;
  /** h:mm:ss / h:mm / m:ss: values are seconds and are shown as a clock */
  clock?: "h:mm:ss" | "h:mm" | "m:ss";
}

/** `chart bar "…"` / `chart line "…"` (docs/charts.md). */
export interface ChartAction {
  anchor: AnchorRef;
  /** ms, negative = earlier (the compiler stamps them from pad=) */
  padStart?: number;
  padEnd?: number;
  verb: "chart";
  kind: ChartKind;
  /** filled in by the compile from `csv` when the data is a file */
  table?: ChartTable;
  /** a CSV file, as written (resolved from the project root by the compile) */
  csv?: string;
  /** how a CSV's two-part times read (h:mm or m:ss), for the compile */
  time?: "h:mm" | "m:ss";
  title?: string;
  /** a small line under the title: units, the source */
  sub?: string;
  /** the row (a bar, a point along x) or the series (a line) to accent */
  highlight?: string;
  /** the spoken word the highlight lands on (searched forward from the chart's start), or seconds into the chart */
  at?: string;
  place?: ChartPlace;
  theme?: ChartTheme;
  /** the accent (CSS colour); the theme's accent otherwise */
  accent?: string;
  /** bars: rows (horizontal, the default) or columns (vertical) */
  dir?: "rows" | "columns";
  /** the numbers' face: sans (Montserrat, tabular figures) or mono (JetBrains Mono) */
  numbers?: "sans" | "mono";
  /** the value axis starts at zero (bars always do); a line's otherwise fits the data */
  zero?: boolean;
  /** draw-on length, seconds (bars: each bar's grow; lines: the whole line) */
  draw?: number;
  dur?: number;
}
