// client/fold-frame.ts — one frame of the fold lane: what is drawn, and what each spot on it means.
//
// In: the laid-out view, the canvas size, and the gesture, playhead, band and findings of the
// moment. Out: a FoldFrame, which fold-paint.ts draws and foldHitAt reads.
//
// While a clip edge is dragged the frame shows the previewed view (trim-drag.ts dragPreview), so
// `frame.view` is what is on screen. The view passed in is never changed: the drag itself keeps
// mapping the pointer through that one.
//
// Must not know: the canvas, mouse events, the store's live state, or what a press does.

import { plus, zero } from "../lib/clock-types.js";
import type { CompT, RefT } from "../lib/clock-types.js";
import { compToX, compToXClamped, edgeX, segAtX, xToComp, xToCompHeld, type LaidOut, type Slot } from "../lib/fst/layout.js";
import { isSped } from "../lib/fst/sped-clips.js";
import { onCross, type Cross, type Measure } from "./frame.js";
import { flagAt, markerFlags, type Flag, type Marker } from "./marker-lane.js";
import { DPR, WORD_MIN_PXPS } from "./paint.js";
import { zoomBucket } from "./peaks.js";
import { ellipsize, wrapText } from "./fit-text.js";
import { sectionAt, type Section } from "../lib/fst/sections.js";
import { keptAt, type KeptSegment, type SourcedSegment, type ViewSegment } from "../lib/fst/types.js";
import type { DragState } from "./store.js";
import { atTrimFloor, dragPreview, edgeCands, handleHalf, HANDLE_PX, pickEdge, seated, type Edge, type EdgeAt, type TrimView } from "./trim-drag.js";
import { middleX, sameSpace, spaceGrip, spacePreview, spotAt, THREE_TARGETS_PX, type HeldSpace, type SpaceGrip, type SpotAt } from "./space-drag.js";
import { fmtDur, fmtR, niceStep, rangeIn } from "./util.js";

// The strips above the clips, top to bottom: the whole episode (not scrolled), one flag per
// finding, then the ruler with the gutter that arms a listening range.
/** height of the overview strip; the marker lane starts here */
export const OVERB = 28;
/** height of the marker lane */
export const MARKB = 46;
/** top of the clips */
export const RB = 40 + OVERB + MARKB;

/** Fonts a width is measured in here and the text drawn in there. */
export const FOLD_FONT = { badge: "600 15px sans-serif", word: "20px -apple-system,sans-serif", flag: "bold 18px sans-serif", ruler: "22px sans-serif", section: "600 23px -apple-system,sans-serif", mark: "18px sans-serif", space: "600 20px -apple-system,sans-serif" };

const HANDLE = HANDLE_PX * DPR;
/** from further out than this a cut is not marked: an hour has hundreds */
const MARKS_MIN_PXPS = 2;

/** What the frame reads of the view (the store's view slice is one). */
export interface FoldCamera extends Omit<TrimView, "words"> {
  words: readonly { t: RefT; e: RefT; w?: string; ref: string }[];
  scrollX: number;
  /** width of the whole composition, content px */
  totalPx: number;
  /** index of the current clip */
  sel: number;
  /** tau id of the clicked clip */
  pick: string | null;
}

export interface FoldInputs {
  view: FoldCamera;
  /** canvas px */
  size: { w: number; h: number };
  drag: DragState | null;
  hoverEdge: EdgeAt | null;
  /** a space between two clips as it is being made, and the one under the pointer */
  space?: HeldSpace | null;
  hoverSpace?: SpaceGrip | null;
  /** where the open menu would split */
  spot?: { tauId: string; at: RefT } | null;
  /** the edge the arrow keys move, by the clip it is on */
  pickedEdge?: { tauId: string; edge: Edge } | null;
  /** the playhead, composition time */
  head: CompT;
  /** the armed listening range; `core` is the finding itself where the range was widened */
  band: { range: readonly [CompT, CompT]; core: readonly [CompT, CompT] | null; loop: boolean } | null;
  markers: readonly Marker[];
  /** row of the problems cursor, -1 for none */
  cursor: number;
  selection: { t0: CompT; t1: CompT } | null;
  sections?: readonly Section[];
  /** which overlay layers are on, by layer id */
  layers: Readonly<Record<string, boolean>>;
  edit: boolean;
  measure: Measure;
}

