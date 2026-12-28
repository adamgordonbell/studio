// client/fold-paint.ts — draws a FoldFrame.
//
// In: a canvas, a frame (fold-frame.ts), and the tile and label caches the pixels come from.
// Out: pixels only. What is where was decided in the frame; a rule that needs a time, a segment or
// the pointer belongs there.

import { paintCross } from "./frame.js";
import { FOLD_FONT, MARKB, NAME_LINE, NAME_PAD, OVERB, RB, type ClipBody, type ClipPaint, type FoldFrame } from "./fold-frame.js";
import { drawLabels } from "./label-painter.js";
import type { LabelsReply } from "./peaks.js";
import { COL, RAWCOL } from "./paint.js";
import type { TilePainter } from "./tile-painter.js";

type Ctx2D = CanvasRenderingContext2D;
export interface FoldInk {
  tiles: TilePainter;
  /** both tracks' labels of one recording, null until they arrive */
  labels: (ref: string | undefined) => LabelsReply | null;
}

/** foot of the marker flags */
const FLAG_FOOT = OVERB + MARKB - 5;
const GRIPS = [RB + 12, RB + 22, RB + 32];

function line(ctx: Ctx2D, x0: number, y0: number, x1: number, y1: number): void {
  ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
}
function triangle(ctx: Ctx2D, ...p: [number, number][]): void {
  ctx.beginPath(); ctx.moveTo(...p[0]); ctx.lineTo(...p[1]); ctx.lineTo(...p[2]); ctx.closePath(); ctx.fill();
}

function paintKept(ctx: Ctx2D, f: FoldFrame, { x, w }: ClipPaint, b: Extract<ClipBody, { kind: "kept" }>, ink: FoldInk, gain: number): void {
  const { h } = f;
  if (b.wave) ink.tiles.blend(ctx, { ref: b.wave.ref, track: "", bucket: f.bucket }, b.wave.t0, b.wave.t1, { x: b.wave.x, w: b.wave.w, y: RB + 6, h: h - RB - 16 }, gain);
  ctx.strokeStyle = "rgba(255,255,255,0.16)"; ctx.lineWidth = 1;
  for (const wx of b.wordLines) line(ctx, wx, RB + 4, wx, h - 28);
  // between the raw edge and the clip's is what the snap added, or trimmed when the raw edge is outside
  for (const { x: mx, edge, start } of b.raw) {
    ctx.fillStyle = "rgba(255,92,240,0.16)"; ctx.fillRect(Math.min(edge, mx), RB, Math.abs(mx - edge), h - RB - 4);
    ctx.strokeStyle = RAWCOL; ctx.lineWidth = 2; line(ctx, mx, RB, mx, h - 4);
    ctx.fillStyle = RAWCOL; triangle(ctx, [mx, RB], [mx + (start ? 6 : -6), RB], [mx, RB + 7]);
  }
  if (b.labels) {
    const { ref, t0, t1 } = b.labels, said = ink.labels(ref), span = Math.max(1e-6, t1 - t0);
    if (said) for (const list of [said.labels, said.marks]) drawLabels(ctx, "fold", list, { xOf: (t) => x + ((t - t0) / span) * w, from: t0, to: t1, y0: RB + 6, y1: h - 30 });
  }
  if (b.words) {
    ctx.save(); ctx.beginPath(); ctx.rect(x + 2, RB, w - 4, h - RB); ctx.clip();
    ctx.fillStyle = "rgba(10,13,17,0.7)"; ctx.fillRect(x + 2, h - 26, w - 4, 22);
    ctx.font = FOLD_FONT.word; ctx.textAlign = "left"; ctx.textBaseline = "alphabetic"; ctx.fillStyle = "#aeb6c4";
    for (const word of b.words) ctx.fillText(word.text, word.x, h - 9);
    ctx.restore();
  }
}

