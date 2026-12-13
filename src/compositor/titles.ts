// Stat counters, title cards and lower thirds, at a frame (docs/titles-stats.md). Three components, each drawn as
// fills (plates, panels, rules, a cursor) and text runs shaped by the renderer itself (./titles-shape.ts stamps
// `props.shapes` before the draw list is written, as ./type-shape.ts does for editorial type):
//
//   stat         a number that counts up (tabular figures: its digits never shift), lands with a small pop, then
//                an accent rule and a label; beside the person, in the clear room the face leaves
//   title-style  chapter (a full-frame card: a small tracked kicker over the title, letters in left to right),
//                terminal (typed letter by letter in a mono face, with a cursor, on a dark panel beside the person),
//                stamp (a place and date, tracked caps in a bottom corner, letters in left to right) and
//                later (a time jump, "2 HOURS LATER": under the chin, or centred on a card)
//   tag          chips (white plates beside the person, each in on its spoken word, 4 frames apart otherwise) and
//                the lower third (name and role on a soft dark plate with an accent bar, wiped in from its corner)
//
// The place is chosen once per block from the faces over it (./titles-layout.ts), so the head is never covered.
import type { FillOp, Op, TextOp } from "./types";
import type { LayerEntry } from "../types/composition";
import type { StatAction, StatNumber, TagAction, TitleStyleAction } from "../types/titles";
import type { TypeFaceSample } from "../planner/type-block";
import type { ShapedLine } from "./type-layout";
import { blockFaces, type TypeContext, type TypeProps } from "./type";
import { bandBeside, bottomCorner, headOf, isPortrait, roomBeside, ROOM, underChin, type Head } from "./titles-layout";

export const TITLE_COMPONENTS = new Set(["stat", "tag", "title-style"]);

/** One run of text the renderer shapes (`studio-render --shape`), keyed so the frame can find it again. */
export interface TitleRun {
  key: string;
  font: string;
  text: string;
  trackingEm: number;
  wordSpaceEm: number;
  features?: string[];
}

type Shapes = Record<string, ShapedLine>;
interface Planned {
  faces?: Record<string, TypeFaceSample[]>;
  shapes?: Shapes;
  durationMs?: number;
}
type StatProps = Omit<StatAction, "anchor" | "verb"> & Planned;
type TitleProps = Omit<TitleStyleAction, "anchor" | "verb"> & Planned;
type TagProps = Omit<TagAction, "anchor" | "verb"> & Planned & { lineStartMs?: (number | null)[] };

export interface TitleContext extends TypeContext {
  /** the theme's accent colour, for rules, kickers and the lower third's bar */
  accent: string;
}

// --- fonts and type sizes (cap heights as fractions of the frame's height) ---

const F = {
  bold: "Montserrat-Bold.ttf",
  black: "Montserrat-Black.ttf",
  semi: "Montserrat-SemiBold.ttf",
  medium: "Montserrat-Medium.ttf",
  mono: "JetBrainsMono-SemiBold.ttf",
  /** a chip's `font=serif` */
  serif: "DMSerifDisplay-Regular.ttf",
};

const STAT = {
  font: F.bold,
  trackingEm: -0.02,
  /** the number's cap height, and the smallest it shrinks to so the block fits beside the head */
  cap: 0.13,
  minCap: 0.07,
  label: { font: F.semi, trackingEm: 0.12, cap: 0.026 },
  /** number baseline → rule, rule height and width, rule → label cap top: of the number's cap */
  ruleGap: 0.26,
  ruleH: 0.035,
  ruleW: 0.42,
  labelGap: 0.17,
  /** the count starts this long after the block, and takes `count=` s, else 1.2 s (at most 55% of the block) */
  leadS: 0.1,
  countS: 1.2,
  /** the landing pop: up by this and back, over this long */
  pop: 0.08,
  popS: 0.24,
  inS: 0.15,
};

const CHIP = {
  /** per look: the face, the plate's height and padding (of the cap), its corner (of its height) */
  pill: { font: F.bold, h: 2.15, padX: 0.8, radius: 0.2 },
  edge: { font: F.bold, h: 2.05, padX: 0.8, radius: 0.08 },
  bare: { font: F.bold, h: 1.7, padX: 0, radius: 0 },
  trackingEm: 0,
  cap: 0.0295,
  minCap: 0.021,
  /** how near (of the width) the face box and the frame's edge a chip may come */
  faceGap: 0.012,
  frameGap: 0.035,
  /** the edge look's accent bar, of the cap */
  edgeW: 0.2,
  gap: 0.5,
  staggerS: 4 / 30,
  inS: 0.22,
};
/** A serif's ascenders and descenders reach further past its caps than Montserrat's: its plate gets more room. */
const SERIF_ROOM = { h: 0.4, padX: 0.2 };
function chipLook(p: { look?: string; font?: string }) {
  const L = CHIP[(p.look ?? "pill") as "edge" | "pill" | "bare"];
  if (p.font !== "serif" || p.look === "bare") return L;
  return { ...L, h: L.h + SERIF_ROOM.h, padX: L.padX + SERIF_ROOM.padX };
}
/** A chip's face: the look's, or DM Serif Display with `font=serif`. */
const chipFont = (p: { look?: string; font?: string }) => (p.font === "serif" ? F.serif : chipLook(p).font);
const LOWER = {
  name: { font: F.bold, trackingEm: 0, cap: 0.0365 },
  role: { font: F.medium, trackingEm: 0.01, cap: 0.024 },
  /** of the name's cap: padding, the gap name baseline → role cap top; the bar's width of the frame's height */
  padX: 0.95,
  padY: 0.78,
  gap: 0.62,
  bar: 0.0075,
  plate: "rgba(12,14,18,0.62)",
  radius: 0.3,
  /** the plate's bottom edge, of the height */
  bottom: 0.9,
  inS: 10 / 30,
  outS: 8 / 30,
};
const CHAPTER = {
  kicker: { font: F.semi, trackingEm: 0.38, cap: 0.022 },
  title: { font: F.bold, trackingEm: 0.12, cap: 0.052 },
  card: "#0C0E12",
  maxW: 0.84,
};
const STAMP = { font: F.semi, trackingEm: 0.22, cap: 0.022, bottom: 0.885, spreadEm: 0.1 };
const LATER = {
  main: { font: F.black, trackingEm: 0, cap: 0.05 },
  /** beside the head: up to this cap height, on one line or two, whichever is bigger in the room */
  besideCap: 0.085,
  sub: { font: F.semi, trackingEm: 0.2, cap: 0.021 },
  card: "#0B0B0C",
};
const TERM = {
  font: F.mono,
  cap: 0.03,
  bareCap: 0.042,
  /** it shrinks to fit beside the head down to this, and no further */
  minCap: 0.026,
  /** the panel is at least this wide, of the frame */
  minW: 0.38,
  /** beside the head it may cover hair, a shoulder or the body, but keeps this far (of the width) from the face box,
   * and may come this close to the frame's edge */
  faceGap: 0.008,
  edge: 0.03,
  lineEm: 1.6,
  cps: 30,
  panel: "rgba(13,17,23,0.92)",
  prompt: "#7EE787",
  text: "#E6EDF3",
  output: "#B9C1CC",
};
const SHADOW = "rgba(0,0,0,0.45)";
/** a block fades out over its last this long */
const EXIT_S = 0.25;