/** A section over the lane (canvas px): its name in a box, how long it is under it. */
export interface SectionPaint { i: number; x: number; w: number; /** on the lighter ground */ shade: boolean; lines: string[]; long: string; box: { x: number; y: number; w: number; h: number } }
/** the height of a line of a section's name, and the room beside it */
export const NAME_LINE = 28;
export const NAME_PAD = 9;

/** A stretch of a recording and the x-range it fills. */
export interface Wave { ref: string; t0: RefT; t1: RefT; x: number; w: number }
export interface Word { x: number; text: string }

export type ClipBody =
  | { kind: "silence"; label: "struck" }
  /** time of the composition's own; `label` where it fits */
  | { kind: "space"; label: string | null; /** the ends that are grabbed inside it */ grips: { x: number; hot: boolean }[] }
  | { kind: "cut"; wave: Wave | null }
  | { kind: "mark"; look: "source-change" | "collapsed-skip" | "jump"; label: string }
  | {
      kind: "kept";
      wave: Wave | null;
      wordLines: number[];
      /** the word edge before it was snapped, and the clip edge it was snapped to */
      raw: { x: number; edge: number; start: boolean }[];
      /** where the recording's labels go: source times t0..t1 across the clip */
      labels: { ref: string | undefined; t0: RefT; t1: RefT } | null;
      /** the strip of words along the bottom; null = no strip */
      words: Word[] | null;
    };

export interface ClipPaint {
  x: number;
  w: number;
  body: ClipBody;
  badge: { x: number; w: number; text: string } | null;
  current: boolean;
  /** the clicked clip, with its ✕ where there is room for one */
  picked: { cross: (Cross & { tauId: string }) | null } | null;
}

/** A clip edge that can be dragged. */
export interface Handle extends EdgeAt {
  x: number;
  y0: number;
  y1: number;
  half: "top" | "bottom" | null;
  hot: boolean;
  /** the side its clip is on: -1 left, 1 right */
  dir: -1 | 1;
  /** how far the hover wash runs into the clip */
  reach: number;
}

/** The middle of a cut, which pulls its two clips apart. */
export interface Middle { x: number; y0: number; y1: number; hot: boolean }

/** A flag, with its name where there is room before the next one, else its count. */
export interface FlagPaint extends Flag { text: string | null; count: string | null }

export interface FoldFrame {
  w: number;
  h: number;
  /** the view on screen */
  view: LaidOut<ViewSegment> & { layout: readonly Slot[]; scrollX: number; pxps: number; totalPx: number };
  /** zoom bucket of the waveform tiles */
  bucket: number;
  edit: boolean;
  headC: CompT;
  clips: ClipPaint[];
  ruler: { x: number; label: string }[];
  band: { x0: number; x1: number; core: [number, number] | null; loop: boolean } | null;
  flags: FlagPaint[];
  /** the problems cursor on the marker lane */
  cursorX: number | null;
  /** the section on screen: the playhead's while it is in view, else the middle's; -1 for none */
  section: number;
  /** the sections over the lane, from far out; `lines` empty where a name has no room */
  names: SectionPaint[];
  overview: { cells: { x: number; w: number; i: number }[]; ticks: { x: number; err: boolean }[]; x0: number; x1: number } | null;
  head: number | null;
  wordsHidden: boolean;
  handles: Handle[];
  middles: Middle[];
  /** how long the space being made is; the line the open menu's split is at */
  making: { x: number; w: number; text: string } | null;
  spot: number | null;
  /** the edge being dragged, or the picked one */
  trim: { x: number; side: Edge; text: string } | null;
  selection: { t0: CompT; t1: CompT; x0: number; x1: number; text: string } | null;
}

