// widgets/lane-resize.ts — trade height between the fold, the source lane and the problems list.
//
// A strip down the RIGHT edge of each canvas, not a splitter bar between panels: a splitter costs
// a row of height and is a thin target, while this is the panel's full height to grab and takes
// no vertical space. It is the DAW track-header pattern (Logic, Pro Tools, Reaper: drag a track's
// height from its header column at the side). Drag down = taller; the problems list (flex: 1)
// takes or gives the difference. Double-click resets. Sizes persist as localStorage fstLanes.
//
// Not a registered widget: no commands and no store writes beyond PF.foldH / PF.srcLaneH, which
// fold.relayout and drawSrc read on their next paint.

import type { PrefsSlice } from "../store.js";

const KEY = "fstLanes";
const DEF = { foldH: 260, srcLaneH: 150 };

export function mountLaneResizers(deps: {
  PF: PrefsSlice;
  relayout: () => void;
  drawSrc: () => void;
  /** mics in the source lane: its height is per-mic, so a drag of dy px moves each lane dy/n */
  laneCount: () => number;
}): () => void {
  const { PF } = deps;
  try {
    const sv = JSON.parse(localStorage.getItem(KEY) || "{}");
    if (typeof sv.foldH === "number") PF.foldH = sv.foldH;
    if (typeof sv.srcLaneH === "number") PF.srcLaneH = sv.srcLaneH;
  } catch { /* private window / blocked storage — defaults */ }
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify({ foldH: PF.foldH, srcLaneH: PF.srcLaneH })); } catch { /* ignore */ } };
  const repaint = () => { deps.relayout(); deps.drawSrc(); place(); };

  const strips: { el: HTMLDivElement; canvas: HTMLCanvasElement }[] = [];
  function strip(canvasId: string, title: string, onDrag: (dy: number, start: number) => void, start: () => number, reset: () => void) {
    const canvas = document.getElementById(canvasId) as HTMLCanvasElement | null;
    const panel = canvas?.parentElement;
    if (!canvas || !panel) return;
    const el = document.createElement("div");
    el.className = "laneresize";
    el.title = title + " — drag to resize, double-click to reset";
    panel.appendChild(el);
    el.addEventListener("pointerdown", (e) => {
      e.preventDefault(); e.stopPropagation();
      const y0 = e.clientY, s0 = start();
      el.setPointerCapture(e.pointerId); el.classList.add("drag");
      const mv = (ev: PointerEvent) => { onDrag(ev.clientY - y0, s0); repaint(); };
      const up = () => { el.removeEventListener("pointermove", mv); el.removeEventListener("pointerup", up); el.classList.remove("drag"); save(); };
      el.addEventListener("pointermove", mv); el.addEventListener("pointerup", up);
    });
    el.addEventListener("dblclick", (e) => { e.preventDefault(); reset(); repaint(); save(); });
    strips.push({ el, canvas });
  }

  strip("fold", "edit lane height",
    (dy, s0) => { PF.foldH = Math.round(Math.max(160, Math.min(900, s0 + dy))); },
    () => PF.foldH, () => { PF.foldH = DEF.foldH; });
  strip("src", "source lane height",
    (dy, s0) => { PF.srcLaneH = Math.round(Math.max(60, Math.min(500, s0 + dy / Math.max(1, deps.laneCount())))); },
    () => PF.srcLaneH, () => { PF.srcLaneH = DEF.srcLaneH; });

  /** Align each strip to its canvas (the canvases move when a neighbour resizes). */
  function place() {
    for (const { el, canvas } of strips) {
      el.style.top = canvas.offsetTop + "px";
      el.style.height = canvas.offsetHeight + "px";
    }
  }
  // A canvas also changes height on its own (spectrogram on, a project with more mics), so follow it.
  if (typeof ResizeObserver !== "undefined") { const ro = new ResizeObserver(place); for (const { canvas } of strips) ro.observe(canvas); }
  place();   // the first layout (after /doc) reads the restored PF heights itself
  return place;
}
