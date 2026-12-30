// client/music-paint.ts — draws a frame of Music mode (client/music-frame.ts) on its canvas.
//
// In: the frame, and where waveforms come from. Out: pixels. Speech is grey, music orange, and what is snapped to
// or lands is blue with a glyph: no two of them are told apart by hue alone.
import { decibels } from "../lib/fst/music-view.js";
import type { MusicState } from "./music-audio.js";
import { loudest } from "./music-audio.js";
import { DPR, WORD_MIN_PXPS } from "./paint.js";
import { OVERVIEW_H, RULER_H, TEXT_ROW, WAVE_H, type BedBox, type MusicFrame, type MusicTarget } from "./music-frame.js";

type Ctx = CanvasRenderingContext2D;
export interface MusicInk {
  /** the speech of a clip in a box of CSS px */
  voice: (ctx: Ctx, tauId: string, x: number, w: number, y: number, h: number) => void;
  file: (ref: string, seconds: number) => MusicState;
}
const FONT = "-apple-system, Segoe UI, sans-serif";
export const TEXT_FONT = `13px ${FONT}`;
const SMALL = `11px ${FONT}`;
const INK = { ground: "#0c0f14", lane: "#11151d", clip: "#1a202b", clipOn: "#26324a", edge: "#4a566c", text: "#e3e7ee", dim: "#8b93a3", music: "#e0913b", musicDim: "rgba(224,145,59,.16)", musicOn: "rgba(224,145,59,.28)", line: "#fff4e4", mark: "#6cb2ff", head: "#ffffff", space: "rgba(108,178,255,.13)" };

const vline = (ctx: Ctx, x: number, y0: number, y1: number, dash: number[] = []): void => {
  ctx.setLineDash(dash); ctx.beginPath(); ctx.moveTo(x, y0); ctx.lineTo(x, y1); ctx.stroke(); ctx.setLineDash([]);
};
function hatch(ctx: Ctx, x: number, y: number, w: number, h: number): void {
  ctx.save(); ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
  ctx.strokeStyle = "rgba(108,178,255,.35)"; ctx.lineWidth = 1; ctx.beginPath();
  for (let k = Math.floor((x - h) / 9) * 9; k < x + w; k += 9) { ctx.moveTo(k, y + h); ctx.lineTo(k + h, y); }
  ctx.stroke(); ctx.restore();
}
/** Words on a plate, kept on the canvas. */
function label(ctx: Ctx, text: string, x: number, y: number, w: number, colour: string, plate = "rgba(9,12,17,.88)"): void {
  ctx.font = `600 12px ${FONT}`;
  const long = ctx.measureText(text).width + 12, at = Math.max(2, Math.min(w - long - 2, x));
  ctx.fillStyle = plate; ctx.fillRect(at, y, long, 19);
  ctx.fillStyle = colour; ctx.fillText(text, at + 6, y + 13.5);
}

export function paintMusic(ctx: Ctx, f: MusicFrame, ink: MusicInk, hover: MusicTarget | null, split: number | null): void {
  const { w, h } = f.size;
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.fillStyle = INK.ground; ctx.fillRect(0, 0, w, h);
  ctx.textBaseline = "alphabetic";
  overview(ctx, f);
  ctx.font = SMALL; ctx.fillStyle = INK.dim; ctx.strokeStyle = "#222834"; ctx.lineWidth = 1;
  for (const t of f.ticks) { vline(ctx, Math.round(t.x) + 0.5, OVERVIEW_H + 14, h); ctx.fillText(t.text, t.x + 4, OVERVIEW_H + 14); }
  voice(ctx, f, ink, hover);
  ctx.fillStyle = INK.lane; ctx.fillRect(0, f.music.y, w, f.music.h);
  if (!f.music.beds.length) { ctx.fillStyle = "#4d5667"; ctx.font = SMALL; ctx.fillText("no music here", 12, f.music.y + f.music.h / 2); }
  for (const b of f.music.beds) bed(ctx, f, b, ink, hover);
  if (f.end < w) { ctx.fillStyle = "rgba(9,12,17,.45)"; ctx.fillRect(Math.max(0, f.end), f.voice.y, w, f.voice.h); ctx.strokeStyle = INK.edge; vline(ctx, f.end, OVERVIEW_H + 4, f.voice.y + f.voice.h); }
  for (const g of f.grid) { ctx.strokeStyle = g.bar ? INK.mark : "rgba(108,178,255,.45)"; ctx.lineWidth = g.bar ? 1.5 : 1; vline(ctx, g.x, f.voice.y, f.music.y + f.music.h, g.bar ? [] : [2, 4]); }
  if (split !== null) { ctx.strokeStyle = INK.mark; ctx.lineWidth = 3; vline(ctx, split, f.voice.y, f.voice.y + f.voice.h); label(ctx, "split here", split + 5, f.voice.y + 4, w, INK.mark); }
  if (f.guide) { ctx.strokeStyle = INK.mark; ctx.lineWidth = 2; vline(ctx, f.guide.x, f.voice.y, f.music.y + f.music.h); label(ctx, `◆ ${f.guide.says}`, f.guide.x + 6, f.music.y - 14, w, INK.mark); }
  ctx.strokeStyle = INK.head; ctx.lineWidth = 1.5; vline(ctx, f.head, OVERVIEW_H, h);
  ctx.fillStyle = INK.head; ctx.beginPath(); ctx.moveTo(f.head - 5, OVERVIEW_H); ctx.lineTo(f.head + 5, OVERVIEW_H); ctx.lineTo(f.head, OVERVIEW_H + 7); ctx.fill();
  if (f.said) label(ctx, f.said.text, f.said.x + 8, f.said.lane === "voice" ? f.voice.y + 4 : f.music.y + 28, w, INK.text, "#1d3a5f");
}