/** What is under a point. Every kind needs an answer wherever a press or a click is handled. */
export type FoldTarget =
  /** the whole-episode strip; `px` is the content x it stands for */
  | { kind: "overview"; px: number; section?: number }
  /** a section's name on the lane */
  | { kind: "section"; i: number }
  | { kind: "flag"; nav: number }
  /** the marker lane, between flags */
  | { kind: "markerLane" }
  /** an end of the armed range */
  | { kind: "bandEdge"; end: "t0" | "t1" }
  | { kind: "gutter" }
  /** the clicked clip's ✕ */
  | { kind: "remove"; tauId: string }
  | { kind: "selectionEdge"; end: "t0" | "t1"; /** its other end */ fixed: number }
  | { kind: "trim"; segIdx: number; edge: Edge; tauId: string; at: RefT }
  /** an end of a space, or the middle of a cut that has none yet */
  | ({ kind: "space" } & SpaceGrip)
  | { kind: "clip"; segIdx: number; sped: boolean }
  /** past either end of the composition */
  | { kind: "empty" };

/** Content px on screen to canvas px. */
const toCanvas = (scrollX: number) => (px: number): number => (px - scrollX) * DPR;

/** The part of a clip on screen, and the source time it covers. */
function waveOnScreen(s: SourcedSegment, x: number, w: number, width: number): Wave | null {
  const x0 = Math.max(x, 0), x1 = Math.min(x + w, width);
  if (x1 <= x0 || w <= 0) return null;
  const span = s.sourceEnd - s.sourceStart;
  return { ref: s.sourceId, t0: plus(s.sourceStart, ((x0 - x) / w) * span), t1: plus(s.sourceStart, ((x1 - x) / w) * span), x: x0, w: x1 - x0 };
}

function keptBody(s: KeptSegment, x: number, w: number, { view: v, size, layers, measure }: FoldInputs): ClipBody {
  const t0 = s.sourceStart, t1 = s.sourceEnd, span = Math.max(1e-6, t1 - t0);
  const xOf = (t: number): number => x + ((t - t0) / span) * w;
  const close = v.pxps >= WORD_MIN_PXPS;
  const [lo, hi] = close && v.words.length ? rangeIn(v.words, t0, t1) : [0, 0], spoken = v.words.slice(lo, hi).filter((word) => word.ref === s.sourceId);
  const raw = [];
  if (layers.f_raw && s.rawStart != null) raw.push({ x: xOf(s.rawStart), edge: x, start: true });
  if (layers.f_raw && s.rawEnd != null) raw.push({ x: xOf(s.rawEnd), edge: x + w, start: false });
  // Whether there is a strip does not depend on `s.text`: a clip trimmed to nothing and reopened
  // keeps an empty stored text (lib/store/apply-edits.ts carveText only takes words away).
  let words: Word[] | null = null;
  if (layers.f_words && w > 50) {
    words = [];
    let end = -1e9;
    for (const { t, w: text = "" } of spoken) {   // each word under the place it starts, when it fits
      const wx = xOf(t);
      if (wx < end + 6) continue;
      words.push({ x: wx + 2, text });
      end = wx + measure(FOLD_FONT.word, text) + 2;
    }
    if (!spoken.length && s.text) words.push({ x: x + 6, text: s.text });
  }
  return {
    kind: "kept", wave: waveOnScreen(s, x, w, size.w), raw, words,
    wordLines: layers.f_wordlines ? spoken.map((word) => xOf(word.t)) : [],
    labels: close ? { ref: s.sourceId, t0, t1 } : null,
  };
}

