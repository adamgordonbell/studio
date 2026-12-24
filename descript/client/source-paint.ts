// client/source-paint.ts — draws a SourceFrame.
//
// In: a canvas, a frame (source-frame.ts), and the tile cache the waveforms come from. Out: pixels
// only. What is where was decided in the frame; a rule that needs a time, a segment or the pointer
// belongs there.

import type { GapKind } from "../lib/fst/lane-gaps.js";
import { CROSS_R, paintCross } from "./frame.js";
import { drawFreedom, drawLabels, type LabelBand } from "./label-painter.js";
import type { LaneWordState } from "../lib/fst/lane-words.js";
import { TICK_W, wordsOf, wordText, type WordMark } from "./word-marks.js";
import { COL, RAWCOL, TRACKCOLS, TRACKDIM } from "./paint.js";
import { OVERVIEW, RULER, SOURCE_FONT, TICK_ROW, WORD_ROOM, WORD_STRIP, xAt, type GapPaint, type SourceFrame, type SourceNotice, type SourcePanel } from "./source-frame.js";
import type { TilePainter, TileSource } from "./tile-painter.js";

type Ctx2D = CanvasRenderingContext2D;

/** How each kind of gap is drawn. They once looked the same. Blue, orange and amber with their own
 *  fill, hatch and words: never colour alone, and no red-green. */
const GAP_STYLE: Record<GapKind, {
  name: string; fill: string; hatch: string | null; border: string;
  dash: number[]; strike: string | null; label: string; locked: string;
}> = {
  // audio masked in place: gone, but it can come back
  redact: {
    name: "removed",
    fill: "rgba(12,14,19,0.66)", hatch: "rgba(150,160,176,0.32)",
    border: "rgba(255,150,40,0.6)", dash: [4, 3], strike: "rgba(220,160,90,0.7)",
    label: "#caa878", locked: "",
  },
  // structure, with nothing taken out: no hatch and no strike, which would both say otherwise
  insert: {
    name: "spacing",
    fill: "rgba(24,34,48,0.55)", hatch: null,
    border: "rgba(110,150,200,0.45)", dash: [], strike: null,
    label: "#7d93ad", locked: "⇥ spacing — locked (no audio under it)",
  },
  // louder than the others: its length and the source jump disagree, so how much audio is under it
  // cannot be known
  unknown: {
    name: "irregular",
    fill: "rgba(40,32,16,0.62)", hatch: "rgba(210,170,90,0.26)",
    border: "rgba(230,180,80,0.85)", dash: [2, 2], strike: null,
    label: "#d2aa5a", locked: "⚠ irregular spacer — locked (length ≠ source jump)",
  },
};

const trackColour = (lane: number): string => TRACKCOLS[lane % TRACKCOLS.length];
const mic = (f: SourcePanel, lane: number): TileSource => ({ ref: f.lanes.ref || "", track: String(lane), bucket: f.bucket });
const top = (f: SourcePanel, lane: number): number => RULER + lane * f.bandH;

function line(ctx: Ctx2D, x0: number, y0: number, x1: number, y1: number): void {
  ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
}
/** Diagonals across a band of a lane, kept inside it. */
function hatch(ctx: Ctx2D, f: SourcePanel, lane: number, { x0, x1, w }: { x0: number; x1: number; w: number }, colour: string, width: number, step: number): void {
  const y = top(f, lane), h = f.bandH - WORD_ROOM - 4;
  ctx.save(); ctx.beginPath(); ctx.rect(x0, y + 4, w, h); ctx.clip();
  ctx.strokeStyle = colour; ctx.lineWidth = width;
  for (let x = x0 - f.bandH; x < x1 + f.bandH; x += step) line(ctx, x, y + f.bandH - WORD_ROOM, x + h, y + 4);
  ctx.restore();
}