// --- small maths ---

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));
const easeOut = (p: number) => 1 - (1 - p) ** 3;
const easeOutQuart = (p: number) => 1 - (1 - p) ** 4;
const smooth = (p: number) => p * p * (3 - 2 * p);
const r2 = (n: number) => Math.round(n * 100) / 100;
/** 0 → 1 over [a, a + d] seconds of block time */
const prog = (t: number, a: number, d: number) => clamp01((t - a) / d);

const keyOf = (font: string, trackingEm: number, text: string, features?: string[]) =>
  `${font}|${trackingEm}|${features?.join(",") ?? ""}|${text}`;
function runOf(font: string, trackingEm: number, text: string, features?: string[], wordSpaceEm = 0.26): TitleRun {
  return {
    key: keyOf(font, trackingEm, text, features),
    font,
    text,
    trackingEm,
    wordSpaceEm,
    ...(features ? { features } : {}),
  };
}

/** A shaped run's ink extent, em: left of its first inked glyph to right of its last. */
function inkEm(s: ShapedLine): { l: number; r: number } {
  let l = Infinity;
  let r = -Infinity;
  for (const g of s.glyphs) {
    if (!g.ink) continue;
    l = Math.min(l, g.x + g.ink[0]);
    r = Math.max(r, g.x + g.ink[0] + g.ink[2]);
  }
  return Number.isFinite(l) ? { l, r } : { l: 0, r: 0 };
}
const widthEm = (s: ShapedLine) => {
  const k = inkEm(s);
  return k.r - k.l;
};

// --- the number ---

/** The number as shown at value `v`: the written decimals and separators, the prefix and suffix round it. */
export function statText(n: StatNumber, v: number): string {
  const fixed = Math.abs(v).toFixed(n.decimals);
  const [int, frac] = fixed.split(".");
  const grouped = n.commas ? int.replace(/\B(?=(\d{3})+(?!\d))/g, ",") : int;
  const neg = v < 0 && Number(fixed) !== 0 ? "-" : "";
  return `${n.prefix}${neg}${grouped}${frac ? `.${frac}` : ""}${n.suffix}`;
}

/** When the count starts and how long it takes, seconds into the block. */
export function statTiming(p: StatProps, blockS: number): { t0: number; d: number } {
  const d = p.count ?? Math.max(0.4, Math.min(STAT.countS, 0.55 * blockS));
  return { t0: STAT.leadS, d };
}

/** The value shown `t` seconds into the block: eased out (fast, then settling), exact once it lands. */
export function statValue(p: StatProps, t: number, blockS: number): number {
  const { t0, d } = statTiming(p, blockS);
  const k = easeOutQuart(clamp01((t - t0) / d));
  return k >= 1 ? p.number.to : p.from + (p.number.to - p.from) * k;
}

// --- the runs each entry needs shaped ---

/** Every run an entry draws, for ./titles-shape.ts to shape before the draw list is written. */
export function titleRuns(entry: LayerEntry): TitleRun[] {
  const blockS = (entry.endMs - entry.startMs) / 1000;
  if (entry.component === "stat") {
    const p = entry.props as unknown as StatProps;
    const texts = new Set<string>([statText(p.number, p.from), statText(p.number, p.number.to)]);
    // every string the count shows, sampled finer than any frame rate draws it
    for (let t = 0; t <= blockS; t += 1 / 240) texts.add(statText(p.number, statValue(p, t, blockS)));
    return [
      ...[...texts].map((s) => runOf(STAT.font, STAT.trackingEm, s, ["tnum"], 0.24)),
      ...(p.label ? [runOf(STAT.label.font, STAT.label.trackingEm, p.label.toUpperCase())] : []),
    ];
  }
  if (entry.component === "tag") {
    const p = entry.props as unknown as TagProps;
    if (p.style === "name")
      return [
        runOf(LOWER.name.font, LOWER.name.trackingEm, p.lines[0]),
        ...(p.lines[1] ? [runOf(LOWER.role.font, LOWER.role.trackingEm, p.lines[1])] : []),
      ];
    return p.lines.map((l) => runOf(chipFont(p), CHIP.trackingEm, l));
  }
  const p = entry.props as unknown as TitleProps;
  if (p.style === "chapter") {
    const { kicker, title } = chapterParts(p.lines);
    return [
      ...(kicker ? [runOf(CHAPTER.kicker.font, CHAPTER.kicker.trackingEm, kicker)] : []),
      runOf(CHAPTER.title.font, CHAPTER.title.trackingEm, title),
    ];
  }
  if (p.style === "stamp") return [runOf(STAMP.font, STAMP.trackingEm, p.lines.join(" · ").toUpperCase())];
  if (p.style === "later")
    return [
      // the whole line, and each way of breaking it in two (beside the head it may stack)
      ...laterBreaks(p.lines[0])
        .flat()
        .map((l) => runOf(LATER.main.font, LATER.main.trackingEm, l)),
      ...(p.lines[1] ? [runOf(LATER.sub.font, LATER.sub.trackingEm, p.lines[1].toUpperCase())] : []),
    ];
  return p.lines.map((l) => runOf(TERM.font, 0, l, undefined, 0.6));
}

/** A time jump's main line as one line, and broken in two at each space: `[["ONE YEAR LATER"], ["ONE", "YEAR LATER"], …]`. */
export function laterBreaks(line: string): string[][] {
  const words = line.toUpperCase().split(/\s+/).filter(Boolean);
  return [
    [words.join(" ")],
    ...words.slice(1).map((_, i) => [words.slice(0, i + 1).join(" "), words.slice(i + 1).join(" ")]),
  ];
}

/** `Chapter 2: The Migration` → kicker CHAPTER 2, title THE MIGRATION; two lines are kicker and title as written. */
export function chapterParts(lines: string[]): { kicker?: string; title: string } {
  if (lines.length > 1) return { kicker: lines[0].toUpperCase(), title: lines[1].toUpperCase() };
  const m = /^([^:]{1,24}):\s*(.+)$/.exec(lines[0]);
  return m
    ? { kicker: m[1].trim().toUpperCase(), title: m[2].trim().toUpperCase() }
    : { title: lines[0].toUpperCase() };
}