function clipBody(s: ViewSegment, x: number, w: number, inp: FoldInputs): ClipBody {
  switch (s.type) {
    case "silence": {
      const long = (s.outEnd - s.outStart).toFixed(2), held = inp.space ?? inp.hoverSpace;
      // the one being made is not named yet
      const hot = (side: "start" | "end"): boolean => !!held && held.side === side && ("gap" in held.at ? held.at.gap === s.tauId : s.tauId === "");
      // narrow, it is the bare number: 0.5 s at the zoom the page opens with
      const label = [long + " s", String(Number(long))].find((t) => inp.measure(FOLD_FONT.space, t) + 8 <= w) ?? null;
      return { kind: "space", label: inp.space ? null : label, grips: inp.edit && inp.view.pxps >= WORD_MIN_PXPS && w > HANDLE ? [{ x, hot: hot("start") }, { x: x + w, hot: hot("end") }] : [] };
    }
    case "struck": return { kind: "silence", label: "struck" };
    case "kept": return keptBody(s, x, w, inp);
    case "visible-cut": return { kind: "cut", wave: waveOnScreen(s, x, w, inp.size.w) };
    case "collapsed-skip": return { kind: "mark", look: "collapsed-skip", label: "⋯ " + fmtDur(s.duration) + " ⋯" };
    case "source-change": return { kind: "mark", look: "source-change", label: s.toName || "source change" };
    case "jump": return { kind: "mark", look: "jump", label: "↩ jump" };
  }
}

/** A sped clip says so at its visible left, in as many words as fit. */
function spedBadge(s: KeptSegment, x: number, w: number, width: number, measure: Measure): ClipPaint["badge"] {
  const x0 = Math.max(x, 0) + 8, room = Math.min(x + w, width) - x0 - 8;
  for (const text of ["⏩ " + s.speed.toFixed(2).replace(/\.?0+$/, "") + "× · not editable here", "⏩"]) {
    const bw = measure(FOLD_FONT.badge, text) + 14;
    if (bw <= room) return { x: x0, w: bw, text };
  }
  return null;
}

function clipsOnScreen(inp: FoldInputs, canvasX: (px: number) => number): ClipPaint[] {
  const { view: v, size, edit, measure } = inp, out: ClipPaint[] = [];
  let labelled = -Infinity;   // where the last mark's label ends
  /** Further out the marks crowd: one keeps its line, and its label only clear of the one before. Furthest out they would cover the wave. */
  const thin = (body: ClipBody, mid: number, w: number): ClipBody | null => {
    if (body.kind !== "mark" || v.pxps >= WORD_MIN_PXPS) return body;
    if (v.pxps < MARKS_MIN_PXPS && w === 0) return null;
    const half = measure(FOLD_FONT.mark, body.label) / 2 + 6;
    if (mid - half < labelled) return { ...body, label: "" };
    labelled = mid + half;
    return body;
  };
  v.segs.forEach((s, i) => {
    const x = canvasX(v.layout[i].x), w = v.layout[i].w * DPR;
    if (x + w < 0 || x > size.w) return;
    const picked = edit && (s.type === "kept" || s.type === "silence") && s.tauId === v.pick ? s : null, body = thin(clipBody(s, x, w, inp), x + w / 2, w);
    if (!body) return;
    out.push({
      x, w, body, current: i === v.sel,
      badge: edit && s.type === "kept" && isSped(s) ? spedBadge(s, x, w, size.w, measure) : null,
      picked: picked && { cross: w > 40 ? { x: x + w - 18, y: RB + 18, tauId: picked.tauId } : null },
    });
  });
  return out;
}

/** Even composition times. They land unevenly: the lane is not linear in time across cuts. */
function rulerTicks(v: FoldCamera, width: number, canvasX: (px: number) => number): FoldFrame["ruler"] {
  const a = xToCompHeld(v, v.scrollX), b = xToCompHeld(v, v.scrollX + width / DPR);
  const from = Math.min(a, b), to = Math.max(a, b), step = niceStep(96 / Math.max(0.02, v.pxps)), out = [];
  for (let t = plus(zero<CompT>(), Math.ceil(from / step) * step); t <= to + step; t = plus(t, step)) {
    const px = compToX(v, t), x = canvasX(px);
    if (px >= 0 && x >= -2 && x <= width) out.push({ x, label: fmtR(t) });
  }
  return out;
}