function paintNotice(ctx: Ctx2D, { w, h, why }: SourceNotice): void {
  ctx.fillStyle = "#556"; ctx.font = "22px sans-serif";
  switch (why.kind) {
    // this panel is one lane per microphone, so an empty one says what you would get
    case "nothingSelected":
      ctx.fillText("click a clip above to open its microphone tracks", 20, h / 2 - 14);
      ctx.fillStyle = "#445"; ctx.font = "15px sans-serif";
      ctx.fillText("one lane per mic  ·  g = spectrogram on a lane  ·  drag a cut line to silence just that track", 20, h / 2 + 16);
      return;
    case "silence":
      ctx.fillStyle = "#2a2014"; ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = COL.silence; ctx.font = "26px sans-serif"; ctx.textAlign = "center";
      ctx.fillText("SILENCE — " + why.secs.toFixed(2) + "s (plays as blank, no source)", w / 2, h / 2); ctx.textAlign = "left";
      return;
    case "struck":
      ctx.fillStyle = "#2a2014"; ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = COL.silence; ctx.font = "26px sans-serif"; ctx.textAlign = "center";
      ctx.fillText("STRUCK — " + why.secs.toFixed(2) + "s, not played" + (why.text ? ": “" + why.text.slice(0, 60) + "”" : ""), w / 2, h / 2); ctx.textAlign = "left";
      return;
    case "marker": ctx.fillText("(marker — no source waveform)", 20, h / 2); return;
    case "noAudio": ctx.fillText("no source audio for this ref", 20, h / 2);
  }
}

/** A lane's wave over the whole window, dim, with its name, cut lines and tip. */
function paintRow(ctx: Ctx2D, f: SourcePanel, lane: number, tiles: TilePainter, gain: number): void {
  const { y, name, bands, cuts, tip } = f.rows[lane], { w0, w1 } = f.win, box = { x: 0, w: f.w, y: y + 4, h: f.bandH - 8 };
  if (lane > 0) { ctx.strokeStyle = "#1b1f29"; ctx.lineWidth = 1; line(ctx, 0, y, f.w, y); }
  if (bands !== null) tiles.spectro(ctx, mic(f, lane), w0, w1, box, bands);
  else tiles.wave(ctx, "s", mic(f, lane), w0, w1, box, TRACKDIM[lane % TRACKDIM.length], gain);
  ctx.fillStyle = trackColour(lane); ctx.font = SOURCE_FONT.lane; ctx.textAlign = "left";
  ctx.fillText(name, 8, y + 18);
  const y0 = y + 4, y1 = y + f.bandH - WORD_ROOM;
  for (const { x, hint } of cuts) {
    const colour = hint ? "#ffd24e" : "rgba(255,150,40,0.8)", grip = hint ? 6 : 4;
    ctx.strokeStyle = colour; ctx.lineWidth = hint ? 4 : 2; line(ctx, x, y0, x, y1);
    ctx.fillStyle = colour; ctx.fillRect(x - grip, y0, grip * 2, 6); ctx.fillRect(x - grip, y1 - 6, grip * 2, 6);
    if (hint) { ctx.font = "12px -apple-system,sans-serif"; ctx.textAlign = "center"; ctx.fillText(hint, x, y0 - 4); ctx.textAlign = "left"; }
  }
  if (tip) { ctx.fillStyle = tip.live ? "rgba(255,150,40,0.8)" : "rgba(174,182,196,0.4)"; ctx.font = "12px -apple-system,sans-serif"; ctx.fillText(tip.text, tip.x, y + 18); }
}

function paintSolo(ctx: Ctx2D, f: SourcePanel, lane: number): void {
  const b = f.rows[lane].solo;
  if (!b) return;
  ctx.font = SOURCE_FONT.solo; ctx.textAlign = "left"; ctx.lineWidth = 1;
  ctx.fillStyle = b.on ? trackColour(lane) : "#0b0e13"; ctx.fillRect(b.x, b.y, b.w, b.h);
  if (!b.on) { ctx.strokeStyle = trackColour(lane); ctx.strokeRect(b.x + 0.5, b.y + 0.5, b.w, b.h); }
  ctx.fillStyle = b.on ? "#0b0e13" : trackColour(lane); ctx.fillText(b.text, b.x + 11, b.y + 17);
}

