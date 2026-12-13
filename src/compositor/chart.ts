// Animated bar and line charts, at a frame (docs/charts.md). The chart's scene (./chart-layout.ts for the geometry)
// is laid out once per entry: the card (beside the head, or the whole frame), the title, and the bars or lines.
// Each frame then states where the build is:
//
//   card      fades in (0.3 s); beside the head it also grows from 96%. A full card pushes in 2.5% over its life
//   title     rises in out of a fade (0.4 s), the sub line just after
//   axis      gridlines and the baseline fade in (0.35 s): minimal, a line chart's ticks only where they help
//   bars      grow from zero one after another, 0.07 s apart, each over 0.7 s (draw=), ease-out; the value rides
//             the bar's tip, counting up with it in tabular figures
//   line      draws on left to right over 1.6 s (draw=) behind a glowing dot; the area under the main series follows;
//             each series' name and last value fade in as the sweep reaches the end
//   highlight on its word (at=) or as the build settles: the rest dims to grey and the highlighted bar, point or
//             series takes the accent: a band across the row, or a guide line, a ring and a value chip (0.35 s)
//   exit      the card fades out over its last 0.3 s
//
// Text is the renderer's own shaping (./chart-shape.ts stamps `props.shapes` before the draw list is written), so
// a label's width here is the width drawn.
import type { ChartAction, ChartTable } from "../types/chart";
import type { LayerEntry } from "../types/composition";
import type { TypeFaceSample } from "../planner/type-block";
import {
  formatChartValue,
  headOf,
  luminance,
  mix,
  monotoneCurve,
  niceTicks,
  placeCard,
  sweepTo,
  tickDecimals,
  withAlpha,
} from "./chart-layout";
import { blockFaces, type TypeContext, type TypeProps } from "./type";
import type { ShapedLine } from "./type-layout";
import type { FillOp, OpLayer, PathOp, Rect, TextOp } from "./types";

/** A chart entry's props, as the planner (src/planner/chart-block.ts) and ./chart-shape.ts leave them. */
export interface ChartProps extends Omit<ChartAction, "anchor" | "verb" | "padStart" | "padEnd"> {
  table: ChartTable;
  faces?: Record<string, TypeFaceSample[]>;
  /** composition ms the highlight lands (the word `at=` names), when it has one */
  highlightMs?: number;
  durationMs: number;
  /** every run of text the chart draws, keyed by `runKey` (stamped before the draw list is written) */
  shapes?: Record<string, ShapedLine>;
}

export interface ChartContext extends TypeContext {
  /** the composition's theme accent (the chart's default) */
  accent: string;
}

// --- look ---

export const CHART_THEMES = {
  dark: {
    bg: "#0E1015",
    panel: "rgba(17,19,25,0.93)",
    text: "#F3F4F6",
    muted: "rgba(243,244,246,0.58)",
    grid: "rgba(255,255,255,0.075)",
    axis: "rgba(255,255,255,0.22)",
    track: "rgba(255,255,255,0.06)",
    dim: "#4B5262",
    shadow: "rgba(0,0,0,0.5)",
    border: "rgba(255,255,255,0.08)",
    series: ["#FF8A65", "#5ED3F3", "#F7D154"],
    glow: true,
  },
  light: {
    bg: "#F5F3EE",
    panel: "rgba(250,249,246,0.96)",
    text: "#15171C",
    muted: "rgba(21,23,28,0.58)",
    grid: "rgba(0,0,0,0.075)",
    axis: "rgba(0,0,0,0.28)",
    track: "rgba(0,0,0,0.05)",
    dim: "#D3CEC4",
    shadow: "rgba(30,25,15,0.22)",
    border: "rgba(0,0,0,0.06)",
    series: ["#E4572E", "#1C8DB5", "#C99A06"],
    glow: false,
  },
} as const;
type Look = (typeof CHART_THEMES)[keyof typeof CHART_THEMES];

/** The faces, by role. Numbers are set with tabular figures (`tnum`), so a count-up never jitters. */
export const CHART_FONTS = {
  title: "Montserrat-Bold.ttf",
  sub: "Montserrat-Medium.ttf",
  label: "Montserrat-SemiBold.ttf",
  value: "Montserrat-Bold.ttf",
  tick: "Montserrat-Medium.ttf",
  monoValue: "JetBrainsMono-Bold.ttf",
  monoTick: "JetBrainsMono-SemiBold.ttf",
};

/** Sizes in px of a 1080-tall frame (the short side), for the full card and the card beside the head. */
const SIZE = {
  full: { title: 58, sub: 30, label: 36, value: 36, tick: 27, pad: 0, line: 6, dot: 9 },
  beside: { title: 46, sub: 30, label: 36, value: 36, tick: 30, pad: 36, line: 6, dot: 9 },
};