/** The tick is always drawn. Only its name gives way when the next flag is close. */
function namedFlags(flags: readonly Flag[], measure: Measure): FlagPaint[] {
  return flags.map((f, i) => {
    const text = (f.n > 1 ? f.n + " " : "") + f.label, next = flags[i + 1]?.x ?? Infinity;
    const fits = measure(FOLD_FONT.flag, text) <= next - f.x - 6;
    return { ...f, text: fits ? text : null, count: !fits && f.n > 1 ? String(f.n) : null };
  });
}

/** What is on screen from too far out to edit is which section is where. A name stays in view while any
 *  of its section does, and wraps, then is cut, to the room there. */
function sectionNames(v: FoldCamera, sections: readonly Section[], { size: { w: width, h }, layers, measure }: FoldInputs, canvasX: (px: number) => number): SectionPaint[] {
  const most = Math.max(1, Math.min(4, Math.floor((h - RB) / NAME_LINE) - 2)), edges = [...sections.map((s) => compToXClamped(v, s.t0)), v.totalPx].map(canvasX);
  return sections.flatMap(({ text, t0, t1 }, i) => {
    const x = edges[i], x1 = edges[i + 1], a = Math.max(0, x), b = Math.min(width, x1), room = b - a - 2 * NAME_PAD;
    if (x1 <= 0 || x >= width || x1 <= x) return [];
    const whole = x >= -1 && x1 <= width + 1, wide = (font: string) => (s: string) => measure(font, s);
    const lines = layers.f_secnames && room >= (whole ? 60 : 160) ? wrapText(text, room, most, wide(FOLD_FONT.section)) : [];
    const long = lines.length ? ellipsize(fmtR(t1 - t0), room, wide(FOLD_FONT.ruler)) : "";
    const w = Math.max(...lines.map(wide(FOLD_FONT.section)), wide(FOLD_FONT.ruler)(long), 0) + 2 * NAME_PAD;
    return [{ i, x, w: x1 - x, shade: !!layers.f_secshade && i % 2 === 0, lines, long, box: { x: a, y: RB + 4, w, h: (lines.length + 1) * NAME_LINE + 8 } }];
  });
}

/** Every section, every finding and the window on screen, at their place in the whole composition. */
function overviewStrip(v: FoldCamera, sections: readonly Section[], markers: readonly Marker[], width: number): FoldFrame["overview"] {
  if (!(v.totalPx > 0)) return null;
  const at = (px: number): number => Math.round((px / v.totalPx) * width), ticks = new Map<number, boolean>();
  for (const m of markers) {
    const px = compToXClamped(v, m.t);
    if (px >= 0 && !ticks.has(at(px))) ticks.set(at(px), m.err);   // one per column
  }
  const edges = [...sections.map((s) => Math.max(0, compToXClamped(v, s.t0))), v.totalPx].map((px) => (px / v.totalPx) * width);
  const cells = sections.map((_, i) => ({ x: edges[i], w: edges[i + 1] - edges[i], i })).filter((c) => c.w > 0);
  return { cells, ticks: [...ticks].map(([x, err]) => ({ x, err })), x0: at(v.scrollX), x1: at(v.scrollX + width / DPR) };
}

/** Where the upper target of a cut ends and the lower one starts: the same y, but on a lane tall enough for a
 *  third between them. */
function cutBands(h: number): [upper: number, lower: number] {
  const tall = (h - RB) / DPR >= THREE_TARGETS_PX;
  return tall ? [RB + (h - RB) / 3, RB + ((h - RB) * 2) / 3] : [(RB + h) / 2, (RB + h) / 2];
}