const SPACE_LINE = "#7fb0ff";
/** Time with nothing in it: slanted stripes between two lines, which no recording looks like, and its length. */
function paintSpace(ctx: Ctx2D, x: number, w: number, h: number, { label, grips }: Pick<Extract<ClipBody, { kind: "space" }>, "label" | "grips">): void {
  const y0 = RB, y1 = h - 4, tall = y1 - y0;
  ctx.save(); ctx.beginPath(); ctx.rect(x, y0, w, tall); ctx.clip();
  ctx.fillStyle = "#141b29"; ctx.fillRect(x, y0, w, tall);
  ctx.strokeStyle = "rgba(127,176,255,0.34)"; ctx.lineWidth = 5;
  for (let sx = x - tall; sx < x + w; sx += 20) line(ctx, sx, y1, sx + tall, y0);
  ctx.restore();
  ctx.strokeStyle = "rgba(127,176,255,0.75)"; ctx.lineWidth = 2;
  if (w > 4) { line(ctx, x + 1, y0, x + 1, y1); line(ctx, x + w - 1, y0, x + w - 1, y1); }
  // the ends are taken hold of on the inside, so that is where the grips are; the clips' own chevrons are outside
  for (const [i, { x: gx, hot }] of grips.entries()) {
    const dir = i === 0 ? 1 : -1, mid = (y0 + y1) / 2;
    if (hot) { ctx.fillStyle = "rgba(127,176,255,0.35)"; ctx.fillRect(Math.min(gx, gx + dir * 12), y0, 12, tall); }
    ctx.fillStyle = hot ? "#fff" : SPACE_LINE; ctx.fillRect(gx + (dir > 0 ? 4 : -8), mid - 18, 4, 36);
  }
  if (label !== null) paintLength(ctx, x + w / 2, label);
}
function paintLength(ctx: Ctx2D, x: number, text: string): void {
  ctx.font = FOLD_FONT.space; ctx.textAlign = "center"; ctx.textBaseline = "alphabetic";
  const w = ctx.measureText(text).width + 8;
  ctx.fillStyle = "rgba(10,13,17,0.88)"; ctx.fillRect(x - w / 2, RB + 34, w, 28);
  ctx.fillStyle = "#cfe1ff"; ctx.fillText(text, x, RB + 55); ctx.textAlign = "left";
}

function paintBody(ctx: Ctx2D, f: FoldFrame, c: ClipPaint, ink: FoldInk, gain: number): void {
  const { x, w, body: b } = c, { h } = f;
  switch (b.kind) {
    case "kept": return paintKept(ctx, f, c, b, ink, gain);
    case "cut":
      ctx.fillStyle = "#15171d"; ctx.fillRect(x, RB, w, h - RB - 4);
      if (b.wave) ink.tiles.wave(ctx, "p", { ref: b.wave.ref, track: "", bucket: f.bucket }, b.wave.t0, b.wave.t1, { x: b.wave.x, w: b.wave.w, y: RB + 6, h: h - RB - 16 }, COL.cut, gain);
      return;
    case "silence":
      ctx.fillStyle = "#2a2014"; ctx.fillRect(x, RB, Math.max(3, w), h - RB - 4);
      ctx.fillStyle = COL.silence; ctx.fillRect(x, (h + RB) / 2 - 1, Math.max(3, w), 3);
      if (w > 44) { ctx.font = "15px sans-serif"; ctx.textAlign = "center"; ctx.fillText(b.label, x + w / 2, RB + 20); ctx.textAlign = "left"; }
      return;
    case "space": return paintSpace(ctx, x, Math.max(3, w), h, b);
    case "mark": {
      const source = b.look === "source-change";
      ctx.fillStyle = source ? "#2a2350" : "#1b1f29"; ctx.fillRect(x, RB + 4, w, h - RB - 12);
      ctx.strokeStyle = source ? "#7c5cff" : "#3a3f4b"; ctx.lineWidth = 2;
      if (b.look === "collapsed-skip") ctx.setLineDash([7, 5]);
      ctx.strokeRect(x + 1, RB + 4, w - 2, h - RB - 12); ctx.setLineDash([]);
      ctx.fillStyle = "#aab"; ctx.font = FOLD_FONT.mark; ctx.textAlign = "center";
      ctx.fillText(b.label, x + w / 2, h / 2); ctx.textAlign = "left";
    }
  }
}

