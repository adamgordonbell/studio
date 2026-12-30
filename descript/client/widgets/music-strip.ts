// client/widgets/music-strip.ts — where there is music, under the fold lane, while cutting; a click goes to Music mode there.
//
// Owns the #musicstrip canvas. It is on the page only when the composition has music. What is in it: client/music-strip.ts.
// It also says when the music is muted, as the button for that is only in Music mode.
import { store } from "../store.js";
import { exec, type Widget } from "../registry.js";
import { A, context2d } from "../dom.js";
import { fmt } from "../util.js";
import { musicHeard } from "../music-schedule.js";
import { ASIDE_W, stripAt, stripFrame, type StripFrame } from "../music-strip.js";
import { DPR } from "../paint.js";
import { drawSpeaker, SIGN } from "../speaker-sign.js";

export interface MusicStrip {
  widget: Widget;
  draw: () => void;
  frame: () => (StripFrame & { heard: boolean }) | null;
}
const H = 20, FONT = "600 11px -apple-system, Segoe UI, sans-serif";

export function createMusicStrip(): MusicStrip {
  const V = store.state.view, M = store.state.music, PB = store.state.playback;
  let last: StripFrame | null = null;
  const heard = (): boolean => musicHeard(M.heard, PB.rate);

  function draw(): void {
    const c = A("#musicstrip"), shown = V.beds.length > 0;
    c.style.display = shown ? "" : "none";
    last = null;
    const w = shown ? c.clientWidth : 0;
    if (!w) return;
    const cw = Math.floor(w * DPR), ch = H * DPR, ctx = context2d(c), on = heard(), says = on ? "music" : "music muted";
    if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
    const f = last = stripFrame(V, V.beds, w);
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.fillStyle = "#0c0f14"; ctx.fillRect(0, 0, w, H);
    ctx.font = FONT; ctx.textBaseline = "middle";
    const wide = SIGN + 6 + ctx.measureText(says).width;
    const sign = (x: number, ink: string): void => { drawSpeaker(ctx, x, 2, on, ink); ctx.fillStyle = ink; ctx.fillText(says, x + SIGN + 4, H / 2 + 0.5); };
    f.boxes.forEach((b, i) => {
      // heard: filled. Muted: an outline in dashes, hollow
      if (on) { ctx.fillStyle = "#8a4d12"; ctx.fillRect(b.x, 1, b.w, H - 2); }
      ctx.strokeStyle = "#e0913b"; ctx.lineWidth = 1; ctx.setLineDash(on ? [] : [4, 3]); ctx.strokeRect(b.x + 0.5, 1.5, b.w - 1, H - 3); ctx.setLineDash([]);
      const from = Math.max(0, b.x), inside = Math.min(w, b.x + b.w) - from, room = (f.boxes[i + 1]?.x ?? w - (f.after ? ASIDE_W : 0)) - (b.x + b.w);
      if (inside > wide + 12) sign(from + 6, on ? "#fff4e4" : "#ffc98a");
      else if (room > wide + 12) sign(b.x + b.w + 5, "#ffc98a");
    });
    ctx.fillStyle = "#ffc98a";
    const clear = (from: number, to: number): boolean => !f.boxes.some((b) => b.x < to && b.x + b.w > from);
    if (f.before && clear(0, ASIDE_W)) ctx.fillText(`◂ music ${fmt(f.before.start)}`, 6, H / 2 + 0.5);
    if (f.after && clear(w - ASIDE_W, w)) { const t = `music ${fmt(f.after.start)} ▸`; ctx.fillText(t, w - 6 - ctx.measureText(t).width, H / 2 + 0.5); }
    if (!f.boxes.length && !on) sign(ASIDE_W + 8, "#ffc98a");
  }

  const at = (e: MouseEvent) => last && stripAt(V, last, e.clientX - A("#musicstrip").getBoundingClientRect().left);
  const widget: Widget = {
    id: "music-strip",
    mount() {
      const c = A("#musicstrip");
      c.addEventListener("mousemove", (e) => {
        const hit = at(e), muted = heard() ? "" : `\nThe music is ${PB.rate > 1 ? "off above 1×" : "muted"}: u turns it on`;
        c.style.cursor = hit ? "pointer" : "";
        c.title = (hit ? `Music from ${fmt(hit.bed.start)} to ${fmt(hit.bed.end)}: click to work on it in Music mode` : "Where there is music") + muted;
      });
      c.addEventListener("click", (e) => { const hit = at(e); if (hit) exec("music.open", hit.t); });
    },
  };
  return { widget, draw, frame: () => last && { ...last, heard: heard() } };
}