function handlesOnScreen(v: FoldCamera, { w: width, h }: FoldInputs["size"], lit: readonly (EdgeAt | null)[], canvasX: (px: number) => number): Handle[] {
  const [upper, lower] = cutBands(h), out: Handle[] = [];
  v.segs.forEach((s, segIdx) => {
    if (s.type !== "kept" || isSped(s)) return;
    for (const edge of ["start", "end"] as const) {
      const x = canvasX(edgeX(v.layout, segIdx, edge));
      if (x < -4 || x > width + 4) continue;
      const half = handleHalf(v, segIdx, edge);
      out.push({
        segIdx, edge, x, half, y0: half === "bottom" ? lower + 2 : RB + 2, y1: half === "top" ? upper - 2 : h - 6,
        hot: lit.some((l) => l?.segIdx === segIdx && l.edge === edge), dir: edge === "end" ? -1 : 1,
        reach: Math.min(60 * DPR, v.layout[segIdx].w * DPR),
      });
    }
  });
  return out;
}

/** The third target of each cut that has one. */
function middlesOnScreen(v: FoldCamera, { h }: FoldInputs["size"], handles: readonly Handle[], hover: SpaceGrip | null): Middle[] {
  const [y0, y1] = cutBands(h);
  return y0 === y1 ? [] : handles.flatMap((e) => {
    const px = e.half === "top" ? middleX(v, e) : null;
    if (px === null) return [];
    const hit = hover && spaceGrip(v, px, true);
    return [{ x: e.x, y0: y0 + 4, y1: y1 - 4, hot: !!hit && sameSpace(hit.at, hover.at) }];
  });
}

/** The space being made, with its length: also when it is too short to hold it. */
function making(v: FoldCamera, h: HeldSpace, i: number, canvasX: (px: number) => number): FoldFrame["making"] {
  const next = "before" in h.at ? h.at.before : null, at = i >= 0 ? v.layout[i] : { x: v.layout[v.segs.findIndex((s) => s.type === "kept" && s.tauId === next)]?.x ?? 0, w: 0 };
  return { x: canvasX(at.x), w: at.w * DPR, text: h.seconds > 0 ? h.seconds.toFixed(2) + " s" : h.was > 0 ? "✕ release to take the space out" : "drag right for space" };
}

/** The line at the dragged edge. The previewed clip already ends where the pointer put it. */
function trimLine(v: FoldCamera, d: DragState, canvasX: (px: number) => number): FoldFrame["trim"] {
  const gone = atTrimFloor(keptAt(v.segs, d.segIdx), d.edge, d.previewSrc);
  return { x: canvasX(edgeX(v.layout, d.segIdx, d.edge)), side: d.edge, text: gone ? "✕ release to remove clip" : "trim " + d.edge };
}

function spotX(v: FoldCamera, { tauId, at }: NonNullable<FoldInputs["spot"]>, canvasX: (px: number) => number): number | null {
  const i = v.segs.findIndex((s) => s.type === "kept" && s.tauId === tauId), s = v.segs[i];
  return s?.type === "kept" ? canvasX(v.layout[i].x + ((at - s.sourceStart) / Math.max(1e-6, s.sourceEnd - s.sourceStart)) * v.layout[i].w) : null;
}