/** Timing, seconds from the chart's start. */
export const CHART_T = {
  cardIn: 0.3,
  cardOut: 0.3,
  titleAt: 0.08,
  titleS: 0.4,
  subAt: 0.18,
  axisAt: 0.24,
  axisS: 0.35,
  barsAt: 0.42,
  barStagger: 0.07,
  barGrow: 0.7,
  valueFade: 0.2,
  lineAt: 0.45,
  lineDraw: 1.6,
  endLabelS: 0.3,
  highlightS: 0.35,
  /** a highlight with no at= lands this long after the build settles */
  highlightAfter: 0.35,
  /** a full card's slow push over its life */
  push: 0.025,
};

// --- easing ---

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const easeOut = (p: number) => 1 - (1 - clamp01(p)) ** 3;
const easeInOut = (p: number) => 0.5 - 0.5 * Math.cos(Math.PI * clamp01(p));
const easeOutBack = (p: number) => {
  const x = clamp01(p) - 1;
  return 1 + 2.2 * x ** 3 + 1.2 * x ** 2;
};
const r2 = (n: number) => Math.round(n * 100) / 100;

// --- text runs ---

export interface ChartRun {
  key: string;
  font: string;
  text: string;
  trackingEm: number;
  wordSpaceEm: number;
  features?: string[];
}
export const runKey = (font: string, text: string, tnum: boolean): string => `${font}|${tnum ? "tnum" : ""}|${text}`;
function run(font: string, text: string, tnum = false): ChartRun {
  return {
    key: runKey(font, text, tnum),
    font,
    text,
    trackingEm: 0,
    wordSpaceEm: 0.27,
    ...(tnum ? { features: ["tnum"] } : {}),
  };
}

const valueFont = (p: ChartProps) => (p.numbers === "mono" ? CHART_FONTS.monoValue : CHART_FONTS.value);
const tickFont = (p: ChartProps) => (p.numbers === "mono" ? CHART_FONTS.monoTick : CHART_FONTS.tick);

/** The count-up's steps for a bar, 30 a second whatever the frame rate: its value at k / steps of the way,
 *  k = 0 … steps (the last as written). */
const COUNT_RATE = 30;
const countSteps = (p: ChartProps) => Math.max(1, Math.round((p.draw ?? CHART_T.barGrow) * COUNT_RATE));
function countText(p: ChartProps, v: number, written: string, k: number, steps: number): string {
  return k >= steps ? written : formatChartValue((v * k) / steps, p.table.format);
}

/** A line chart's value axis: nice ticks over the data (from zero with zero=on). */
export function lineDomain(p: ChartProps): { lo: number; hi: number; ticks: number[] } {
  const vs = p.table.rows.flatMap((r) => r.values).flatMap((v) => (v ? [v.v] : []));
  let lo = Math.min(...vs);
  let hi = Math.max(...vs);
  if (p.zero) lo = Math.min(0, lo);
  else {
    const span = hi - lo || Math.abs(hi) || 1;
    lo -= span * 0.12;
    hi += span * 0.12;
  }
  return niceTicks(lo, hi, 5, !!p.table.format.clock);
}

/** The title's lines: as written, and every two-line split (the layout takes one if the title is too wide). */
function titleSplits(title: string): string[][] {
  const words = title.split(/\s+/).filter(Boolean);
  const out = [[words.join(" ")]];
  for (let i = 1; i < words.length; i++) out.push([words.slice(0, i).join(" "), words.slice(i).join(" ")]);
  return out;
}

/** Every run of text the chart can draw, for ./chart-shape.ts to shape before the draw list is written. */
export function chartRuns(entry: LayerEntry): ChartRun[] {
  const p = entry.props as unknown as ChartProps;
  const t = p.table;
  const out: ChartRun[] = [];
  if (p.title) for (const lines of titleSplits(p.title)) for (const l of lines) out.push(run(CHART_FONTS.title, l));
  if (p.sub) out.push(run(CHART_FONTS.sub, p.sub));
  for (const r of t.rows) out.push(run(p.kind === "line" ? tickFont(p) : CHART_FONTS.label, r.label));
  if (p.kind === "bar") {
    const steps = countSteps(p);
    for (const r of t.rows) {
      const v = r.values[0];
      if (!v) continue;
      for (let k = 0; k <= steps; k++) out.push(run(valueFont(p), countText(p, v.v, v.text, k, steps), true));
    }
  } else {
    const d = lineDomain(p);
    const dec = tickDecimals(d.ticks[1] - d.ticks[0], t.format);
    for (const tk of d.ticks) out.push(run(tickFont(p), formatChartValue(tk, t.format, dec), true));
    for (const s of t.series) if (s) out.push(run(CHART_FONTS.value, s));
    for (const r of t.rows) for (const v of r.values) if (v) out.push(run(valueFont(p), v.text, true));
  }
  return out;
}

// --- the scene, once per entry ---

interface Text {
  shaped: ShapedLine;
  size: number;
}
const width = (t: Text): number => {
  const g = t.shaped.glyphs;
  if (!g.length) return 0;
  const last = g[g.length - 1];
  return (last.x + (last.ink ? last.ink[0] + last.ink[2] : 0)) * t.size;
};
const cap = (t: Text): number => t.shaped.capEm * t.size;