function paintClip(ctx: Ctx2D, f: FoldFrame, c: ClipPaint, ink: FoldInk, gain: number): void {
  const { x, w } = c;
  paintBody(ctx, f, c, ink, gain);
  if (c.badge) {
    ctx.font = FOLD_FONT.badge; ctx.textAlign = "left";
    ctx.fillStyle = "#132030"; ctx.fillRect(c.badge.x, RB + 6, c.badge.w, 24);
    ctx.fillStyle = "#8fc7ff"; ctx.fillText(c.badge.text, c.badge.x + 7, RB + 23);
  }
  if (c.current) { ctx.strokeStyle = "#7c5cff"; ctx.lineWidth = 3; ctx.strokeRect(x + 1, RB, Math.max(4, w - 2), f.h - RB - 6); }
  // A bar, not an outline: an outline sat on the clip's sides and hid the trim handles.
  if (c.picked) {
    ctx.fillStyle = "#ff9628"; ctx.fillRect(x + 10, RB + 3, Math.max(4, w - 20), 5);
    if (c.picked.cross) paintCross(ctx, c.picked.cross);
  }
}

function paintRuler(ctx: Ctx2D, f: FoldFrame): void {
  ctx.font = "22px sans-serif"; ctx.textAlign = "left"; ctx.textBaseline = "alphabetic";
  for (const { x, label } of f.ruler) {
    ctx.strokeStyle = "rgba(140,147,163,0.14)"; ctx.lineWidth = 1; line(ctx, x, RB, x, f.h - 4);
    ctx.strokeStyle = "#4a5160"; line(ctx, x, RB - 12, x, RB);
    ctx.fillStyle = "#aeb6c4"; ctx.fillText(label, x + 4, RB - 13);
  }
}

/** The armed range: a wash over the clips, a strip and two grips in the gutter, a brighter core. */
function paintBand(ctx: Ctx2D, { x0, x1, core, loop }: NonNullable<FoldFrame["band"]>, h: number): void {
  const w = Math.max(2, x1 - x0);
  ctx.fillStyle = "rgba(255,210,78,0.13)"; ctx.fillRect(x0, RB, w, h - RB - 4);
  ctx.strokeStyle = "rgba(255,210,78,0.55)"; ctx.lineWidth = 1.5; ctx.setLineDash([5, 4]);
  ctx.strokeRect(x0, RB, w, h - RB - 4); ctx.setLineDash([]);
  ctx.fillStyle = "rgba(255,210,78,0.35)"; ctx.fillRect(x0, RB - 8, w, 6);
  ctx.fillStyle = "#ffd24e";
  for (const x of [x0, x1]) ctx.fillRect(x - 2, OVERB + MARKB, 4, RB - OVERB - MARKB - 2);
  if (core) { ctx.fillStyle = "rgba(255,210,78,0.40)"; ctx.fillRect(core[0], RB, Math.max(3, core[1] - core[0]), h - RB - 4); }
  if (loop) { ctx.font = "18px sans-serif"; ctx.textAlign = "left"; ctx.fillText("⟳", Math.max(x0, x1) + 8, RB - 14); }
}

/** One flag per finding or few: a point, never a span, because the band and the marquee own
 *  extent. An error has a cap on its stalk, so severity never rests on colour. */
function paintFlags(ctx: Ctx2D, f: FoldFrame): void {
  ctx.textBaseline = "alphabetic"; ctx.font = FOLD_FONT.flag;
  for (const { x, err, text, count } of f.flags) {
    const top = OVERB + (err ? 4 : 11);
    ctx.strokeStyle = err ? "#ff8f6b" : "#8fb6ff"; ctx.lineWidth = 3; line(ctx, x, top, x, FLAG_FOOT);
    if (err) { ctx.fillStyle = "#ff8f6b"; ctx.fillRect(x - 5, top, 10, 4); }
    if (text !== null) { ctx.textAlign = "left"; ctx.fillStyle = err ? "#ffb9a1" : "#b9cdf2"; ctx.fillText(text, x + 5, FLAG_FOOT - 1); }
    if (count !== null) { ctx.textAlign = "center"; ctx.fillStyle = "#dfe4ee"; ctx.fillText(count, x, top - 3); }
  }
  ctx.textAlign = "left";
  if (f.cursorX !== null) {
    const x = f.cursorX;
    ctx.fillStyle = "#ffd24e"; triangle(ctx, [x, FLAG_FOOT + 6], [x - 12, FLAG_FOOT - 10], [x + 12, FLAG_FOOT - 10]);
    ctx.strokeStyle = "#1a1408"; ctx.lineWidth = 2; ctx.stroke();
  }
}