function paintOverview(ctx: Ctx2D, { clips, x0, w }: NonNullable<SourcePanel["overview"]>, width: number): void {
  ctx.fillStyle = "#0c0f15"; ctx.fillRect(0, 0, width, OVERVIEW);
  const h = Math.max(2, Math.floor((OVERVIEW - 8) / clips.length));
  clips.forEach((lane, i) => {
    ctx.fillStyle = trackColour(i);
    for (const c of lane) ctx.fillRect(c.x, 4 + i * h, c.w, Math.max(1, h - 1));
  });
  ctx.fillStyle = "rgba(255,255,255,0.16)"; ctx.fillRect(x0, 0, w, OVERVIEW);
  ctx.strokeStyle = "rgba(255,255,255,0.85)"; ctx.lineWidth = 2; ctx.strokeRect(x0 + 1, 1, Math.max(3, w - 2), OVERVIEW - 2);
}

function paintRuler(ctx: Ctx2D, f: SourcePanel): void {
  ctx.fillStyle = "#aeb6c4"; ctx.font = "20px sans-serif"; ctx.textAlign = "left"; ctx.strokeStyle = "#222831"; ctx.lineWidth = 1;
  for (const { x, label } of f.ruler) { line(ctx, x, RULER, x, f.h); ctx.fillText(label, x + 3, OVERVIEW + 19); }
}

/** Each clip the composition takes from this recording, across every lane. */
function paintClips(ctx: Ctx2D, f: SourcePanel): void {
  for (const { x0, x1, current, raw } of f.clips) {
    ctx.fillStyle = current ? "rgba(124,92,255,0.16)" : "rgba(90,150,230,0.09)"; ctx.fillRect(x0, RULER, Math.max(1, x1 - x0), f.h - RULER);
    ctx.strokeStyle = current ? "#7c5cff" : "rgba(90,150,230,0.5)"; ctx.lineWidth = current ? 2 : 1;
    ctx.beginPath(); ctx.moveTo(x0, RULER); ctx.lineTo(x0, f.h); ctx.moveTo(x1, RULER); ctx.lineTo(x1, f.h); ctx.stroke();
    for (const { x, edge } of raw) {
      ctx.fillStyle = "rgba(255,92,240,0.14)"; ctx.fillRect(Math.min(x, edge), RULER, Math.abs(x - edge), f.h - RULER);
      ctx.strokeStyle = RAWCOL; ctx.lineWidth = 2; line(ctx, x, RULER, x, f.h);
    }
  }
}

function paintGap(ctx: Ctx2D, f: SourcePanel, g: GapPaint, tiles: TilePainter, gain: number): void {
  const st = GAP_STYLE[g.kind], y = top(f, g.lane), h = f.bandH - WORD_ROOM - 4, { x0, x1, w, reveal, says } = g;
  ctx.fillStyle = reveal ? "rgba(12,14,19,0.10)" : st.fill; ctx.fillRect(x0, y + 4, w, h);
  if (reveal?.wave) {
    const { t0, t1, x, w: ww } = reveal.wave;
    tiles.wave(ctx, "sr", mic(f, g.lane), t0, t1, { x, w: ww, y: y + 4, h: f.bandH - 8 }, "rgba(165,176,196,0.9)", gain);
  }
  if (st.hatch) hatch(ctx, f, g.lane, g, reveal ? "rgba(150,160,176,0.12)" : st.hatch, 1, 8);
  ctx.strokeStyle = st.border; ctx.lineWidth = reveal ? 2 : 1.5; ctx.setLineDash(st.dash); ctx.strokeRect(x0, y + 4, w, h); ctx.setLineDash([]);
  if (st.strike && !reveal) { const mid = y + (f.bandH - WORD_ROOM) / 2; ctx.strokeStyle = st.strike; ctx.lineWidth = 1; line(ctx, x0, mid, x1, mid); }
  if (!says) return;
  ctx.font = "12px -apple-system,sans-serif"; ctx.fillStyle = st.label; ctx.textAlign = "left";
  switch (says.kind) {
    case "locked": ctx.fillText(st.locked, x0 + 8, y + 18); return;
    case "name": ctx.textAlign = "center"; ctx.fillText(st.name, (x0 + x1) / 2, y + 16); ctx.textAlign = "left"; return;
    case "restore":
      paintCross(ctx, says.cross);
      ctx.fillStyle = "#ffb24e"; ctx.fillText("bring back", says.cross.x + CROSS_R + 6, says.cross.y + 4);
  }
}