export function foldFrame(settled: FoldInputs): FoldFrame {
  const { size, head, markers, selection, edit, measure } = settled;
  const drag = settled.drag && seated(settled.view.segs, settled.drag);
  const parted = settled.space ? spacePreview(settled.view, settled.space) : null;
  const v: FoldCamera = { ...settled.view, ...(drag ? dragPreview(settled.view, drag, drag.previewSrc) : parted) };
  const inp = { ...settled, view: v }, canvasX = toCanvas(v.scrollX);
  /** both ends on the canvas; null when either has no place */
  const ends = (place: (view: FoldCamera, t: CompT) => number, [a, b]: readonly [CompT, CompT]): [number, number] | null => {
    const x0 = place(v, a), x1 = place(v, b);
    return x0 >= 0 && x1 >= 0 ? [canvasX(x0), canvasX(x1)] : null;
  };
  // An end inside removed material takes the nearest edge: a band still bounds playback when one
  // of its ends is in a gap, so it must not vanish.
  const armed = settled.band, band = armed && ends(compToXClamped, armed.range);
  const lints = !!settled.layers.f_lints && markers.length > 0;
  const flagX = (t: CompT): number | null => { const px = compToXClamped(v, t); return px < 0 ? null : canvasX(px); };
  const under = lints && settled.cursor >= 0 ? markers.find((m) => m.nav === settled.cursor) : undefined;
  const headPx = compToX(v, head), headX = canvasX(headPx);
  const headShown = headPx >= 0 && headX >= 0 && headX <= size.w, sections = settled.sections ?? [];
  const tools = edit && v.pxps >= WORD_MIN_PXPS;   // too far out to aim at an edge
  const sel = tools && selection ? { ...selection, at: ends(compToX, [selection.t0, selection.t1]) } : null;
  const picked = settled.pickedEdge ? seated(v.segs, { ...settled.pickedEdge, segIdx: v.sel }) : null;
  const handles = tools ? handlesOnScreen(v, size, [settled.hoverEdge, picked], canvasX) : [];
  return {
    w: size.w, h: size.h, edit, headC: head, bucket: zoomBucket(v.pxps),
    view: { segs: v.segs, layout: v.layout, scrollX: v.scrollX, pxps: v.pxps, totalPx: v.totalPx },
    clips: clipsOnScreen(inp, canvasX),
    ruler: rulerTicks(v, size.w, canvasX),
    band: armed && band && { x0: band[0], x1: band[1], loop: armed.loop, core: armed.core && ends(compToXClamped, armed.core) },
    flags: lints ? namedFlags(markerFlags(markers, flagX, size.w), measure) : [],
    cursorX: under ? flagX(under.t) : null,
    overview: lints || sections.length ? overviewStrip(v, sections, lints ? markers : [], size.w) : null,
    section: sectionAt(sections, headShown ? head : xToCompHeld(v, v.scrollX + size.w / DPR / 2)),
    names: v.pxps < WORD_MIN_PXPS && (settled.layers.f_secnames || settled.layers.f_secshade) ? sectionNames(v, sections, settled, canvasX) : [],
    head: headShown ? headX : null,
    wordsHidden: v.pxps < WORD_MIN_PXPS && v.words.length > 0 && !sections.length,   // the names are there instead
    handles,
    middles: settled.space ? [] : middlesOnScreen(v, size, handles, settled.hoverSpace ?? null),
    making: settled.space && parted ? making(v, settled.space, parted.gapIdx, canvasX) : null,
    spot: settled.spot ? spotX(v, settled.spot, canvasX) : null,
    trim: !tools ? null : drag ? trimLine(v, drag, canvasX) : picked && { x: canvasX(edgeX(v.layout, picked.segIdx, picked.edge)), side: picked.edge, text: `◂ ▸ ${picked.edge} of clip` },
    selection: sel?.at ? { t0: sel.t0, t1: sel.t1, x0: sel.at[0], x1: sel.at[1], text: (sel.t1 - sel.t0).toFixed(2) + "s selected" } : null,
  };
}

// ── what is under a point (canvas px) ──