interface BarGeom {
  label: Text;
  value: Text;
  v: number;
  /** rows: the bar's start, centre line and full length; columns: its centre x, baseline and full height */
  x: number;
  y: number;
  len: number;
  thick: number;
}

interface LineGeom {
  plot: Rect;
  lo: number;
  hi: number;
  ticks: { y: number; text: Text }[];
  xs: number[];
  xLabels: { x: number; text: Text }[];
  series: {
    /** the series' name at the start of its line */
    name?: { text: Text; x: number; y: number; labelY: number };
    color: string;
    /** each unbroken run of points, as a smoothed polyline, and its points */
    curves: [number, number][][];
    points: ([number, number] | null)[];
    /** its last value, beside the end dot */
    last?: { x: number; y: number; value: Text; labelY: number };
  }[];
}

interface Scene {
  card: Rect;
  full: boolean;
  u: number;
  look: Look;
  accent: string;
  size: (typeof SIZE)["full"];
  title: { text: Text; x: number; y: number }[];
  sub?: { text: Text; x: number; y: number };
  /** the content box under the header */
  body: Rect;
  bars?: { dir: "rows" | "columns"; items: BarGeom[]; base: number; radius: number; pitch: number };
  line?: LineGeom;
  /** the highlighted row or series index, and which */
  hl?: { row?: number; series?: number };
  /** when the build settles, seconds from the start */
  builtS: number;
}

const scenes = new WeakMap<LayerEntry, Scene>();

const norm = (s: string) => s.trim().toLowerCase();

function textOf(p: ChartProps, font: string, s: string, size: number, tnum = false): Text {
  const shaped = p.shapes?.[runKey(font, s, tnum)];
  if (!shaped) throw new Error(`chart: "${s}" was not shaped (chart-shape.ts runs before the draw list)`);
  return { shaped, size };
}

/** Shrink a set of texts by one factor (not below `min` of their size) so the widest fits `w`. */
function fitAll(ts: Text[], w: number, min: number): void {
  const widest = Math.max(0, ...ts.map(width));
  if (widest <= w) return;
  const k = Math.max(min, w / widest);
  for (const t of ts) t.size *= k;
}

export function chartScene(entry: LayerEntry, c: ChartContext): Scene {
  const known = scenes.get(entry);
  if (known) return known;
  const p = entry.props as unknown as ChartProps;
  const W = c.width;
  const H = c.height;
  const u = Math.min(W, H) / 1080;
  const look = CHART_THEMES[p.theme ?? "dark"];
  const accent = p.accent ?? c.accent;
  const n = p.table.rows.length;
  const dir = p.dir ?? "rows";
  const place = p.place ?? "auto";
  const full = place === "full";
  const size = Object.fromEntries(
    Object.entries(full ? SIZE.full : SIZE.beside).map(([k, v]) => [k, v * u]),
  ) as Scene["size"];

  // the card: beside the head, as tall as its content wants at that width
  const faces = blockFaces({ lines: [], faces: p.faces } as unknown as TypeProps, entry.startMs, entry.endMs, c);
  const headerH =
    (p.title ? size.title * 1.25 : 0) + (p.sub ? size.sub * 1.5 : 0) + (p.title || p.sub ? size.label * 0.9 : 0);
  const wantH = (w: number) => {
    const body =
      p.kind === "bar" && dir === "rows"
        ? n * 2.25 * size.label
        : Math.max(0.5 * w, (p.kind === "line" ? 9 : 10) * size.label);
    return 2 * size.pad + headerH + body + (p.title && p.title.length * size.title * 0.55 > w ? size.title * 1.2 : 0);
  };
  const placed = placeCard(place, headOf(faces), W, H, wantH);
  const card = placed.box;
  const inner: Rect = full
    ? { x: 0.085 * W, y: 0.1 * H, w: 0.83 * W, h: 0.8 * H }
    : { x: card.x + size.pad, y: card.y + size.pad, w: card.w - 2 * size.pad, h: card.h - 2 * size.pad };

  // title: one line, shrunk to 85%, else the most even two-line split
  const title: Scene["title"] = [];
  let y = inner.y;
  if (p.title) {
    let lines = [textOf(p, CHART_FONTS.title, p.title, size.title)];
    if (width(lines[0]) > inner.w / 0.85) {
      const splits = titleSplits(p.title).slice(1);
      const best = splits
        .map((s) => s.map((l) => textOf(p, CHART_FONTS.title, l, size.title)))
        .sort((a, b) => Math.max(...a.map(width)) - Math.max(...b.map(width)))[0];
      if (best) lines = best;
    }
    fitAll(lines, inner.w, 0.7);
    for (const t of lines) {
      y += cap(t) + (title.length ? t.size * 0.42 : 0);
      title.push({ text: t, x: inner.x, y });
    }
    y += size.title * 0.2;
  }
  let sub: Scene["sub"];
  if (p.sub) {
    const t = textOf(p, CHART_FONTS.sub, p.sub, size.sub);
    fitAll([t], inner.w, 0.75);
    y += t.size * 0.55 + cap(t);
    sub = { text: t, x: inner.x, y };
  }
  if (p.title || p.sub) y += size.label * (full ? 1.6 : 1.1);
  const body: Rect = { x: inner.x, y, w: inner.w, h: inner.y + inner.h - y };

  const hl = highlightOf(p);
  const scene: Scene = { card, full, u, look, accent, size, title, sub, body, hl, builtS: 0 };
  if (p.kind === "bar") layoutBars(p, scene, dir);
  else layoutLine(p, scene);
  scene.builtS =
    p.kind === "bar"
      ? CHART_T.barsAt + CHART_T.barStagger * Math.max(0, n - 1) + (p.draw ?? CHART_T.barGrow)
      : CHART_T.lineAt + (p.draw ?? CHART_T.lineDraw);
  scenes.set(entry, scene);
  return scene;
}