// --- the frame ---

interface Base {
  z: number;
  layer: string;
  entry: number;
}
type Text = Omit<TextOp, "kind" | "z" | "layer" | "component" | "entry">;
type Fill = Omit<FillOp, "kind" | "z" | "layer" | "component" | "entry">;

/** The ops of a title family entry at composition time `tMs`. */
export function titleOps(entry: LayerEntry, where: Base, tMs: number, c: TitleContext): Op[] {
  const p = entry.props as unknown as Planned & Record<string, unknown>;
  if (!p.shapes) return [];
  const t = (tMs - entry.startMs) / 1000;
  const blockS = (entry.endMs - entry.startMs) / 1000;
  const exit = clamp01((blockS - t) / EXIT_S);
  if (t < 0 || exit <= 0) return [];
  const head = headFor(entry, c);
  const ops =
    entry.component === "stat"
      ? statOps(p as unknown as StatProps, t, blockS, exit, head, c)
      : entry.component === "tag"
        ? (p as unknown as TagProps).style === "name"
          ? lowerThirdOps(p as unknown as TagProps, t, blockS, exit, head, c)
          : chipOps(p as unknown as TagProps, entry, t, exit, head, c)
        : titleStyleOps(p as unknown as TitleProps, t, blockS, exit, head, c);
  const base = { ...where, component: entry.component };
  return ops.map((o) =>
    "glyphs" in o ? ({ kind: "text", ...base, ...o } as TextOp) : ({ kind: "fill", ...base, ...o } as FillOp),
  );
}

const heads = new WeakMap<LayerEntry, Head | null>();
function headFor(entry: LayerEntry, c: TitleContext): Head | undefined {
  if (heads.has(entry)) return heads.get(entry) ?? undefined;
  const faces = blockFaces(entry.props as unknown as TypeProps, entry.startMs, entry.endMs, c);
  const h = headOf(faces) ?? null;
  heads.set(entry, h);
  return h ?? undefined;
}

/** A text run: glyphs `idx` of `s` at `size` px per em, pen origin `x`, on `baseline`. `spread`: px added per glyph. */
function text(
  s: ShapedLine,
  font: string,
  size: number,
  x: number,
  baseline: number,
  color: string,
  opacity: number,
  o: {
    idx?: number[];
    shadow?: boolean;
    blur?: number;
    spread?: number;
    scale?: { k: number; cx: number; cy: number };
    wipe?: [number, number];
  } = {},
): Text | undefined {
  const idx = o.idx ?? s.glyphs.map((_, i) => i);
  if (!idx.length || opacity <= 0.003) return undefined;
  const k = o.scale?.k ?? 1;
  const cx = o.scale?.cx ?? 0;
  const cy = o.scale?.cy ?? 0;
  const sz = size * k;
  const xs = idx.map((i) => {
    const px = x + s.glyphs[i].x * size + (o.spread ?? 0) * i;
    return r2(cx + (px - cx) * k);
  });
  return {
    font,
    size: r2(sz),
    color,
    glyphs: idx.map((i) => s.glyphs[i].id),
    xs,
    y: r2(cy + (baseline - cy) * k),
    opacity: r2(clamp01(opacity)),
    ...(o.shadow ? { shadow: { color: SHADOW, sigma: r2(0.05 * sz), dy: r2(0.025 * sz) } } : {}),
    ...(o.blur && o.blur > 0.3 ? { blur: [r2(o.blur), r2(o.blur)] as [number, number] } : {}),
    ...(o.wipe ? { wipe: [r2(o.wipe[0]), r2(o.wipe[1])] as [number, number] } : {}),
  };
}

function fill(
  x: number,
  y: number,
  w: number,
  h: number,
  color: string,
  opacity: number,
  radius = 0,
  extra: Partial<Fill> = {},
): Fill | undefined {
  if (w <= 0.5 || h <= 0.5 || opacity <= 0.003) return undefined;
  return {
    dst: { x: r2(x), y: r2(y), w: r2(w), h: r2(h) },
    cornerRadius: { rx: r2(radius), ry: r2(radius) },
    color,
    opacity: r2(clamp01(opacity)),
    ...extra,
  };
}

const kept = <T>(xs: (T | undefined)[]): T[] => xs.filter((x): x is T => x !== undefined);

/** Glyph-by-glyph left to right: glyph i fades in (out of a blur) from `start + i·stagger` over `d` seconds. */
function lettersIn(
  s: ShapedLine,
  font: string,
  size: number,
  x: number,
  baseline: number,
  colorOf: (i: number) => string,
  t: number,
  start: number,
  spanS: number,
  d: number,
  exit: number,
  o: { shadow?: boolean; blurCaps?: number; spread?: number; cap: number },
): Text[] {
  const n = s.glyphs.length;
  const stagger = n > 1 ? spanS / (n - 1) : 0;
  if (t >= start + spanS + d) {
    // settled: one run per colour
    const byColor = new Map<string, number[]>();
    s.glyphs.forEach((g, i) => {
      if (!g.ink) return;
      const col = colorOf(i);
      byColor.set(col, [...(byColor.get(col) ?? []), i]);
    });
    return kept(
      [...byColor].map(([col, idx]) =>
        text(s, font, size, x, baseline, col, exit, { idx, shadow: o.shadow, spread: o.spread }),
      ),
    );
  }
  const ops: (Text | undefined)[] = [];
  s.glyphs.forEach((g, i) => {
    if (!g.ink) return;
    const pr = prog(t, start + i * stagger, d);
    if (pr <= 0) return;
    const blur = (1 - easeOut(pr)) * (o.blurCaps ?? 0.25) * o.cap;
    ops.push(
      text(s, font, size, x, baseline, colorOf(i), smooth(pr) * exit, {
        idx: [i],
        shadow: o.shadow,
        blur,
        spread: o.spread,
      }),
    );
  });
  return kept(ops);
}

// --- stat ---

interface StatLayout {
  size: number;
  cap: number;
  /** the final number's ink box: the count is right-aligned in it, so the suffix never moves */
  numX0: number;
  numX1: number;
  baseline: number;
  labelSize: number;
  labelCap: number;
  labelX: number;
  labelBaseline: number;
  ruleX: number;
  ruleY: number;
  ruleW: number;
  ruleH: number;
  /** text hangs from the edge next to the person; centred under the chin on a portrait frame */
  align: "left" | "right" | "center";
}
const statLayouts = new WeakMap<object, StatLayout>();