/** Canvas x to content px. */
export const contentX = (f: FoldFrame, x: number): number => x / DPR + f.view.scrollX;
/** Composition time at x for a drag: every x has one. */
export const timeHeldAt = (f: FoldFrame, x: number): CompT => xToCompHeld(f.view, contentX(f, x));
/** The segment at x and the composition time a click there means. */
export function segmentAt(f: FoldFrame, x: number): { segIdx: number; comp: CompT } | null {
  const px = contentX(f, x), segIdx = segAtX(f.view.layout, px), s = f.view.segs[segIdx];
  return segIdx < 0 ? null : { segIdx, comp: xToComp(f.view, px) ?? (s?.type === "struck" ? s.at : f.headC) };
}
/** The content x the overview strip stands for at x, held to the composition. */
export const overviewPx = (f: FoldFrame, x: number): number => Math.max(0, Math.min(1, x / f.w)) * f.view.totalPx;

const editsAt = (f: FoldFrame, y: number): boolean => f.edit && f.view.pxps >= WORD_MIN_PXPS && y >= RB;

/** The space a press at x would drag: an end of one, or the middle of a cut. */
export function spaceGripAt(f: FoldFrame, x: number, y: number): SpaceGrip | null {
  const [upper, lower] = cutBands(f.h);
  return editsAt(f, y) ? spaceGrip(f.view, contentX(f, x), y >= upper && y < lower) : null;
}

/** What a right-click there is about; "far" from where edges are not on offer, null where it is not the lane's. */
export function menuSpotAt(f: FoldFrame, x: number, y: number): SpotAt | "far" | null {
  if (!f.edit || y < RB) return null;
  return editsAt(f, y) ? spotAt(f.view, contentX(f, x)) : "far";
}

/** The clip edge a press at x would drag; null over the strips, or when edges are not on offer. */
export function trimEdgeAt(f: FoldFrame, x: number, y: number): EdgeAt | null {
  if (!editsAt(f, y) || spaceGripAt(f, x, y)) return null;
  const hit = pickEdge(f.view.layout, edgeCands(f.view, contentX(f, x)), y < cutBands(f.h)[0]);
  return hit && { segIdx: hit.segIdx, edge: hit.edge };
}

const nearEnd = (r: { x0: number; x1: number } | null, x: number): "t0" | "t1" | null =>
  !r ? null : Math.abs(x - r.x0) <= HANDLE ? "t0" : Math.abs(x - r.x1) <= HANDLE ? "t1" : null;

/** What is under the point, the topmost first. */
export function foldHitAt(f: FoldFrame, x: number, y: number): FoldTarget {
  if (y < OVERB) return { kind: "overview", px: overviewPx(f, x), section: f.overview?.cells.find((c) => x >= c.x && x < c.x + c.w)?.i };
  if (y < OVERB + MARKB) {
    const flag = flagAt(f.flags, x);
    return flag ? { kind: "flag", nav: flag.nav } : { kind: "markerLane" };
  }
  if (y < RB) {
    const end = nearEnd(f.band, x);
    return end ? { kind: "bandEdge", end } : { kind: "gutter" };
  }
  const named = f.names.find(({ lines, box }) => lines.length && x >= box.x && x < box.x + box.w && y >= box.y && y < box.y + box.h);
  if (named) return { kind: "section", i: named.i };
  const cross = f.clips.find((c) => c.picked?.cross && onCross(c.picked.cross, x, y))?.picked?.cross;
  if (cross) return { kind: "remove", tauId: cross.tauId };
  const sel = f.selection, end = nearEnd(sel, x);   // a selection's own handles win over the clip edges under them
  if (sel && end) return { kind: "selectionEdge", end, fixed: end === "t0" ? sel.t1 : sel.t0 };
  const space = spaceGripAt(f, x, y);
  if (space) return { kind: "space", ...space };
  const edge = trimEdgeAt(f, x, y);
  if (edge) {
    const s = keptAt(f.view.segs, edge.segIdx);
    return { kind: "trim", ...edge, tauId: s.tauId, at: edge.edge === "start" ? s.sourceStart : s.sourceEnd };
  }
  const at = segmentAt(f, x);
  return at ? { kind: "clip", segIdx: at.segIdx, sped: f.edit && isSped(f.view.segs[at.segIdx]) } : { kind: "empty" };
}