/** Which row (a bar, a point along x) or series `highlight=` names; validated at compile (verbs-chart.ts). */
export function highlightOf(p: Pick<ChartProps, "highlight" | "table" | "kind">): Scene["hl"] {
  if (p.highlight === undefined) return undefined;
  const h = norm(p.highlight);
  const row = p.table.rows.findIndex((r) => norm(r.label) === h);
  if (row >= 0) return { row };
  const series = p.table.series.findIndex((s) => s && norm(s) === h);
  if (series >= 0 && p.kind === "line") return { series };
  return undefined;
}

function layoutBars(p: ChartProps, s: Scene, dir: "rows" | "columns"): void {
  const { body, size } = s;
  const rows = p.table.rows;
  const n = rows.length;
  const max = Math.max(1e-9, ...rows.map((r) => r.values[0]?.v ?? 0));
  const labels = rows.map((r) => textOf(p, CHART_FONTS.label, r.label, size.label));
  const values = rows.map((r) =>
    r.values[0] ? textOf(p, valueFont(p), r.values[0].text, size.value, true) : undefined,
  );
  const valueTexts = values.filter((v): v is Text => !!v);
  const items: BarGeom[] = [];
  if (dir === "rows") {
    fitAll(labels, body.w * 0.42, 0.72);
    const labelW = Math.max(...labels.map(width));
    const valueW = Math.max(0, ...valueTexts.map(width));
    const x0 = body.x + labelW + 0.7 * size.label;
    const len = body.x + body.w - valueW - 0.55 * size.value - x0;
    const pitch = Math.min(body.h / n, 2.25 * size.label);
    const thick = Math.min(0.56 * pitch, 1.2 * size.label);
    const top = body.y + (body.h - pitch * n) / 2;
    rows.forEach((r, i) => {
      const v = r.values[0]?.v ?? 0;
      items.push({
        label: labels[i],
        value: values[i] ?? labels[i],
        v,
        x: x0,
        y: top + pitch * (i + 0.5),
        len: (Math.max(0, v) / max) * len,
        thick,
      });
    });
    s.bars = { dir, items, base: x0, radius: Math.min(thick * 0.24, 10 * s.u), pitch };
  } else {
    const pitch = body.w / n;
    for (const l of labels) l.size *= 0.9;
    fitAll(labels, pitch * 0.92, 0.6);
    fitAll(valueTexts, pitch * 0.95, 0.6);
    const labelRow = 1.9 * Math.max(...labels.map((l) => l.size));
    const valueRow = 1.7 * size.value;
    const base = body.y + body.h - labelRow;
    const hMax = base - (body.y + valueRow);
    const thick = Math.min(0.62 * pitch, 3.6 * size.label);
    rows.forEach((r, i) => {
      const v = r.values[0]?.v ?? 0;
      items.push({
        label: labels[i],
        value: values[i] ?? labels[i],
        v,
        x: body.x + pitch * (i + 0.5),
        y: base,
        len: (Math.max(0, v) / max) * hMax,
        thick,
      });
    });
    s.bars = { dir, items, base, radius: Math.min(thick * 0.14, 10 * s.u), pitch };
  }
}

