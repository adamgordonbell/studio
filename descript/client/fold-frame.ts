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
import { keptAt, type KeptSegment, type SourcedSegment, type ViewSegment } from "../lib/fst/types.js";
import type { DragState } from "./store.js";
import { atTrimFloor, dragPreview, edgeCands, handleHalf, HANDLE_PX, pickEdge, seated, type Edge, type EdgeAt, type TrimView } from "./trim-drag.js";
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
export const FOLD_FONT = { badge: "600 15px sans-serif", word: "20px -apple-system,sans-serif", flag: "bold 18px sans-serif" };

const HANDLE = HANDLE_PX * DPR;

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
  /** which overlay layers are on, by layer id */
  layers: Readonly<Record<string, boolean>>;
  edit: boolean;
  measure: Measure;
}

/** A stretch of a recording and the x-range it fills. */
export interface Wave { ref: string; t0: RefT; t1: RefT; x: number; w: number }
export interface Word { x: number; text: string }

export type ClipBody =
  | { kind: "silence"; label: "silence" | "struck" }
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
  overview: { ticks: { x: number; err: boolean }[]; x0: number; x1: number } | null;
  head: number | null;
  wordsHidden: boolean;
  handles: Handle[];
  /** the edge being dragged, or the picked one */
  trim: { x: number; side: Edge; text: string } | null;
  selection: { t0: CompT; t1: CompT; x0: number; x1: number; text: string } | null;
}

/** What is under a point. Every kind needs an answer wherever a press or a click is handled. */
export type FoldTarget =
  /** the whole-episode strip; `px` is the content x it stands for */
  | { kind: "overview"; px: number }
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
    case "silence": return { kind: "silence", label: "silence" };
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
  v.segs.forEach((s, i) => {
    const x = canvasX(v.layout[i].x), w = v.layout[i].w * DPR;
    if (x + w < 0 || x > size.w) return;
    const picked = edit && s.type === "kept" && s.tauId === v.pick ? s : null;
    out.push({
      x, w, body: clipBody(s, x, w, inp), current: i === v.sel,
      badge: edit && s.type === "kept" && isSped(s) ? spedBadge(s, x, w, size.w, measure) : null,
      picked: picked && { cross: w > 40 ? { x: x + w - 18, y: RB + 18, tauId: picked.tauId } : null },
    });
  });
  return out;
}