function overview(ctx: Ctx, f: MusicFrame): void {
  const { w } = f.size, o = f.overview, y = 6, h = OVERVIEW_H - 14;
  ctx.fillStyle = "#171c26"; ctx.fillRect(0, y, o.end, h);
  for (const b of o.beds) {
    ctx.fillStyle = INK.music; ctx.fillRect(b.x, y + 8, b.w, h - 8);
    ctx.font = SMALL; ctx.fillText("♫", Math.min(w - 12, b.x), y + 7);
  }
  ctx.fillStyle = "rgba(255,255,255,.09)"; ctx.fillRect(o.view.x, y - 3, Math.max(6, o.view.w), h + 6);
  ctx.strokeStyle = "#aeb6c4"; ctx.lineWidth = 1.5; ctx.strokeRect(o.view.x + 0.75, y - 2.25, Math.max(6, o.view.w) - 1.5, h + 4.5);
  ctx.strokeStyle = INK.head; ctx.lineWidth = 1.5; vline(ctx, o.head, y - 3, y + h + 3);
}

function voice(ctx: Ctx, f: MusicFrame, ink: MusicInk, hover: MusicTarget | null): void {
  const { y, h, clips, spaces, text, shift } = f.voice, over = hover?.kind === "clip" ? hover.clip.tauId : null;
  ctx.fillStyle = INK.lane; ctx.fillRect(0, y, f.size.w, h);
  for (const c of clips) {
    const lit = c.held || c.clip.tauId === over;
    ctx.fillStyle = lit ? INK.clipOn : shift && c.clip.start >= shift.from - 1e-6 ? "#1f2838" : INK.clip;
    ctx.fillRect(c.x, y, Math.max(1, c.w - 1), h);
    ink.voice(ctx, c.clip.tauId, c.x, c.w, y + 3, WAVE_H);
    ctx.strokeStyle = lit ? INK.mark : INK.edge; ctx.lineWidth = lit ? 2 : 1; vline(ctx, Math.round(c.x) + 0.5, y, y + h);
  }
  for (const s of spaces) {
    ctx.fillStyle = INK.space; ctx.fillRect(s.x, y, s.w, h); hatch(ctx, s.x, y, s.w, h);
    ctx.font = SMALL; const long = ctx.measureText(s.says).width;
    if (s.w > long + 10) { ctx.fillStyle = "#cfe4ff"; ctx.fillText(s.says, s.x + (s.w - long) / 2, y + WAVE_H / 2 + 4); }
  }
  ctx.font = TEXT_FONT; ctx.fillStyle = INK.text;
  for (const t of text) ctx.fillText(t.text, t.x + 2, y + WAVE_H + 3 + TEXT_ROW * (t.row + 0.78));
}