function layoutLine(p: ChartProps, s: Scene): void {
  const { body, size, look } = s;
  const t = p.table;
  const d = lineDomain(p);
  const dec = tickDecimals(d.ticks[1] - d.ticks[0], t.format);
  const tickTexts = d.ticks.map((tk) => textOf(p, tickFont(p), formatChartValue(tk, t.format, dec), size.tick, true));
  const gutterL = Math.max(...tickTexts.map(width)) + 0.7 * size.tick;
  const xLabelTexts = t.rows.map((r) => textOf(p, tickFont(p), r.label, size.tick));
  // each series' last value, beside its end dot: the right gutter is the widest of them
  const lastOf = (si: number) => {
    for (let i = t.rows.length - 1; i >= 0; i--) if (t.rows[i].values[si]) return i;
    return undefined;
  };
  const endTexts = t.series.map((_, si) => {
    const i = lastOf(si);
    const v = i === undefined ? undefined : t.rows[i].values[si];
    return v ? textOf(p, valueFont(p), v.text, size.value * 0.78, true) : undefined;
  });
  const gutterR = 1.6 * size.dot + Math.max(0, ...endTexts.map((x) => (x ? width(x) : 0)));
  const plot: Rect = {
    x: body.x + gutterL,
    y: body.y + 0.6 * size.tick,
    w: body.w - gutterL - gutterR,
    h: body.h - 0.6 * size.tick - 2.1 * size.tick,
  };
  const n = t.rows.length;
  const xs = t.rows.map((_, i) => plot.x + (n === 1 ? plot.w / 2 : (i / (n - 1)) * plot.w));
  const yOf = (v: number) => plot.y + plot.h - ((v - d.lo) / (d.hi - d.lo || 1)) * plot.h;
  // x labels: every one that fits, always the first and the last
  const widest = Math.max(...xLabelTexts.map(width));
  const every = Math.max(1, Math.ceil((widest * 1.3) / (plot.w / Math.max(1, n - 1))));
  const xLabels = xLabelTexts
    .map((text, i) => ({ x: xs[i], text, i }))
    .filter(({ i }) => i % every === 0 || i === n - 1)
    .filter(({ i }, k, a) => !(i !== n - 1 && k === a.length - 2 && n - 1 - i < every * 0.7));
  const colors = t.series.map((_, i) => (i === 0 ? s.accent : look.series[(i - 1) % look.series.length]));
  const series: LineGeom["series"] = t.series.map((name, si) => {
    const points = t.rows.map((r, i): [number, number] | null => {
      const v = r.values[si];
      return v ? [xs[i], yOf(v.v)] : null;
    });
    const curves: [number, number][][] = [];
    let cur: [number, number][] = [];
    for (const pt of points) {
      if (pt) cur.push(pt);
      else if (cur.length) {
        curves.push(monotoneCurve(cur));
        cur = [];
      }
    }
    if (cur.length) curves.push(monotoneCurve(cur));
    const lastI = lastOf(si);
    const firstI = points.findIndex((q) => q);
    const value = endTexts[si];
    return {
      color: colors[si],
      curves,
      points,
      name:
        name && firstI >= 0
          ? {
              text: textOf(p, CHART_FONTS.value, name, size.value * 0.86),
              x: xs[firstI],
              y: points[firstI]![1],
              labelY: 0,
            }
          : undefined,
      last: lastI === undefined || !value ? undefined : { x: xs[lastI], y: points[lastI]![1], value, labelY: 0 },
    };
  });
  // names at the start of each line, as the line draws: the top line's above it, the others below theirs,
  // kept apart and inside the plot
  const named = series.filter((x) => x.name).sort((a, b) => a.name!.y - b.name!.y);
  named.forEach((x, k) => {
    const nm = x.name!;
    const c = cap(nm.text);
    nm.labelY = k === 0 ? nm.y - 0.75 * size.value : nm.y + 0.75 * size.value + c;
    nm.labelY = Math.max(plot.y + c, Math.min(plot.y + plot.h - 0.4 * size.tick, nm.labelY));
  });
  for (let k = 1; k < named.length; k++) {
    const a = named[k - 1].name!;
    const b = named[k].name!;
    if (b.labelY - a.labelY < 1.35 * b.text.size) b.labelY = a.labelY + 1.35 * b.text.size;
  }
  // last values beside the end dots, centred on them, kept apart
  const ends = series.filter((x) => x.last).sort((a, b) => a.last!.y - b.last!.y);
  for (const x of ends) x.last!.labelY = x.last!.y + cap(x.last!.value) / 2;
  for (let k = 1; k < ends.length; k++) {
    const a = ends[k - 1].last!;
    const b = ends[k].last!;
    if (b.labelY - a.labelY < 1.3 * b.value.size) b.labelY = a.labelY + 1.3 * b.value.size;
  }
  s.line = {
    plot,
    lo: d.lo,
    hi: d.hi,
    ticks: d.ticks.map((tk, i) => ({ y: yOf(tk), text: tickTexts[i] })),
    xs,
    xLabels: xLabels.map(({ x, text }) => ({ x, text })),
    series,
  };
}

// --- a frame ---

export interface OpBase {
  z: number;
  layer: string;
  entry: number;
}