function statLayout(p: StatProps, head: Head | undefined, c: TitleContext): StatLayout | undefined {
  const known = statLayouts.get(p);
  if (known) return known;
  const fin = p.shapes![keyOf(STAT.font, STAT.trackingEm, statText(p.number, p.number.to), ["tnum"])];
  if (!fin) return undefined;
  const lab = p.label ? p.shapes![keyOf(STAT.label.font, STAT.label.trackingEm, p.label.toUpperCase())] : undefined;
  const W = c.width;
  const H = c.height;
  // a portrait frame (9:16) has no room beside the head: the whole width, under the chin
  const portrait = isPortrait(W, H);
  const room = portrait
    ? { side: "right" as const, x0: ROOM.marginX * W, x1: W - ROOM.marginX * W, inner: ROOM.marginX * W }
    : roomBeside(head, W, p.side);
  const roomW = room.x1 - room.x0;
  let cap = STAT.cap * H;
  let labelCap = STAT.label.cap * H;
  const numW = (cp: number) => widthEm(fin) * (cp / fin.capEm);
  const labW = (lc: number) => (lab ? widthEm(lab) * (lc / lab.capEm) : 0);
  // shrink the number to the room, then the label with it below its own floor
  cap = clamp(cap * Math.min(1, roomW / numW(cap)), STAT.minCap * H, cap);
  if (labW(labelCap) > roomW) labelCap = Math.max(0.6 * labelCap, labelCap * (roomW / labW(labelCap)));
  const heightOf = (cp: number, lc: number) =>
    cp + (lab ? STAT.ruleGap * cp + Math.max(3, STAT.ruleH * cp) + STAT.labelGap * cp + lc : 0);
  const chin = underChin(head, W, H).top;
  if (portrait) {
    // under the chin and above the bottom margin: the block shrinks to the space there (not below its floor)
    const space = H - ROOM.marginY * H - chin;
    const k = Math.min(1, space / heightOf(cap, labelCap));
    if (k < 1) {
      const capK = Math.max(STAT.minCap * H, cap * k);
      labelCap *= capK / cap;
      cap = capK;
    }
  }
  const size = cap / fin.capEm;
  const labelSize = lab ? labelCap / lab.capEm : 0;
  const nw = numW(cap);
  const lw = labW(labelCap);
  const bw = Math.max(nw, lw);
  const ruleH = Math.max(3, STAT.ruleH * cap);
  const blockH = heightOf(cap, labelCap);
  const cy = head ? head.cy + 0.15 * head.h : 0.5 * H;
  const top = portrait
    ? clamp(chin, ROOM.marginY * H, H - ROOM.marginY * H - blockH)
    : clamp(cy - blockH / 2, ROOM.marginY * H, H - ROOM.marginY * H - blockH);
  const align = portrait ? "center" : room.side === "right" ? "left" : "right";
  // the block centred in the room, its text hanging from the edge nearer the person (centred lines on a portrait
  // frame)
  const bx0 = clamp((room.x0 + room.x1) / 2 - bw / 2, ROOM.marginX * W, W - ROOM.marginX * W - bw);
  const edge = align === "left" ? bx0 : align === "right" ? bx0 + bw : bx0 + bw / 2;
  const startOf = (w: number) => (align === "left" ? edge : align === "right" ? edge - w : edge - w / 2);
  const numX0 = startOf(nw);
  const baseline = top + cap;
  const ruleY = baseline + STAT.ruleGap * cap;
  const ruleW = STAT.ruleW * cap;
  const lay: StatLayout = {
    size,
    cap,
    numX0,
    numX1: numX0 + nw,
    baseline,
    labelSize,
    labelCap,
    labelX: lab ? startOf(lw) - inkEm(lab).l * labelSize : 0,
    labelBaseline: ruleY + ruleH + STAT.labelGap * cap + labelCap,
    ruleX: startOf(ruleW),
    ruleY,
    ruleW,
    ruleH,
    align,
  };
  statLayouts.set(p, lay);
  return lay;
}

function statOps(
  p: StatProps,
  t: number,
  blockS: number,
  exit: number,
  head: Head | undefined,
  c: TitleContext,
): (Text | Fill)[] {
  const L = statLayout(p, head, c);
  if (!L) return [];
  const color = p.color ?? "#FFFFFF";
  const accent = p.accent ?? c.accent;
  const s = p.shapes![keyOf(STAT.font, STAT.trackingEm, statText(p.number, statValue(p, t, blockS)), ["tnum"])];
  const ops: (Text | Fill | undefined)[] = [];
  const { t0, d } = statTiming(p, blockS);
  const land = t0 + d;
  if (s) {
    const inK = easeOut(prog(t, 0, STAT.inS));
    const pop = 1 + STAT.pop * Math.sin(Math.PI * prog(t, land, STAT.popS));
    const x = L.numX1 - inkEm(s).r * L.size;
    const cx = (L.numX0 + L.numX1) / 2;
    const cy = L.baseline - L.cap / 2;
    ops.push(
      text(s, STAT.font, L.size, x, L.baseline + (1 - inK) * 0.12 * L.cap, color, smooth(prog(t, 0, STAT.inS)) * exit, {
        shadow: true,
        scale: { k: pop, cx, cy },
      }),
    );
  }
  const lab = p.label ? p.shapes![keyOf(STAT.label.font, STAT.label.trackingEm, p.label.toUpperCase())] : undefined;
  if (lab) {
    const g = easeOut(prog(t, land - 0.35, 0.3));
    const rw = L.ruleW * g;
    ops.push(
      fill(
        L.align === "left" ? L.ruleX : L.align === "right" ? L.ruleX + L.ruleW - rw : L.ruleX + (L.ruleW - rw) / 2,
        L.ruleY,
        rw,
        L.ruleH,
        accent,
        exit,
        L.ruleH / 2,
      ),
    );
    const k = prog(t, land - 0.25, 0.35);
    ops.push(
      text(
        lab,
        STAT.label.font,
        L.labelSize,
        L.labelX,
        L.labelBaseline + (1 - easeOut(k)) * 0.4 * L.labelCap,
        "rgba(255,255,255,0.9)",
        smooth(k) * exit,
        {
          shadow: true,
        },
      ),
    );
  }
  return kept(ops);
}

// --- tags: chips ---