function paintOverview(ctx: Ctx2D, { cells, ticks, x0, x1 }: NonNullable<FoldFrame["overview"]>, on: number, width: number): void {
  ctx.fillStyle = "#0c0f15"; ctx.fillRect(0, 0, width, OVERB);
  for (const { x, w, i } of cells) { ctx.fillStyle = i === on ? "#3d6fb8" : i % 2 ? "#1f2532" : "#2b3343"; ctx.fillRect(x, 2, Math.max(1, w - 2), OVERB - 4); }
  const top = cells.length ? OVERB - 13 : 3;   // under the sections, not across them
  for (const { x, err } of ticks) { ctx.fillStyle = err ? "#ff8f6b" : "#8fb6ff"; ctx.fillRect(x, top, 2, OVERB - top - 3); }
  ctx.strokeStyle = "rgba(255,255,255,0.75)"; ctx.lineWidth = 2; ctx.strokeRect(x0 + 1, 1, Math.max(3, x1 - x0 - 2), OVERB - 2);
  ctx.fillStyle = "rgba(255,255,255,0.10)"; ctx.fillRect(x0, 0, Math.max(3, x1 - x0), OVERB);
}

function paintHandles(ctx: Ctx2D, f: FoldFrame): void {
  for (const { x, y0, y1, half, hot, dir, reach } of f.handles) {
    // hovered: wash the clip this handle belongs to, the side that will move
    if (hot) {
      const g = ctx.createLinearGradient(x, 0, x + dir * reach, 0);
      g.addColorStop(0, "rgba(255,210,78,0.22)"); g.addColorStop(1, "rgba(255,210,78,0)");
      ctx.fillStyle = g; ctx.fillRect(Math.min(x, x + dir * reach), y0, reach, y1 - y0);
    }
    ctx.strokeStyle = hot ? "#ffd24e" : "rgba(255,210,78,0.35)"; ctx.lineWidth = hot ? 3 : 2; line(ctx, x, y0, x, y1);
    // at rest: chevrons aimed into that clip, so a pair at a cut can be told apart unhovered
    ctx.fillStyle = hot ? "#ffd24e" : "rgba(255,210,78,0.4)";
    for (const y of half === "bottom" ? [y0 + 8, y0 + 18, y0 + 28] : GRIPS) triangle(ctx, [x + dir * 8, y + 3], [x + dir * 2, y], [x + dir * 2, y + 6]);
  }
}

/** The middle of a cut: arrows that part, in the blue of the space they make. */
function paintMiddles(ctx: Ctx2D, f: FoldFrame): void {
  for (const { x, y0, y1, hot } of f.middles) {
    const mid = (y0 + y1) / 2, on = hot ? 16 : 10;
    if (hot) { ctx.fillStyle = "rgba(127,176,255,0.20)"; ctx.fillRect(x - 20, y0, 40, y1 - y0); }
    ctx.strokeStyle = hot ? SPACE_LINE : "rgba(127,176,255,0.45)"; ctx.lineWidth = hot ? 3 : 2;
    // at rest short, clear of a cut's own label
    for (const d of [-3, 3]) line(ctx, x + d, hot ? y0 : mid - 28, x + d, hot ? y1 : mid + 28);
    ctx.fillStyle = hot ? "#fff" : "rgba(127,176,255,0.85)";
    for (const d of [-1, 1]) triangle(ctx, [x + d * (7 + on), mid], [x + d * 7, mid - on * 0.7], [x + d * 7, mid + on * 0.7]);
  }
}

/** Where the open menu would split, or part two clips. */
function paintSpot(ctx: Ctx2D, x: number, h: number): void {
  ctx.strokeStyle = "#fff"; ctx.lineWidth = 3; ctx.setLineDash([9, 6]); line(ctx, x, RB, x, h - 4); ctx.setLineDash([]);
  ctx.fillStyle = "#fff"; triangle(ctx, [x - 9, RB], [x + 9, RB], [x, RB + 13]);
}

function paintTrim(ctx: Ctx2D, { x, side, text }: NonNullable<FoldFrame["trim"]>, h: number): void {
  ctx.strokeStyle = RAWCOL; ctx.lineWidth = 2; ctx.setLineDash([5, 3]); line(ctx, x, RB, x, h); ctx.setLineDash([]);
  ctx.fillStyle = RAWCOL; ctx.font = "14px sans-serif"; ctx.textAlign = side === "end" ? "right" : "left";
  ctx.fillText(text, x + (side === "end" ? -5 : 5), RB + 15); ctx.textAlign = "left";
}