/** The ops of a chart entry at composition time tMs. */
export function chartOps(entry: LayerEntry, base: OpBase, tMs: number, c: ChartContext): (FillOp | TextOp | PathOp)[] {
  const p = entry.props as unknown as ChartProps;
  if (!p.shapes || tMs < entry.startMs || tMs >= entry.endMs) return [];
  const s = chartScene(entry, c);
  const t = (tMs - entry.startMs) / 1000;
  const life = (entry.endMs - entry.startMs) / 1000;
  const cardIn = easeOut(t / CHART_T.cardIn);
  const cardOut = clamp01((life - t) / CHART_T.cardOut);
  const opacity = Math.min(cardIn, cardOut);
  if (opacity <= 0) return [];
  // the content's transform: a full card's slow push, a side card's grow-in
  const k = s.full ? 1 + CHART_T.push * clamp01(t / life) : 0.96 + 0.04 * cardIn - 0.02 * (1 - cardOut);
  const cx = s.card.x + s.card.w / 2;
  const cy = s.card.y + s.card.h / 2;
  const X = (x: number) => cx + (x - cx) * k;
  const Y = (y: number) => cy + (y - cy) * k;
  const layers: OpLayer[] = [{ id: `chart:${base.layer}:${base.entry}`, opacity: r2(opacity * 1000) / 1000 }];
  const common = { z: base.z, layer: base.layer, component: "chart", entry: base.entry, layers };
  const ops: (FillOp | TextOp | PathOp)[] = [];
  const fill = (r: Rect, color: string, radius = 0, extra: Partial<FillOp> = {}) => {
    if (r.w <= 0 || r.h <= 0) return;
    ops.push({
      kind: "fill",
      ...common,
      dst: { x: r2(X(r.x)), y: r2(Y(r.y)), w: r2(r.w * k), h: r2(r.h * k) },
      cornerRadius: { rx: r2(radius * k), ry: r2(radius * k) },
      color,
      opacity: 1,
      ...extra,
    });
  };
  const text = (
    tx: Text,
    x: number,
    y: number,
    color: string,
    o = 1,
    align: "left" | "right" | "center" = "left",
    scale = 1,
  ) => {
    if (o <= 0) return;
    const size = tx.size * scale;
    const w = width(tx) * scale;
    const x0 = align === "left" ? x : align === "right" ? x - w : x - w / 2;
    ops.push({
      kind: "text",
      ...common,
      font: tx.shaped.font,
      size: r2(size * k),
      color,
      glyphs: tx.shaped.glyphs.map((g) => g.id),
      xs: tx.shaped.glyphs.map((g) => r2(X(x0 + g.x * size))),
      y: r2(Y(y)),
      opacity: r2(clamp01(o) * 1000) / 1000,
    });
  };
  const L = s.look;
  const sz = s.size;

  // the card (a full card's ground does not push in with its content)
  if (s.full)
    ops.push({ kind: "fill", ...common, dst: s.card, cornerRadius: { rx: 0, ry: 0 }, color: L.bg, opacity: 1 });
  else
    fill(s.card, L.panel, 28 * s.u, {
      border: { width: Math.max(1, s.u), color: L.border },
      shadow: { dx: 0, dy: r2(18 * s.u), blur: r2(64 * s.u), color: L.shadow },
    });

  // title and sub line
  const rise = (at: number, dur: number) => {
    const q = easeOut((t - at) / dur);
    return { o: q, dy: (1 - q) * 0.35 * sz.title };
  };
  s.title.forEach((l, i) => {
    const r = rise(CHART_T.titleAt + i * 0.06, CHART_T.titleS);
    text(l.text, l.x, l.y + r.dy, L.text, r.o);
  });
  if (s.sub) {
    const r = rise(CHART_T.subAt, CHART_T.titleS);
    text(s.sub.text, s.sub.x, s.sub.y + r.dy, L.muted, r.o);
  }

  // the highlight's progress
  const hlAt = p.highlightMs !== undefined ? (p.highlightMs - entry.startMs) / 1000 : s.builtS + CHART_T.highlightAfter;
  const h = s.hl ? easeInOut((t - hlAt) / CHART_T.highlightS) : 0;
  const axisO = easeOut((t - CHART_T.axisAt) / CHART_T.axisS);

  if (s.bars) drawBars(p, s, t, h, axisO, { fill, text });
  if (s.line)
    drawLine(s, t, h, axisO, p, { fill, text, path: (o) => ops.push({ kind: "path", ...common, ...o }) }, X, Y, k);
  return ops;
}

type FillFn = (r: Rect, color: string, radius?: number, extra?: Partial<FillOp>) => void;
type TextFn = (
  tx: Text,
  x: number,
  y: number,
  color: string,
  o?: number,
  align?: "left" | "right" | "center",
  scale?: number,
) => void;