function chipOps(
  p: TagProps,
  entry: LayerEntry,
  t: number,
  exit: number,
  head: Head | undefined,
  c: TitleContext,
): (Text | Fill)[] {
  const W = c.width;
  const H = c.height;
  const look = p.look ?? "pill";
  const L = chipLook(p);
  const shaped = p.lines.map((l) => p.shapes![keyOf(chipFont(p), CHIP.trackingEm, l)]);
  if (shaped.some((s) => !s)) return [];
  // beside the face box (chips may cover hair or a shoulder, never the face), on the freer side; a stack too wide
  // for its band shrinks, down to CHIP.minCap
  // a portrait frame: no band beside the face, so the stack goes centred under the chin, shrinking to the width
  const under = isPortrait(W, H) ? underChin(head, W, H) : undefined;
  const room = under
    ? { side: "left" as const, x0: under.x0, x1: under.x1, inner: under.x0 }
    : bandBeside(head, W, p.side, CHIP.faceGap, CHIP.frameGap);
  const wEm = (s: ShapedLine) => widthEm(s) / s.capEm + 2 * L.padX + (look === "edge" ? CHIP.edgeW : 0);
  const widestEm = Math.max(...shaped.map(wEm));
  const fitCap = (room.x1 - room.x0) / widestEm;
  const cap = under ? Math.min(CHIP.cap * H, fitCap) : Math.max(CHIP.minCap * H, Math.min(CHIP.cap * H, fitCap));
  const chipH = L.h * cap;
  const edgeW = look === "edge" ? CHIP.edgeW * cap : 0;
  const padX = L.padX * cap;
  const gap = CHIP.gap * cap;
  const widths = shaped.map((s) => wEm(s) * cap);
  const stackH = shaped.length * chipH + (shaped.length - 1) * gap;
  const cy = head ? head.cy + 0.25 * head.h : 0.45 * H;
  const top = under
    ? clamp(under.top, ROOM.marginY * H, under.bottom - stackH)
    : clamp(cy - stackH / 2, ROOM.marginY * H, H - ROOM.marginY * H - stackH);
  // a light plate with dark text, or a dark plate with white text (a pill is light, an edge chip dark, unless tone=)
  const light = look !== "bare" && (p.tone ?? (look === "pill" ? "light" : "dark")) === "light";
  // each chip on its spoken word, else 4 frames after the one before
  const starts: number[] = [];
  shaped.forEach((_, i) => {
    const said = p.lineStartMs?.[i];
    const own = said != null ? (said - entry.startMs) / 1000 : 0;
    starts.push(i === 0 ? Math.max(0, own) : Math.max(own, starts[i - 1] + CHIP.staggerS));
  });
  const ops: (Text | Fill | undefined)[] = [];
  shaped.forEach((s, i) => {
    const pr = prog(t, starts[i], CHIP.inS);
    if (pr <= 0) return;
    const e = easeOut(pr);
    const w = widths[i];
    const x = under
      ? (W - w) / 2
      : room.side === "right"
        ? clamp(room.inner + Math.max(...widths) - w, CHIP.frameGap * W, W - CHIP.frameGap * W - w)
        : clamp(room.inner - Math.max(...widths), CHIP.frameGap * W, W - w);
    const y = top + i * (chipH + gap) + (1 - e) * 0.3 * cap;
    const k = 0.9 + 0.1 * e;
    const cx = x + w / 2;
    const cyc = y + chipH / 2;
    const op = smooth(pr) * exit;
    // the stack lines up on its outer edge; an edge chip's accent bar is there too (on the inner edge it reads as a
    // text cursor)
    const barLeft = room.side === "left";
    if (look !== "bare")
      ops.push(
        fill(
          cx - (w * k) / 2,
          cyc - (chipH * k) / 2,
          w * k,
          chipH * k,
          light ? "rgba(255,255,255,0.96)" : "rgba(14,16,20,0.8)",
          op,
          L.radius * chipH * k,
          {
            shadow: { dx: 0, dy: r2(0.15 * cap), blur: r2(0.8 * cap), color: "rgba(0,0,0,0.22)" },
          },
        ),
      );
    if (look === "edge") {
      const bx = barLeft ? cx - (w * k) / 2 : cx + (w * k) / 2 - edgeW * k;
      ops.push(fill(bx, cyc - (chipH * k) / 2, edgeW * k, chipH * k, p.accent ?? c.accent, op));
    }
    const size = cap / s.capEm;
    const tx = x + padX + (barLeft ? edgeW : 0) - inkEm(s).l * size;
    const ink = light ? "#15171A" : "#FFFFFF";
    ops.push(
      text(s, chipFont(p), size, tx, y + chipH / 2 + cap / 2, ink, op, {
        blur: (1 - e) * 0.18 * cap,
        scale: { k, cx, cy: cyc },
        shadow: look === "bare",
      }),
    );
  });
  return kept(ops);
}

// --- tags: the lower third ---

function lowerThirdOps(
  p: TagProps,
  t: number,
  blockS: number,
  exit: number,
  head: Head | undefined,
  c: TitleContext,
): (Text | Fill)[] {
  const H = c.height;
  const W = c.width;
  const name = p.shapes![keyOf(LOWER.name.font, LOWER.name.trackingEm, p.lines[0])];
  const role = p.lines[1] ? p.shapes![keyOf(LOWER.role.font, LOWER.role.trackingEm, p.lines[1])] : undefined;
  if (!name) return [];
  // sized by the height, which a portrait frame (9:16) makes 1.8× the width: the plate shrinks to fit between the
  // frame margins
  const fitW = W - 2 * ROOM.marginX * W;
  const natural = (() => {
    const n = LOWER.name.cap * H;
    const r = LOWER.role.cap * H;
    const tw = Math.max(widthEm(name) * (n / name.capEm), role ? widthEm(role) * (r / role.capEm) : 0);
    return Math.max(3, LOWER.bar * H) + 2 * LOWER.padX * n + tw;
  })();
  const fit = Math.min(1, fitW / natural);
  const nc = LOWER.name.cap * H * fit;
  const rc = LOWER.role.cap * H * fit;
  const ns = nc / name.capEm;
  const rs = role ? rc / role.capEm : 0;
  const padX = LOWER.padX * nc;
  const padY = LOWER.padY * nc;
  const bar = Math.max(3, LOWER.bar * H * fit);
  const textW = Math.max(widthEm(name) * ns, role ? widthEm(role) * rs : 0);
  const plateW = bar + padX + textW + padX;
  // the role's descenders want a little more room below than a cap
  const plateH = padY + nc + (role ? LOWER.gap * nc + rc + 0.2 * rc : 0) + padY;
  const at = bottomCorner(head, W, H, plateW, plateH, LOWER.bottom, p.side);
  const fromLeft = at.side === "left";
  const accent = p.accent ?? c.accent;
  const outK = clamp01((blockS - t) / LOWER.outS);
  const g = easeOut(prog(t, 0, LOWER.inS));
  const slideOut = (1 - easeOut(outK)) * 0.4 * nc * (fromLeft ? -1 : 1);
  const op = outK;
  const w = plateW * g;
  const px = (fromLeft ? at.x : at.x + plateW - w) + slideOut;
  const ops: (Text | Fill | undefined)[] = [
    fill(px, at.y, w, plateH, LOWER.plate, op, LOWER.radius * nc, {
      shadow: { dx: 0, dy: r2(0.2 * nc), blur: r2(1.2 * nc), color: "rgba(0,0,0,0.18)" },
    }),
    fill(fromLeft ? px : px + w - bar, at.y, Math.min(bar, w), plateH, accent, op, 0),
  ];
  const textX0 = at.x + bar + padX + slideOut;
  const lines: [ShapedLine | undefined, string, number, number, number, string][] = [
    [name, LOWER.name.font, ns, at.y + padY + nc, 0.08, "#FFFFFF"],
    [role, LOWER.role.font, rs, at.y + padY + nc + LOWER.gap * nc + rc, 0.08 + 4 / 30, "rgba(255,255,255,0.78)"],
  ];
  for (const [s, font, size, baseline, start, color] of lines) {
    if (!s) continue;
    const k = prog(t, start, 0.3);
    if (k <= 0) continue;
    const e = easeOut(k);
    const dx = (1 - e) * 0.6 * nc * (fromLeft ? -1 : 1);
    const lineW = widthEm(s) * size;
    const x = (fromLeft ? textX0 : at.x + plateW - padX - lineW + slideOut) - inkEm(s).l * size + dx;
    // wiped in behind the plate's growing edge (from the left), else faded
    const edge = px + w - padX * 0.4;
    ops.push(
      text(s, font, size, x, baseline, color, (fromLeft ? 1 : smooth(k)) * op, {
        ...(fromLeft && g < 1 ? { wipe: [edge - 0.8 * nc, edge] as [number, number] } : {}),
      }),
    );
  }
  return kept(ops);
}