function bed(ctx: Ctx, f: MusicFrame, b: BedBox, ink: MusicInk, hover: MusicTarget | null): void {
  const { y, h } = f.music, on = b.held || (hover !== null && "bed" in hover && hover.bed.id === b.bed.id), top = y + 22, tall = h - 26, mid = top + tall / 2, [from, to] = [Math.max(0, b.x), Math.min(f.size.w, b.x + b.w)];
  if (to <= from) return;
  ctx.fillStyle = on ? INK.musicOn : INK.musicDim; ctx.fillRect(b.x, y, b.w, h);
  ctx.save(); ctx.beginPath(); ctx.rect(b.x, y, b.w, h); ctx.clip();
  ctx.strokeStyle = "rgba(255,214,160,.17)"; ctx.lineWidth = 1;
  for (const x of b.bars) vline(ctx, x, top, y + h);
  wave(ctx, f, b, ink, mid, tall);
  ctx.font = SMALL;
  for (const j of b.joins) { ctx.strokeStyle = "#ffc98a"; ctx.lineWidth = 1.5; vline(ctx, j.x, top, y + h, [5, 4]); ctx.fillStyle = "#ffc98a"; ctx.fillText(j.loop ? "↻" : "⇥ ending", j.x + 4, y + h - 7); }
  ctx.beginPath(); b.line.forEach((p, k) => { if (k) ctx.lineTo(p.x, p.y); else ctx.moveTo(p.x, p.y); });
  ctx.strokeStyle = "rgba(0,0,0,.6)"; ctx.lineWidth = 5; ctx.stroke();
  ctx.strokeStyle = INK.line; ctx.lineWidth = hover?.kind === "line" && on ? 3.5 : 2; ctx.stroke();
  ctx.restore();
  ctx.fillStyle = INK.music; for (const x of [b.x, b.x + b.w - 4]) ctx.fillRect(x, y, 4, h);
  if (on && b.w > 40) { ctx.fillStyle = "#ffe2bd"; ctx.font = `14px ${FONT}`; ctx.fillText("◂▸", b.x + 6, mid); ctx.fillText("◂▸", b.x + b.w - 28, mid); }
  ctx.font = `600 12px ${FONT}`; ctx.fillStyle = "#ffd9ac";
  const level = b.level, wide = to - from - 12, name = ctx.measureText(`${b.name}  ${level}`).width <= wide ? `${b.name}  ${level}` : ctx.measureText(level).width <= wide ? level : "";
  if (name) ctx.fillText(name, from + 8, y + 15);
  if (b.landing && b.landing.x >= 0 && b.landing.x <= f.size.w) {
    const { x, on: there, says } = b.landing;
    ctx.strokeStyle = INK.mark; ctx.lineWidth = 2; vline(ctx, x, f.voice.y + WAVE_H, y + h, there ? [] : [6, 4]);
    label(ctx, `${there ? "◆" : "◇"} lands${says ? ` ${says}` : ""}`, x + 4, y + h - 44, f.size.w, INK.mark);
  }
}

function wave(ctx: Ctx, f: MusicFrame, b: BedBox, ink: MusicInk, mid: number, tall: number): void {
  const { pxps } = f.cam;
  for (const { layer: l, x, w } of b.layers) {
    const file = ink.file(l.ref, l.media), a = Math.max(0, x), z = Math.min(f.size.w, x + w);
    if (z <= a) continue;
    if (typeof file === "string") { ctx.fillStyle = "#ffc98a"; ctx.font = SMALL; ctx.fillText(file === "loading" ? "… loading" : "⚠ no audio", a + 10, mid - 12); continue; }
    ctx.fillStyle = INK.music; ctx.globalAlpha = l.gain === 0 ? 0.25 : 0.8;
    for (let px = a; px < z; px++) {
      const t = l.offset + ((px - x) / pxps) * l.speed, v = Math.min(1, loudest(file, t, t + l.speed / pxps) * Math.sqrt(Math.min(4, levelNear(b, px)))) * tall * 0.46;
      ctx.fillRect(px, mid - v, 1, Math.max(1, 2 * v));
    }
    ctx.globalAlpha = 1;
  }
}
/** The level under a place, off the line as drawn. */
function levelNear(b: BedBox, px: number): number {
  const layer = [...b.layers].reverse().find((l) => px >= l.x) ?? b.layers[0];
  return layerLevel(layer.layer, (px - layer.x) / layer.w);
}
function layerLevel(l: BedBox["layers"][number]["layer"], share: number): number {
  const at = l.offset + share * l.duration, { line } = l, k = line.findIndex((p) => p.offset >= at);
  if (!line.length) return l.gain;
  const p = line[Math.max(0, k - 1)], q = line[k] ?? line[line.length - 1];
  return l.gain * (k <= 0 || q.offset - p.offset < 1e-6 ? q.value : p.value + ((at - p.offset) / (q.offset - p.offset)) * (q.value - p.value));
}

/** What the thing under the pointer does, for the hover. */
export function musicTip(t: MusicTarget | null, edit: boolean): string {
  if (!t || !edit) return "";
  switch (t.kind) {
    case "overview": return "the whole episode, music in orange: click or drag to go there";
    case "edge": return t.bed.loop.step ? `drag: ${t.bed.loop.step.of === "bar" ? `whole bars of ${t.bed.loop.step.seconds.toFixed(2)} s, by the tempo in the file's name` : "whole passes of the loop"}. The ending stays as it is` : "drag: longer or shorter. The file's name gives no tempo (like “110bpm”), so there are no bars and it cannot loop";
    case "line": return `level ${decibels(Math.max(...t.bed.layers.map((l) => l.gain)))}: drag up or down. The whole bed goes, and keeps its shape`;
    case "bed": return "drag: move it. It snaps to the start and end of words; ⌥ for anywhere";
    case "clip": return t.clip.first ? "the first clip: nothing plays before it, so it stays. S splits it at the playhead" : `drag right: space before this clip, and all after it later. Drag left: the space goes again${t.clip.space ? "" : " (there is none)"}. Over music it snaps to bars and beats; ⌥ for anywhere. S splits at the playhead`;
    case "empty": return "";
  }
}
export const VOICE_WORDS_PXPS = WORD_MIN_PXPS;
export const LANES_TOP = OVERVIEW_H + RULER_H;