/** Blue, apart from the amber of the trim handles. */
function paintSelection(ctx: Ctx2D, { x0, x1, text }: NonNullable<FoldFrame["selection"]>, h: number): void {
  ctx.fillStyle = "rgba(90,150,230,0.16)"; ctx.fillRect(x0, RB, x1 - x0, h - RB - 4);
  ctx.strokeStyle = "#5a96e6"; ctx.lineWidth = 2; ctx.strokeRect(x0, RB, x1 - x0, h - RB - 4);
  ctx.fillStyle = "#7fb0ff";
  for (const x of [x0, x1]) for (const y of GRIPS) ctx.fillRect(x - 3, y, 6, 6);
  ctx.font = "14px sans-serif"; ctx.fillText(text, Math.min(x0, x1) + 6, h - 10);
}

/** The loudest level on screen fills the lane. */
function gainOf(f: FoldFrame, tiles: TilePainter): number {
  let pk = 0;
  for (const { body: b } of f.clips) {
    if ((b.kind === "kept" || b.kind === "cut") && b.wave) pk = Math.max(pk, tiles.peak(b.kind === "kept" ? "b" : "p", { ref: b.wave.ref, track: "", bucket: f.bucket }, b.wave.t0, b.wave.t1));
  }
  return pk > 0 ? Math.min(1 / pk, 8) : 1;
}

/** The sections over the lane. The box keeps a name readable on the wave; blue is the current one. */
function paintNames(ctx: Ctx2D, f: FoldFrame): void {
  ctx.textAlign = "left"; ctx.textBaseline = "alphabetic";
  for (const { i, x, w, lines, long, box } of f.names) {
    const on = i === f.section;
    if (on) { ctx.fillStyle = "rgba(90,150,230,0.16)"; ctx.fillRect(x, RB, w, f.h - RB); }
    ctx.strokeStyle = on ? "#7fb0ff" : "#4a5569"; ctx.lineWidth = 2; line(ctx, x, RB, x, f.h);
    if (!lines.length) continue;
    ctx.fillStyle = on ? "rgba(36,66,112,0.92)" : "rgba(16,19,26,0.82)"; ctx.fillRect(box.x + 1, box.y, box.w, box.h);
    ctx.fillStyle = on ? "#fff" : "#d5dae5"; ctx.font = FOLD_FONT.section;
    lines.forEach((text, n) => ctx.fillText(text, box.x + NAME_PAD, box.y + (n + 1) * NAME_LINE - 5));
    ctx.fillStyle = "#aeb6c4"; ctx.font = FOLD_FONT.ruler; ctx.fillText(long, box.x + NAME_PAD, box.y + (lines.length + 1) * NAME_LINE - 5);
  }
}

export function paintFold(ctx: Ctx2D, f: FoldFrame, ink: FoldInk): void {
  const { w, h } = f, gain = gainOf(f, ink.tiles);
  ctx.clearRect(0, 0, w, h);
  ctx.fillStyle = "#10131a"; ctx.fillRect(0, 0, w, RB);
  for (const { x, w: sw, shade } of f.names) if (shade) { ctx.fillStyle = "#1c2333"; ctx.fillRect(x, RB, sw, h - RB); }
  for (const c of f.clips) paintClip(ctx, f, c, ink, gain);
  paintRuler(ctx, f);
  if (f.band) paintBand(ctx, f.band, h);
  paintNames(ctx, f);
  paintFlags(ctx, f);
  if (f.overview) paintOverview(ctx, f.overview, f.section, w);
  if (f.head !== null) {
    const x = f.head;
    ctx.strokeStyle = "#ff5252"; ctx.lineWidth = 2; line(ctx, x, 0, x, h);
    ctx.fillStyle = "#ff5252"; triangle(ctx, [x - 5, 0], [x + 5, 0], [x, 8]);
  }
  if (f.wordsHidden) { ctx.fillStyle = "#6b7384"; ctx.font = "15px sans-serif"; ctx.textAlign = "right"; ctx.fillText("words hidden — zoom in", w - 8, RB - 9); ctx.textAlign = "left"; }
  paintHandles(ctx, f);
  paintMiddles(ctx, f);
  if (f.making) paintLength(ctx, f.making.x + f.making.w / 2, f.making.text);
  if (f.spot !== null) paintSpot(ctx, f.spot, h);
  if (f.trim) paintTrim(ctx, f.trim, h);
  if (f.selection) paintSelection(ctx, f.selection, h);
}