// --- the title family ---

function titleStyleOps(
  p: TitleProps,
  t: number,
  blockS: number,
  exit: number,
  head: Head | undefined,
  c: TitleContext,
): (Text | Fill)[] {
  if (p.style === "chapter") return chapterOps(p, t, exit, c);
  if (p.style === "stamp") return stampOps(p, t, exit, head, c);
  if (p.style === "later") return laterOps(p, t, exit, head, c);
  return terminalOps(p, t, exit, head, c);
}

function chapterOps(p: TitleProps, t: number, exit: number, c: TitleContext): (Text | Fill)[] {
  const W = c.width;
  const H = c.height;
  const { kicker, title } = chapterParts(p.lines);
  const ts = p.shapes![keyOf(CHAPTER.title.font, CHAPTER.title.trackingEm, title)];
  const ks = kicker ? p.shapes![keyOf(CHAPTER.kicker.font, CHAPTER.kicker.trackingEm, kicker)] : undefined;
  if (!ts) return [];
  const accent = p.accent ?? c.accent;
  const color = p.color ?? "#FFFFFF";
  let tc = CHAPTER.title.cap * H;
  tc = Math.min(tc, (CHAPTER.maxW * W) / (widthEm(ts) / ts.capEm));
  const tsz = tc / ts.capEm;
  const kc = CHAPTER.kicker.cap * H;
  const ksz = ks ? kc / ks.capEm : 0;
  const gap = 0.8 * tc;
  const ruleGap = 0.85 * tc;
  const ruleH = Math.max(2, 0.0028 * H);
  const groupH = (ks ? kc + gap : 0) + tc + ruleGap + ruleH;
  const top = H / 2 - groupH / 2;
  const kBase = top + kc;
  const tBase = top + (ks ? kc + gap : 0) + tc;
  const ruleY = tBase + ruleGap;
  const card = (p.bg ?? "card") === "card";
  const ops: (Text | Fill | undefined)[] = [
    card
      ? fill(0, 0, W, H, CHAPTER.card, smooth(prog(t, 0, 0.25)) * exit)
      : fill(0, 0, W, H, "#000000", 0.6 * smooth(prog(t, 0, 0.25)) * exit),
  ];
  const centred = (s: ShapedLine, size: number) => W / 2 - ((inkEm(s).l + inkEm(s).r) / 2) * size;
  if (ks)
    ops.push(
      ...lettersIn(
        ks,
        CHAPTER.kicker.font,
        ksz,
        centred(ks, ksz),
        kBase,
        () => "rgba(255,255,255,0.66)",
        t,
        0.2,
        0.35,
        0.3,
        exit,
        { cap: kc, blurCaps: 0.3 },
      ),
    );
  ops.push(
    ...lettersIn(ts, CHAPTER.title.font, tsz, centred(ts, tsz), tBase, () => color, t, 0.35, 0.6, 0.35, exit, {
      cap: tc,
      blurCaps: 0.3,
    }),
  );
  const rw = 0.06 * W * easeOut(prog(t, 0.75, 0.45));
  ops.push(fill(W / 2 - rw / 2, ruleY, rw, ruleH, accent, exit, ruleH / 2));
  return kept(ops);
}

function stampOps(p: TitleProps, t: number, exit: number, head: Head | undefined, c: TitleContext): (Text | Fill)[] {
  const W = c.width;
  const H = c.height;
  const line = p.lines.join(" · ").toUpperCase();
  const s = p.shapes![keyOf(STAMP.font, STAMP.trackingEm, line)];
  if (!s) return [];
  // sized by the height, so on a portrait frame a long stamp could outrun the width: it shrinks to the margins
  const cap = Math.min(STAMP.cap * H, ((W - 2 * ROOM.marginX * W) * s.capEm) / widthEm(s));
  const size = cap / s.capEm;
  const w = widthEm(s) * size;
  const at = bottomCorner(head, W, H, w, cap, STAMP.bottom, p.side);
  const accent = p.accent ?? c.accent;
  const color = p.color ?? "#FFFFFF";
  // the letters close up from a little wider as they come in (tracked from the aligned edge)
  const n = s.glyphs.length;
  const spread = (1 - easeOut(prog(t, 0, 1.3))) * STAMP.spreadEm * size;
  const x0 = at.side === "left" ? at.x - inkEm(s).l * size : at.x + w - inkEm(s).r * size - spread * (n - 1);
  const chars = Array.from(line); // the stamp is ASCII and a middle dot: code points are its glyphs
  const colorOf = (i: number) => (chars[i] === "·" ? accent : color);
  return lettersIn(s, STAMP.font, size, x0, at.y + cap, colorOf, t, 0.05, Math.min(0.6, 0.03 * n), 0.35, exit, {
    shadow: true,
    spread,
    cap,
    blurCaps: 0.35,
  });
}