const NOT_SAID = "#8fc7ff", SILENCED = "#ffb24e";

/** A word that is there but not heard is marked by a line, and by blue or orange beside it: dashed
 *  under one the sequence does not have, through one under a silence. */
function wordInk(state: LaneWordState, track: string): { colour: string; under: boolean; through: boolean } {
  switch (state) {
    case "played": case "cut": return { colour: track, under: false, through: false };
    case "dominated": return { colour: NOT_SAID, under: true, through: false };
    case "silenced": return { colour: SILENCED, under: false, through: true };
  }
}

/** Filled for a word that is heard, in two pieces when it is cut; hollow for one the sequence does
 *  not have; a cross for one under a silence. */
function paintTick(ctx: Ctx2D, state: LaneWordState, x: number, y: number, h: number, track: string): void {
  const colour = wordInk(state, track).colour;
  ctx.fillStyle = colour; ctx.strokeStyle = colour; ctx.lineWidth = 1.5;
  switch (state) {
    case "played": ctx.fillRect(x, y, 3, h); return;
    case "cut": ctx.fillRect(x, y, 3, h / 2 - 2); ctx.fillRect(x, y + h / 2 + 2, 3, h / 2 - 2); return;
    case "dominated": ctx.strokeRect(x + 0.75, y + 0.75, TICK_W - 1.5, h - 1.5); return;
    case "silenced": line(ctx, x, y + 3, x + TICK_W, y + h - 3); line(ctx, x + TICK_W, y + 3, x, y + h - 3);
  }
}

/** A count in a cell. Its lower edge is dashed when it holds a word the sequence does not have, its
 *  upper edge heavy when it holds one under a silence. */
function paintCount(ctx: Ctx2D, m: WordMark, y: number, h: number, track: string): void {
  const words = wordsOf(m), w = m.w - 2, has = (s: LaneWordState): boolean => words.some((word) => word.state === s);
  ctx.fillStyle = "#0b0e13"; ctx.fillRect(m.x, y, w, h);
  ctx.strokeStyle = track; ctx.lineWidth = 1; ctx.globalAlpha = 0.55; ctx.strokeRect(m.x + 0.5, y + 0.5, w - 1, h - 1); ctx.globalAlpha = 1;
  if (has("dominated")) { ctx.strokeStyle = NOT_SAID; ctx.lineWidth = 2; ctx.setLineDash([4, 3]); line(ctx, m.x, y + h - 1, m.x + w, y + h - 1); ctx.setLineDash([]); }
  if (has("silenced")) { ctx.fillStyle = SILENCED; ctx.fillRect(m.x, y, w, 3); }
  ctx.fillStyle = "#d6dce8"; ctx.fillText("+" + words.length, m.x + w / 2, y + h - 3);
}