function drawBars(
  p: ChartProps,
  s: Scene,
  t: number,
  h: number,
  axisO: number,
  d: { fill: FillFn; text: TextFn },
): void {
  const b = s.bars!;
  const L = s.look;
  const sz = s.size;
  const grow = p.draw ?? CHART_T.barGrow;
  const steps = countSteps(p);
  const hlRow = s.hl?.row;
  const rows = b.dir === "rows";
  // the highlight band behind its row (or column), wiping in from the start of the row
  if (hlRow !== undefined && h > 0) {
    const it = b.items[hlRow];
    const band = rows
      ? { x: s.body.x - 0.5 * sz.label, y: it.y - b.pitch * 0.46, w: s.body.w + sz.label, h: b.pitch * 0.92 }
      : { x: it.x - b.pitch * 0.46, y: s.body.y, w: b.pitch * 0.92, h: s.body.h };
    const q = easeOut(h);
    if (rows) band.w *= q;
    else {
      band.y += band.h * (1 - q);
      band.h *= q;
    }
    d.fill(band, withAlpha(s.accent, L.glow ? 0.16 : 0.2), 12 * s.u);
  }
  // the baseline
  const axisW = Math.max(2, 2 * s.u);
  if (rows) {
    const first = b.items[0];
    const last = b.items[b.items.length - 1];
    const y0 = first.y - b.pitch / 2 + b.pitch * 0.15;
    const y1 = last.y + b.pitch / 2 - b.pitch * 0.15;
    d.fill({ x: b.base - axisW, y: y0, w: axisW, h: (y1 - y0) * axisO }, L.axis);
  } else d.fill({ x: s.body.x, y: b.base, w: s.body.w * axisO, h: axisW }, L.axis);

  b.items.forEach((it, i) => {
    const at = CHART_T.barsAt + i * CHART_T.barStagger;
    const g = easeOut((t - at) / grow);
    const isHl = hlRow === i;
    const dim = hlRow !== undefined && !isHl ? h : 0;
    const color = mix(s.accent, L.dim, dim);
    const labelO = easeOut((t - (at - 0.12)) / 0.3);
    const labelColor = mix(L.text, L.muted, dim);
    // rows: the track the bar grows along, faint, to the card's edge
    if (rows)
      d.fill(
        { x: it.x, y: it.y - it.thick / 2, w: (s.body.x + s.body.w - it.x) * axisO, h: it.thick },
        L.track,
        b.radius,
      );
    const glow =
      isHl && L.glow && h > 0
        ? { shadow: { dx: 0, dy: 0, blur: r2(34 * s.u), color: withAlpha(s.accent, 0.55 * h) } }
        : {};
    if (rows) d.fill({ x: it.x, y: it.y - it.thick / 2, w: it.len * g, h: it.thick }, color, b.radius, glow);
    else d.fill({ x: it.x - it.thick / 2, y: it.y - it.len * g, w: it.thick, h: it.len * g }, color, b.radius, glow);
    // the category label
    const lcap = cap(it.label);
    if (rows) d.text(it.label, s.body.x, it.y + lcap / 2, labelColor, labelO);
    else d.text(it.label, it.x, b.base + 1.25 * it.label.size + lcap * 0.2, labelColor, labelO, "center");
    // the value at the bar's tip, counting up with it
    const row = p.table.rows[i].values[0];
    if (!row) return;
    const kStep = Math.min(steps, Math.floor(g * steps + 1e-6));
    const vText = {
      shaped: p.shapes![runKey(valueFont(p), countText(p, row.v, row.text, kStep, steps), true)],
      size: it.value.size,
    };
    if (!vText.shaped) return;
    const vo = easeOut((t - at) / CHART_T.valueFade);
    const vColor = isHl ? mix(L.text, s.accent, h) : mix(L.text, L.muted, dim);
    const pop = isHl ? 1 + 0.1 * Math.sin(Math.PI * clamp01(h)) + 0.06 * h : 1;
    const vcap = cap(vText);
    if (rows) d.text(vText, it.x + it.len * g + 0.5 * sz.value, it.y + (vcap * pop) / 2, vColor, vo, "left", pop);
    else d.text(vText, it.x, it.y - it.len * g - 0.55 * sz.value, vColor, vo, "center", pop);
  });
}

