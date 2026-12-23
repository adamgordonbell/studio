// client/label-painter.ts — fetches the labeling once and paints it on a lane.
//
// In: which labels (one track's, or both tracks combined), a lane name for the layer toggles, and
// the lane's own time-to-x map. Out: pixels; `repaint` runs when a labeling arrives.
//
// Must not know: the segments, scroll, zoom or which canvas it is on.

import { apiGet } from "./api.js";
import { labelColour, labelKey, LON } from "./layers.js";
import type { LabelsReply } from "./peaks.js";
import { store } from "./store.js";
import type { MarkLabel, SeqLabel } from "../lib/labels.js";
import type { SeqT } from "../lib/clock-types.js";

type Ctx2D = CanvasRenderingContext2D;
/** The part of a lane labels are drawn on: time to device x, the visible times, top and bottom. */
export interface LabelBand { xOf: (t: number) => number; from: number; to: number; y0: number; y1: number }

const visible = <L extends { start: number; end: number }>(labels: readonly L[], { from, to }: LabelBand): L[] => labels.filter((t) => t.end >= from && t.start <= to);

/** Does speech fall to the noise floor at this word edge? Taken from what it borders when that is
 *  known, else from its level over the floor. */
export function edgeFree(borders?: string, db?: number): boolean {
  return borders !== undefined ? ["silence", "noise", "clip"].includes(borders) : db !== undefined && db <= 6;
}

/** The kinds whose layer is on for this lane: a filled span with a tick at each end. */
export function drawLabels(ctx: Ctx2D, lane: string, labels: readonly (SeqLabel | MarkLabel<SeqT>)[], band: LabelBand): void {
  const { xOf, y0, y1 } = band;
  for (const t of visible(labels, band)) {
    if (!LON(labelKey(lane, t.kind))) continue;
    const c = labelColour(t.kind), xa = xOf(t.start), xb = xOf(t.end);
    ctx.fillStyle = c.fill; ctx.fillRect(Math.min(xa, xb), y0, Math.max(1, Math.abs(xb - xa)), y1 - y0);
    ctx.strokeStyle = c.line; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(xa, y0); ctx.lineTo(xa, y1); ctx.moveTo(xb, y0); ctx.lineTo(xb, y1); ctx.stroke();
  }
}

/** Each word's edges: solid blue where speech falls to the floor, dashed orange where it runs on.
 *  A word free at both ends, which can be removed cleanly, gets a blue wash. */
export function drawFreedom(ctx: Ctx2D, labels: readonly SeqLabel[], band: LabelBand, showDb: boolean): void {
  const { xOf, y0, y1 } = band;
  ctx.textAlign = "center"; ctx.textBaseline = "alphabetic";
  for (const t of visible(labels, band)) {
    if (t.kind !== "word") continue;
    const xa = xOf(t.start), xb = xOf(t.end);
    const edges = [
      { x: xa, free: edgeFree(t.startKind, t.startDb), db: t.startDb, textX: xa + 13 },
      { x: xb, free: edgeFree(t.endKind, t.endDb), db: t.endDb, textX: xb - 13 },
    ];
    if (edges.every((e) => e.free)) { ctx.fillStyle = "rgba(59,127,224,0.16)"; ctx.fillRect(Math.min(xa, xb), y0, Math.max(1, Math.abs(xb - xa)), y1 - y0); }
    for (const { x, free } of edges) {
      ctx.strokeStyle = free ? "#3b7fe0" : "#e0913b"; ctx.lineWidth = free ? 3 : 2; ctx.setLineDash(free ? [] : [3, 3]);
      ctx.beginPath(); ctx.moveTo(x, y0); ctx.lineTo(x, y1); ctx.stroke(); ctx.setLineDash([]);
    }
    if (showDb) for (const { free, db, textX } of edges) {
      if (db !== undefined) { ctx.font = "bold 14px -apple-system,sans-serif"; ctx.fillStyle = free ? "#7fb0ff" : "#e0a44e"; ctx.fillText(db.toFixed(0), textX, y0 + 15); }
    }
  }
  ctx.textAlign = "left";
}

/** Reads a labeling, fetching it the first time: null until it arrives, or while it is failing. */
export function createLabels(repaint: () => void): (track: number | "combined", ref?: string | null) => LabelsReply | null {
  const cache = new Map<string, LabelsReply | "loading">();
  return (track, ref) => {
    const comp = store.state.view.comp;
    const key = track + "_" + (ref || "comp " + comp), hit = cache.get(key);
    if (hit) return hit === "loading" ? null : hit;
    cache.set(key, "loading");
    apiGet("/labels", { ...(track === "combined" ? { combined: "1" } : { track }), s0: 0, s1: 1e9, ...(ref ? { ref } : {}), comp })
      .then((d) => { cache.set(key, d); repaint(); })
      .catch(() => { cache.delete(key); });
    return null;
  };
}