function laterOps(p: TitleProps, t: number, exit: number, head: Head | undefined, c: TitleContext): (Text | Fill)[] {
  const W = c.width;
  const H = c.height;
  const sub = p.lines[1] ? p.shapes![keyOf(LATER.sub.font, LATER.sub.trackingEm, p.lines[1].toUpperCase())] : undefined;
  const shapedOf = (l: string) => p.shapes![keyOf(LATER.main.font, LATER.main.trackingEm, l)];
  const card = p.bg === "card";
  const color = p.color ?? "#FFFFFF";
  const accent = p.accent ?? c.accent;
  // a portrait frame: no room beside the head, so centred under the chin
  const under = !card && !!head && isPortrait(W, H) ? underChin(head, W, H) : undefined;
  const beside = !card && !!head && !under;
  const ruled = beside || !!under;
  const room = roomBeside(head, W, p.side);
  // the lines and their cap: on a card, one line centred; beside the head (or under it), one line or two, whichever
  // is bigger
  const maxW = beside ? room.x1 - room.x0 : under ? under.x1 - under.x0 : 0.84 * W;
  let best: { lines: ShapedLine[]; cap: number } | undefined;
  for (const brk of ruled ? laterBreaks(p.lines[0]) : laterBreaks(p.lines[0]).slice(0, 1)) {
    const lines = brk.map(shapedOf);
    if (lines.some((l) => !l)) continue;
    const wEm = Math.max(...lines.map((l) => widthEm(l) / l.capEm));
    const cap = Math.min((ruled ? LATER.besideCap : LATER.main.cap) * H, maxW / wEm);
    if (!best || cap > best.cap * 1.08) best = { lines, cap };
  }
  if (!best) return [];
  const n = best.lines.length;
  const sc = LATER.sub.cap * H;
  // under the chin, the main cap shrinks to fit above the bottom margin: the group is this many main caps tall
  // (rule, gaps and lines), plus the subtitle's own cap
  const capsTall = (ruled ? 0.05 + 0.45 : 0) + 1 + (n - 1) * 1.22 + (sub ? 0.55 : 0);
  const mc = under ? Math.min(best.cap, (under.bottom - under.top - (sub ? sc : 0)) / capsTall) : best.cap;
  const lead = 1.22 * mc;
  const ss = sub ? sc / sub.capEm : 0;
  const ruleH = Math.max(3, 0.05 * mc);
  const ruleGap = 0.45 * mc;
  const subGap = 0.55 * mc;
  const groupH = (ruled ? ruleH + ruleGap : 0) + mc + (n - 1) * lead + (sub ? subGap + sc : 0);
  const cy = beside ? head.cy + 0.1 * head.h : H / 2;
  const top = under
    ? clamp(under.top, ROOM.marginY * H, under.bottom - groupH)
    : clamp(cy - groupH / 2, ROOM.marginY * H, H - ROOM.marginY * H - groupH);
  const ops: (Text | Fill | undefined)[] = [];
  if (card) ops.push(fill(0, 0, W, H, LATER.card, smooth(prog(t, 0, 0.12)) * exit));
  // beside the head the text hangs from the edge nearer the person, the block centred in the room
  const blockW = Math.max(...best.lines.map((l) => widthEm(l) * (mc / l.capEm)), sub ? widthEm(sub) * ss : 0);
  const towardLeft = room.side === "right";
  const bx0 = beside ? clamp((room.x0 + room.x1) / 2 - blockW / 2, ROOM.marginX * W, W - ROOM.marginX * W - blockW) : 0;
  const xFor = (s: ShapedLine, size: number) => {
    const k = inkEm(s);
    if (!beside) return W / 2 - ((k.l + k.r) / 2) * size;
    return towardLeft ? bx0 - k.l * size : bx0 + blockW - k.r * size;
  };
  let y = top;
  if (ruled) {
    const rw = 0.9 * mc * easeOut(prog(t, 0.05, 0.3));
    const rx = under ? W / 2 - rw / 2 : towardLeft ? bx0 : bx0 + blockW - rw;
    ops.push(fill(rx, y, rw, ruleH, accent, exit, ruleH / 2));
    y += ruleH + ruleGap;
  }
  best.lines.forEach((s, i) => {
    const size = mc / s.capEm;
    const base = y + mc + i * lead;
    const st = 0.08 * i;
    const k = prog(t, st, 0.3);
    const x = xFor(s, size);
    const cx = x + ((inkEm(s).l + inkEm(s).r) / 2) * size;
    ops.push(
      text(s, LATER.main.font, size, x, base, color, clamp01((t - st) / 0.1) * exit, {
        shadow: !card,
        scale: { k: 1 + 0.08 * (1 - easeOut(k)), cx, cy: base - mc / 2 },
      }),
    );
  });
  if (sub) {
    const k2 = prog(t, 0.2, 0.35);
    const base = y + mc + (n - 1) * lead + subGap + sc;
    ops.push(
      text(sub, LATER.sub.font, ss, xFor(sub, ss), base + (1 - easeOut(k2)) * 0.4 * sc, accent, smooth(k2) * exit, {
        shadow: !card,
      }),
    );
  }
  return kept(ops);
}

// --- terminal ---

interface TermLine {
  s: ShapedLine;
  /** glyphs of the prompt (`$ ` or `> `), drawn in the prompt colour as the line starts */
  prompt: number;
  kind: "cmd" | "out" | "typed";
  /** block seconds the line starts and its last letter lands */
  start: number;
  end: number;
  /** per glyph, block seconds it appears */
  at: number[];
}

/** A fixed jitter per letter, so the typing has a hand's rhythm and the same one every render. */
const jitter = (i: number) => {
  const x = Math.sin(i * 12.9898 + 78.233) * 43758.5453;
  return x - Math.floor(x);
};