function drawLine(
  s: Scene,
  t: number,
  h: number,
  axisO: number,
  p: ChartProps,
  d: {
    fill: FillFn;
    text: TextFn;
    path: (o: Omit<PathOp, "kind" | "z" | "layer" | "component" | "entry" | "layers">) => void;
  },
  X: (x: number) => number,
  Y: (y: number) => number,
  k: number,
): void {
  const g = s.line!;
  const L = s.look;
  const sz = s.size;
  const pl = g.plot;
  const hairline = Math.max(1.5, 1.5 * s.u);
  // gridlines at the ticks (the lowest a touch stronger, as the baseline), their labels at the left
  g.ticks.forEach((tk, i) => {
    const o = easeOut((t - CHART_T.axisAt - i * 0.03) / CHART_T.axisS);
    d.fill({ x: pl.x, y: tk.y - hairline / 2, w: pl.w * o, h: hairline }, i === 0 ? L.axis : L.grid);
    d.text(tk.text, pl.x - 0.7 * sz.tick, tk.y + cap(tk.text) / 2, L.muted, o * axisO, "right");
  });
  for (const xl of g.xLabels) d.text(xl.text, xl.x, pl.y + pl.h + 1.55 * sz.tick, L.muted, axisO, "center");

  const draw = p.draw ?? CHART_T.lineDraw;
  const sweepP = easeInOut((t - CHART_T.lineAt) / draw);
  const sweepX = g.xs[0] + (g.xs[g.xs.length - 1] - g.xs[0]) * sweepP;
  const hlS = s.hl?.series;
  const hlRow = s.hl?.row;
  const main = hlS ?? 0;
  const P = (pts: [number, number][]) => pts.flatMap(([x, y]) => [r2(X(x)), r2(Y(y))]);
  const order = g.series
    .map((_, i) => i)
    .filter((i) => i !== main)
    .concat([main]);
  // the area under the main series, as far as the sweep
  const ms = g.series[main];
  if (ms && t >= CHART_T.lineAt) {
    for (const curve of ms.curves) {
      const pts = sweepTo(curve, sweepX);
      if (pts.length < 2) continue;
      const bottom = pl.y + pl.h;
      const area: [number, number][] = [...pts, [pts[pts.length - 1][0], bottom], [pts[0][0], bottom]];
      const top = Math.min(...pts.map((q) => q[1]));
      d.path({
        points: P(area),
        closed: true,
        fill: {
          color: withAlpha(ms.color, L.glow ? 0.26 : 0.2),
          gradient: { y0: r2(Y(top)), y1: r2(Y(bottom)), color2: withAlpha(ms.color, 0) },
        },
        opacity: 1,
      });
    }
  }
  for (const si of order) {
    const se = g.series[si];
    const dim = hlS !== undefined && si !== hlS ? h : 0;
    const color = mix(se.color, L.dim, dim * 0.75);
    const lw = sz.line * (si === hlS ? 1 + 0.35 * h : 1) * k;
    for (const curve of se.curves) {
      const pts = sweepTo(curve, sweepX);
      if (pts.length < 2) continue;
      if (L.glow && dim < 1)
        d.path({
          points: P(pts),
          stroke: { color: withAlpha(color, 0.45), width: r2(lw * 1.6) },
          blur: r2(7 * s.u),
          opacity: r2(1 - dim),
        });
      d.path({ points: P(pts), stroke: { color, width: r2(lw) }, opacity: 1 });
    }
    // the dot leading the line, then resting at its end
    const lastCurve = se.curves[se.curves.length - 1];
    if (lastCurve && t >= CHART_T.lineAt) {
      const pts = sweepTo(lastCurve, sweepX);
      const tip = pts[pts.length - 1];
      const first = se.curves[0]?.[0];
      const tipAt = tip ?? (first && sweepX >= first[0] ? first : undefined);
      if (tipAt) {
        const r = sz.dot * (si === hlS ? 1 + 0.25 * h : 1);
        d.fill({ x: tipAt[0] - r, y: tipAt[1] - r, w: 2 * r, h: 2 * r }, color, r, {
          ...(L.glow ? { shadow: { dx: 0, dy: 0, blur: r2(26 * s.u), color: withAlpha(color, 0.7 * (1 - dim)) } } : {}),
        });
      }
    }
    // the series' name at its start as the line sets off, its last value by the end dot once the sweep is there
    const scale = si === hlS ? 1 + 0.08 * h : 1;
    if (se.name) {
      const o = easeOut((t - CHART_T.lineAt - 0.1) / CHART_T.endLabelS);
      d.text(se.name.text, se.name.x, se.name.labelY, color, o, "left", scale);
    }
    const l = se.last;
    if (l) {
      const o = easeOut((t - (CHART_T.lineAt + draw * 0.94)) / CHART_T.endLabelS);
      d.text(l.value, l.x + 1.5 * sz.dot, l.labelY, color, o, "left", scale);
    }
  }

  // a highlighted point along x: a guide line drawn down, a ring on each series, the values in chips
  if (hlRow !== undefined && h > 0) {
    const x = g.xs[hlRow];
    const q = easeOut(h);
    d.fill({ x: x - hairline / 2, y: pl.y, w: hairline * 1.4, h: pl.h * q }, withAlpha(L.text, 0.35));
    const marks = g.series
      .map((se, si) => ({ se, si, pt: se.points[hlRow] }))
      .filter((m): m is { se: (typeof g.series)[number]; si: number; pt: [number, number] } => !!m.pt)
      .sort((a, b) => a.pt[1] - b.pt[1]);
    marks.forEach((m, j) => {
      const pop = easeOutBack(h);
      const R = sz.dot * 1.7 * pop;
      d.fill({ x: m.pt[0] - R, y: m.pt[1] - R, w: 2 * R, h: 2 * R }, m.se.color, R);
      const ri = R * 0.48;
      d.fill({ x: m.pt[0] - ri, y: m.pt[1] - ri, w: 2 * ri, h: 2 * ri }, L.bg, ri);
      const v = p.table.rows[hlRow].values[m.si];
      if (!v) return;
      const vt = { shaped: p.shapes![runKey(valueFont(p), v.text, true)], size: sz.value * 0.82 };
      if (!vt.shaped) return;
      const padX = 0.5 * vt.size;
      const chipH = vt.size * 1.5;
      const chipW = width(vt) + 2 * padX;
      const above = j === 0;
      const cyChip = above ? m.pt[1] - R - 0.5 * sz.value - chipH / 2 : m.pt[1] + R + 0.5 * sz.value + chipH / 2;
      const cxChip = Math.min(pl.x + pl.w - chipW / 2, Math.max(pl.x + chipW / 2, m.pt[0]));
      const co = clamp01(h * 1.6);
      d.fill(
        { x: cxChip - chipW / 2, y: cyChip - chipH / 2, w: chipW, h: chipH },
        withAlpha(m.se.color, co),
        chipH / 2,
      );
      const ink = luminance(m.se.color) > 0.45 ? "#111318" : "#FFFFFF";
      d.text(vt, cxChip, cyChip + cap(vt) / 2, ink, co, "center");
    });
  }
}