function paintWords(ctx: Ctx2D, f: SourcePanel, { lanes, lines }: NonNullable<SourcePanel["words"]>): void {
  ctx.textBaseline = "alphabetic"; ctx.strokeStyle = "rgba(190,208,235,0.5)"; ctx.lineWidth = 1;
  for (const { x, lane } of lines) line(ctx, x, top(f, lane), x, top(f, lane + 1));
  for (const { lane, marks } of lanes) {
    const y1 = top(f, lane + 1), y = y1 - WORD_STRIP + 1, h = TICK_ROW - 3, track = trackColour(lane);
    ctx.fillStyle = "rgba(10,13,17,0.62)"; ctx.fillRect(0, y1 - WORD_STRIP, f.w, WORD_STRIP);
    ctx.font = SOURCE_FONT.word; ctx.textAlign = "left";
    for (const m of marks) {
      if (m.kind === "tick") { paintTick(ctx, m.word.state, m.x, y, h, track); continue; }
      if (m.kind === "many") continue;
      const ink = wordInk(m.word.state, track), x0 = m.x + 3, x1 = x0 + m.w;
      ctx.fillStyle = ink.colour; ctx.fillText(wordText(m.word), x0, y1 - 7);
      ctx.strokeStyle = ink.colour; ctx.lineWidth = 1.5;
      if (ink.under) { ctx.setLineDash([4, 3]); line(ctx, x0, y1 - 3, x1, y1 - 3); ctx.setLineDash([]); }
      if (ink.through) line(ctx, x0, y1 - 12, x1, y1 - 12);
    }
    ctx.font = SOURCE_FONT.count; ctx.textAlign = "center";
    for (const m of marks) if (m.kind === "many") paintCount(ctx, m, y, h, track);
    ctx.textAlign = "left";
  }
}

function paintLabels(ctx: Ctx2D, f: SourcePanel, band: (lane: number) => LabelBand): void {
  for (const { lane, show } of f.labels) {
    if (typeof show !== "string") { drawLabels(ctx, "src", show, band(lane)); continue; }
    ctx.fillStyle = "#6b7383"; ctx.font = "13px -apple-system,sans-serif"; ctx.textAlign = "left"; ctx.fillText(show, 8, top(f, lane) + 42);
  }
  f.marks.forEach((marks, lane) => drawLabels(ctx, "src", marks, band(lane)));
}

/** Orange silences, blue brings back; the words on it say which too. */
function paintDrag(ctx: Ctx2D, f: SourcePanel, d: NonNullable<SourcePanel["drag"]>): void {
  const y = top(f, d.lane), h = f.bandH - WORD_ROOM - 4, w = Math.max(2, d.x1 - d.x0), edge = d.restores ? "#4a8de0" : "#ff9628";
  ctx.fillStyle = d.restores ? "rgba(70,140,230,0.28)" : "rgba(255,150,40,0.28)"; ctx.fillRect(d.x0, y + 4, w, h);
  hatch(ctx, f, d.lane, { ...d, w }, d.restores ? "rgba(150,200,255,0.6)" : "rgba(255,200,120,0.55)", 1.5, 9);
  ctx.strokeStyle = edge; ctx.lineWidth = 2; ctx.strokeRect(d.x0, y + 4, w, h);
  for (const x of d.ticks) { ctx.lineWidth = 1; ctx.setLineDash([3, 3]); line(ctx, x, y + 4, x, y + f.bandH - WORD_ROOM); ctx.setLineDash([]); }
  ctx.fillStyle = d.restores ? "#7fb0ff" : "#ffb24e"; ctx.font = "16px -apple-system,sans-serif"; ctx.textAlign = "left"; ctx.fillText(d.text, d.x0 + 6, y + 22);
}

/** Blue like the fold lane's, with an orange bar under it for what a silence would cut. */
function paintSelection(ctx: Ctx2D, f: SourcePanel, { lane, x0, x1, text, cuts }: NonNullable<SourcePanel["selection"]>): void {
  const y = top(f, lane), w = Math.max(2, x1 - x0);
  ctx.fillStyle = "rgba(90,150,230,0.18)"; ctx.fillRect(x0, y + 4, w, f.bandH - WORD_ROOM - 4);
  ctx.strokeStyle = "#5a96e6"; ctx.lineWidth = 2; ctx.strokeRect(x0, y + 4, w, f.bandH - WORD_ROOM - 4);
  ctx.fillStyle = "#7fb0ff";
  for (const x of [x0, x1]) { ctx.fillRect(x - 4, y + 4, 8, 7); ctx.fillRect(x - 4, y + f.bandH - WORD_ROOM - 7, 8, 7); }
  ctx.font = "16px -apple-system,sans-serif"; ctx.textAlign = "left"; ctx.fillText(text, x0 + 6, y + 22);
  ctx.fillStyle = "#ff9628";
  for (const [a, b] of cuts) { const by = y + f.bandH - WORD_ROOM - 5; ctx.fillRect(a, by, Math.max(2, b - a), 4); ctx.fillRect(a, by - 5, 2, 9); ctx.fillRect(b - 2, by - 5, 2, 9); }
}