/** Even composition times. They land unevenly: the lane is not linear in time across cuts. */
function rulerTicks(v: FoldCamera, width: number, canvasX: (px: number) => number): FoldFrame["ruler"] {
  const a = xToCompHeld(v, v.scrollX), b = xToCompHeld(v, v.scrollX + width / DPR);
  const from = Math.min(a, b), to = Math.max(a, b), step = niceStep(96 / Math.max(1, v.pxps)), out = [];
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

/** Every finding and the window on screen, at their place in the whole composition. */
function overviewStrip(v: FoldCamera, markers: readonly Marker[], width: number): FoldFrame["overview"] {
  if (!(v.totalPx > 0)) return null;
  const at = (px: number): number => Math.round((px / v.totalPx) * width), ticks = new Map<number, boolean>();
  for (const m of markers) {
    const px = compToXClamped(v, m.t);
    if (px >= 0 && !ticks.has(at(px))) ticks.set(at(px), m.err);   // one per column
  }
  return { ticks: [...ticks].map(([x, err]) => ({ x, err })), x0: at(v.scrollX), x1: at(v.scrollX + width / DPR) };
}

function handlesOnScreen(v: FoldCamera, { w: width, h }: FoldInputs["size"], lit: readonly (EdgeAt | null)[], canvasX: (px: number) => number): Handle[] {
  const mid = (RB + h) / 2, out: Handle[] = [];
  v.segs.forEach((s, segIdx) => {
    if (s.type !== "kept" || isSped(s)) return;
    for (const edge of ["start", "end"] as const) {
      const x = canvasX(edgeX(v.layout, segIdx, edge));
      if (x < -4 || x > width + 4) continue;
      const half = handleHalf(v, segIdx, edge);
      out.push({
        segIdx, edge, x, half, y0: half === "bottom" ? mid + 2 : RB + 2, y1: half === "top" ? mid - 2 : h - 6,
        hot: lit.some((l) => l?.segIdx === segIdx && l.edge === edge), dir: edge === "end" ? -1 : 1,
        reach: Math.min(60 * DPR, v.layout[segIdx].w * DPR),
      });
    }
  });
  return out;
}

/** The line at the dragged edge. The previewed clip already ends where the pointer put it. */
function trimLine(v: FoldCamera, d: DragState, canvasX: (px: number) => number): FoldFrame["trim"] {
  const gone = atTrimFloor(keptAt(v.segs, d.segIdx), d.edge, d.previewSrc);
  return { x: canvasX(edgeX(v.layout, d.segIdx, d.edge)), side: d.edge, text: gone ? "✕ release to remove clip" : "trim " + d.edge };
}

export function foldFrame(settled: FoldInputs): FoldFrame {
  const { size, head, markers, selection, edit, measure } = settled;
  const drag = settled.drag && seated(settled.view.segs, settled.drag);
  const v: FoldCamera = { ...settled.view, ...(drag && dragPreview(settled.view, drag, drag.previewSrc)) };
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
  const tools = edit && v.pxps >= WORD_MIN_PXPS;   // too far out to aim at an edge
  const sel = tools && selection ? { ...selection, at: ends(compToX, [selection.t0, selection.t1]) } : null;
  const picked = settled.pickedEdge ? seated(v.segs, { ...settled.pickedEdge, segIdx: v.sel }) : null;
  return {
    w: size.w, h: size.h, edit, headC: head, bucket: zoomBucket(v.pxps),
    view: { segs: v.segs, layout: v.layout, scrollX: v.scrollX, pxps: v.pxps, totalPx: v.totalPx },
    clips: clipsOnScreen(inp, canvasX),
    ruler: rulerTicks(v, size.w, canvasX),
    band: armed && band && { x0: band[0], x1: band[1], loop: armed.loop, core: armed.core && ends(compToXClamped, armed.core) },
    flags: lints ? namedFlags(markerFlags(markers, flagX, size.w), measure) : [],
    cursorX: under ? flagX(under.t) : null,
    overview: lints ? overviewStrip(v, markers, size.w) : null,
    head: headPx >= 0 && headX >= 0 && headX <= size.w ? headX : null,
    wordsHidden: v.pxps < WORD_MIN_PXPS && v.words.length > 0,
    handles: tools ? handlesOnScreen(v, size, [settled.hoverEdge, picked], canvasX) : [],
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

/** The clip edge a press at x would drag; null over the strips, or when edges are not on offer. */
export function trimEdgeAt(f: FoldFrame, x: number, y: number): EdgeAt | null {
  if (!f.edit || f.view.pxps < WORD_MIN_PXPS || y < RB) return null;
  const hit = pickEdge(f.view.layout, edgeCands(f.view, contentX(f, x)), y < (RB + f.h) / 2);
  return hit && { segIdx: hit.segIdx, edge: hit.edge };
}

const nearEnd = (r: { x0: number; x1: number } | null, x: number): "t0" | "t1" | null =>
  !r ? null : Math.abs(x - r.x0) <= HANDLE ? "t0" : Math.abs(x - r.x1) <= HANDLE ? "t1" : null;

/** What is under the point, the topmost first. */
export function foldHitAt(f: FoldFrame, x: number, y: number): FoldTarget {
  if (y < OVERB) return { kind: "overview", px: overviewPx(f, x) };
  if (y < OVERB + MARKB) {
    const flag = flagAt(f.flags, x);
    return flag ? { kind: "flag", nav: flag.nav } : { kind: "markerLane" };
  }
  if (y < RB) {
    const end = nearEnd(f.band, x);
    return end ? { kind: "bandEdge", end } : { kind: "gutter" };
  }
  const cross = f.clips.find((c) => c.picked?.cross && onCross(c.picked.cross, x, y))?.picked?.cross;
  if (cross) return { kind: "remove", tauId: cross.tauId };
  const sel = f.selection, end = nearEnd(sel, x);   // a selection's own handles win over the clip edges under them
  if (sel && end) return { kind: "selectionEdge", end, fixed: end === "t0" ? sel.t1 : sel.t0 };
  const edge = trimEdgeAt(f, x, y);
  if (edge) {
    const s = keptAt(f.view.segs, edge.segIdx);
    return { kind: "trim", ...edge, tauId: s.tauId, at: edge.edge === "start" ? s.sourceStart : s.sourceEnd };
  }
  const at = segmentAt(f, x);
  return at ? { kind: "clip", segIdx: at.segIdx, sped: f.edit && isSped(f.view.segs[at.segIdx]) } : { kind: "empty" };
}