/** When each line and letter of a terminal block appears. */
export function terminalSchedule(lines: string[], shaped: ShapedLine[]): TermLine[] {
  let t = 0.3;
  let sawCmd = false;
  let n = 0;
  return lines.map((l, li) => {
    const s = shaped[li];
    const m = /^([$>#])\s/.exec(l);
    const kind: TermLine["kind"] = m ? "cmd" : sawCmd ? "out" : "typed";
    if (m) sawCmd = true;
    const prompt = m ? m[0].length : 0;
    const at: number[] = [];
    if (kind === "out") {
      t += 0.25;
      s.glyphs.forEach(() => at.push(t));
      const line = { s, prompt, kind, start: t, end: t, at };
      t += 0.08;
      return line;
    }
    if (li > 0) t += 0.35;
    const start = t;
    s.glyphs.forEach((_, i) => {
      if (i < prompt) {
        at.push(start);
        return;
      }
      if (i === prompt && prompt) t += 0.15;
      t += (1 / TERM.cps) * (0.55 + 0.9 * jitter(n++));
      at.push(t);
    });
    return { s, prompt, kind, start, end: t, at };
  });
}

function terminalOps(p: TitleProps, t: number, exit: number, head: Head | undefined, c: TitleContext): (Text | Fill)[] {
  const W = c.width;
  const H = c.height;
  const shaped = p.lines.map((l) => p.shapes![keyOf(TERM.font, 0, l)]);
  if (shaped.some((s) => !s)) return [];
  const panel = p.panel ?? true;
  const capEm = shaped[0].capEm;
  const advEm = (() => {
    const s = shaped.find((x) => x.glyphs.length > 1);
    return s ? s.glyphs[1].x - s.glyphs[0].x : 0.6;
  })();
  // the cursor sits after a typed line, so it needs one column more than its letters
  const sched0 = terminalSchedule(p.lines, shaped);
  const cols = Math.max(...p.lines.map((l, i) => l.length + (sched0[i].kind === "out" ? 0 : 1)));
  const padEm = panel ? 0.8 : 0;
  const textW = (cap: number) => (cols * advEm + 2 * padEm) * (cap / capEm);
  const widthAt = (cap: number) => Math.max(textW(cap), panel ? TERM.minW * W : 0);
  const heightAt = (cap: number) => {
    const sz = cap / capEm;
    return (panel ? 1.3 * sz : 0) + 2 * padEm * sz + cap + (p.lines.length - 1) * TERM.lineEm * sz + 0.15 * sz;
  };
  const mX = ROOM.marginX * W;
  const mY = ROOM.marginY * H;
  const full = (panel ? TERM.cap : TERM.bareCap) * H;
  const min = Math.min(full, TERM.minCap * H);
  // beside the head on the freer side (or side=): between the frame's edge and the face box itself, so it may cover
  // hair, an ear or a shoulder but never the face. At full size if it fits, else as small as TERM.minCap
  const left = head ? head.face.x0 - TERM.faceGap * W - TERM.edge * W : 0;
  const right = head ? W - TERM.edge * W - (head.face.x1 + TERM.faceGap * W) : 0;
  const side = p.side ?? (right >= left ? "right" : "left");
  const band = side === "right" ? right : left;
  let cap = full;
  let mode: "beside" | "below" | "low" | "under" = head ? "beside" : "low";
  const under = head && isPortrait(W, H) ? underChin(head, W, H) : undefined;
  if (under) {
    // a portrait frame: no band beside the face, so centred under the chin, shrunk to the width and to the room
    // above the bottom margin (the width wins over TERM.minCap: a terminal off the frame reads worse than a small one)
    mode = "under";
    const fitW = (W - 2 * TERM.edge * W) / textW(full);
    const fitH = (under.bottom - under.top) / heightAt(full);
    cap = full * Math.min(1, fitW, Math.max(fitH, min / full));
    cap = Math.min(cap, full * fitW);
  } else if (head && widthAt(cap) > band) {
    cap = Math.max(min, full * (band / textW(full)));
    if (widthAt(cap) > band) {
      // under the chin on that side, over the body; else centred low
      cap = full;
      mode = head.face.y1 + 0.015 * H + heightAt(cap) <= H - 0.04 * H ? "below" : "low";
      if (mode === "low") cap = Math.max(min, Math.min(full, full * ((W - 2 * mX) / textW(full))));
    }
  }
  const size = cap / capEm;
  const lineH = TERM.lineEm * size;
  const pad = padEm * size;
  const header = panel ? 1.3 * size : 0;
  const pw = widthAt(cap);
  const ph = heightAt(cap);
  let px: number;
  let py: number;
  if (mode === "beside") {
    // hugging the face side of the band, a little below the eyes
    px = side === "right" ? head!.face.x1 + TERM.faceGap * W : head!.face.x0 - TERM.faceGap * W - pw;
    px = clamp(px, TERM.edge * W, W - TERM.edge * W - pw);
    py = clamp(head!.cy + 0.15 * head!.h - ph / 2, mY, H - 0.05 * H - ph);
  } else if (mode === "below") {
    px = side === "right" ? W - TERM.edge * W - pw : TERM.edge * W;
    py = head!.face.y1 + 0.015 * H;
  } else if (under) {
    px = W / 2 - pw / 2;
    py = clamp(under.top, mY, under.bottom - ph);
  } else {
    px = W / 2 - pw / 2;
    py = clamp(0.76 * H - ph / 2, mY, H - mY - ph);
  }
  const sched = terminalSchedule(p.lines, shaped);
  const accent = p.accent ?? TERM.prompt;
  const inK = easeOut(prog(t, 0, 0.18));
  const op = smooth(prog(t, 0, 0.18)) * exit;
  const ops: (Text | Fill | undefined)[] = [];
  if (panel) {
    const k = 0.97 + 0.03 * inK;
    const cx = px + pw / 2;
    const cyy = py + ph / 2;
    ops.push(
      fill(cx - (pw * k) / 2, cyy - (ph * k) / 2, pw * k, ph * k, TERM.panel, op, 0.45 * size, {
        border: { width: 1, color: "rgba(255,255,255,0.08)" },
        shadow: { dx: 0, dy: r2(0.5 * size), blur: r2(1.4 * size), color: "rgba(0,0,0,0.35)" },
      }),
    );
    for (let i = 0; i < 3; i++) {
      const rr = 0.16 * size;
      ops.push(
        fill(
          px + pad + i * 0.55 * size - rr,
          py + header * 0.62 - rr,
          2 * rr,
          2 * rr,
          "rgba(255,255,255,0.16)",
          op,
          rr,
        ),
      );
    }
  }
  const x0 = px + pad;
  let cursor: { x: number; base: number } | undefined;
  let typing = false;
  sched.forEach((L, li) => {
    if (t < L.start) return;
    const base = py + header + pad + cap + li * lineH;
    const shown = L.at.map((a, i) => (a <= t ? i : -1)).filter((i) => i >= 0);
    const promptIdx = shown.filter((i) => i < L.prompt);
    const restIdx = shown.filter((i) => i >= L.prompt && L.s.glyphs[i].ink);
    const col = L.kind === "out" ? TERM.output : (p.color ?? TERM.text);
    ops.push(
      text(L.s, TERM.font, size, x0, base, accent, op, {
        idx: promptIdx.filter((i) => L.s.glyphs[i].ink),
        shadow: !panel,
      }),
    );
    ops.push(text(L.s, TERM.font, size, x0, base, col, op, { idx: restIdx, shadow: !panel }));
    if (L.kind !== "out") {
      const next = shown.length;
      const gx = next < L.s.glyphs.length ? L.s.glyphs[next].x : (L.s.glyphs[L.s.glyphs.length - 1]?.x ?? 0) + advEm;
      cursor = { x: x0 + gx * size, base };
      if (t < L.end) typing = true;
    }
  });
  if (cursor) {
    // solid while typing, then blinking (0.53 s on, 0.53 s off)
    const done = Math.max(...sched.map((L) => L.end));
    if (typing || t < done || Math.floor((t - done) / 0.53) % 2 === 0)
      ops.push(
        fill(
          cursor.x,
          cursor.base - 1.12 * cap,
          0.92 * advEm * size,
          1.38 * cap,
          p.color ?? TERM.text,
          0.85 * op,
          0.06 * size,
        ),
      );
  }
  return kept(ops);
}