function paintLanes(ctx: Ctx2D, f: SourcePanel, tiles: TilePainter): void {
  const { w0, w1 } = f.win, xOf = (t: number): number => xAt(f, t), each = f.rows.map((_, i) => i);
  const pk = Math.max(0, ...each.map((i) => tiles.peak("s", mic(f, i), w0, w1))), gain = pk > 0 ? Math.min(1 / pk, 8) : 1;
  const band = (lane: number): LabelBand => ({ xOf, from: w0, to: w1, y0: top(f, lane) + 4, y1: top(f, lane + 1) - WORD_ROOM });
  const note = (text: string, up: number): void => { ctx.fillStyle = "#556"; ctx.font = "14px sans-serif"; ctx.textAlign = "right"; ctx.fillText(text, f.w - 8, RULER - up); ctx.textAlign = "left"; };
  ctx.fillStyle = "#10131a"; ctx.fillRect(0, 0, f.w, RULER);
  for (const i of each) paintRow(ctx, f, i, tiles, gain);
  if (f.overview) paintOverview(ctx, f.overview, f.w);
  paintRuler(ctx, f);
  paintClips(ctx, f);
  for (const g of f.gaps) paintGap(ctx, f, g, tiles, gain);
  if (f.bright) {
    const { t0, t1 } = f.bright;   // the same tiles as the dim wave, so the shape is identical
    for (const i of each) if (f.rows[i].bands === null) tiles.wave(ctx, "s", mic(f, i), t0, t1, { x: xOf(t0), w: xOf(t1) - xOf(t0), y: top(f, i) + 4, h: f.bandH - 8 }, trackColour(i), gain);
  }
  if (f.words) paintWords(ctx, f, f.words);
  if (f.hidden.labels) note("labels hidden — zoom in", 26);
  paintLabels(ctx, f, band);
  if (f.hidden.freedom) note("edge freedom hidden — zoom in", 44);
  if (f.freedom) for (const { lane, labels } of f.freedom.lanes) drawFreedom(ctx, labels, band(lane), f.freedom.levels);
  if (f.finding) {
    const { x0, x1 } = f.finding, w = Math.max(2, x1 - x0);
    ctx.fillStyle = "rgba(255,210,78,0.13)"; ctx.fillRect(x0, RULER, w, f.h - RULER);
    ctx.strokeStyle = "rgba(255,210,78,0.55)"; ctx.lineWidth = 1.5; ctx.setLineDash([5, 4]); ctx.strokeRect(x0, RULER, w, f.h - RULER); ctx.setLineDash([]);
  }
  if (f.head) {   // yellow while the panel plays on its own, red while it follows the composition
    const { x, focused } = f.head, colour = focused ? "#ffd24e" : "#ff5252";
    ctx.strokeStyle = colour; ctx.lineWidth = 2; line(ctx, x, 0, x, f.h);
    ctx.fillStyle = colour; ctx.beginPath(); ctx.moveTo(x - 5, 0); ctx.lineTo(x + 5, 0); ctx.lineTo(x, 8); ctx.fill();
  }
  if (f.drag) paintDrag(ctx, f, f.drag);
  if (f.selection) paintSelection(ctx, f, f.selection);
  for (const i of each) paintSolo(ctx, f, i);   // last: a band or a handle must not cover the buttons
}

export function paintSource(ctx: Ctx2D, f: SourceFrame, tiles: TilePainter): void {
  ctx.fillStyle = "#0b0d11"; ctx.fillRect(0, 0, f.w, f.h);
  if (f.kind === "lanes") paintLanes(ctx, f, tiles); else paintNotice(ctx, f);
}
