// client/widgets/marquee.ts — the marquee on either lane, and the floating bar that acts on it.
//
// A drag across a clip selects a composition range; across a microphone's lane, a stretch of that
// one track. Delete removes the first, splitting clips as needed, and silences the second; the
// server applies either as ONE undo unit (/edit/delete-range). The lanes start a marquee from
// their own mousedown (begin) and draw it from the store; everything after that is here.
//
// In: the lanes' last frames, and their repaints. Out: SEL.foldSel / SEL.laneSel (at most one),
// the bar, and exec "sel.deleteOrSilence". The arithmetic is client/marquee-drag.ts. It never
// imports another widget; main.ts wires what crosses.

import { foldClicks, srcClicks } from "../click-guard.js";
import { A, pointIn } from "../dom.js";
import { timeHeldAt, type FoldFrame } from "../fold-frame.js";
import { DRAG_PX, farEnd, marqueeSpan, SEL_MIN, selectionBar, type Marquee } from "../marquee-drag.js";
import { exec, type Widget } from "../registry.js";
import { timeAt, type SourceFrame } from "../source-frame.js";
import { store, type MarqueeOn } from "../store.js";
import { asComp, asSeq } from "../time.js";
import { spedInComp } from "../../lib/fst/sped-clips.js";

export interface MarqueeDeps {
  /** the last frame each lane drew, null before its first */
  foldFrame: () => FoldFrame | null;
  sourceFrame: () => SourceFrame | null;
  /** repaint each lane at once */
  draw: () => void;
  drawSrc: () => void;
  /** --allow-write flag (main.ts EDIT): without it there is nothing to act on, so no bar */
  EDIT: boolean;
}

export function createMarquee({ foldFrame, sourceFrame, draw, drawSrc, EDIT }: MarqueeDeps): Marquee & { widget: Widget } {
  const IX = store.state.interaction, SEL = store.state.selection;

  const bar = document.createElement("div");
  bar.id = "selbar"; bar.style.display = "none";
  document.body.appendChild(bar);
  const button = (cls: string, onclick: () => void): HTMLButtonElement => {
    const b = document.createElement("button");
    if (cls) b.className = cls;
    b.onmousedown = (e) => e.preventDefault();
    b.onclick = onclick;
    return bar.appendChild(b);
  };
  const act = button("", () => exec("sel.deleteOrSilence")), close = button("selx", clear);
  close.textContent = "✕";

  function place(): void {
    if (!EDIT || (!SEL.foldSel && !SEL.laneSel)) { bar.style.display = "none"; return; }
    const at = selectionBar(SEL, foldFrame(), sourceFrame());
    if (!at) return;
    const canvas = A(`#${at.over}`).getBoundingClientRect();
    // The buttons stay the same elements: this runs on every frame while playing, and a button
    // swapped between a press and its release gets no click.
    if (act.textContent !== at.label) act.textContent = at.label;
    if (act.title !== at.title) act.title = at.title;
    bar.style.display = "flex";
    const w = bar.offsetWidth || 120;
    bar.style.left = Math.max(4, Math.min(window.innerWidth - w - 4, canvas.left + at.x - w / 2)) + "px";
    bar.style.top = Math.max(4, canvas.top + at.y) + "px";
  }

  function clear(): void {
    if (!SEL.foldSel && !SEL.laneSel) return;
    SEL.foldSel = null; SEL.laneSel = null;
    place(); draw(); drawSrc();
  }

  function move(e: MouseEvent): void {
    const d = IX.selDrag;
    if (!d) return;
    if (!d.armed && Math.abs(e.clientX - d.startX) < DRAG_PX) return;
    d.armed = true;
    if (d.on.kind === "fold") {
      const f = foldFrame();
      if (!f) return;
      const [t0, t1] = marqueeSpan(spedInComp(f.view.segs), d.fixed, timeHeldAt(f, pointIn(A("#fold"), e).x));
      SEL.foldSel = { t0: asComp(t0), t1: asComp(t1) };
      if (SEL.laneSel) { SEL.laneSel = null; drawSrc(); }
      draw();
    } else {
      const f = sourceFrame();
      if (f?.kind !== "lanes") return;
      const to = Math.max(f.win.w0, Math.min(f.win.w1, timeAt(f, pointIn(A("#src"), e).x)));
      const [s0, s1] = marqueeSpan(f.lanes.sped, d.fixed, to);
      SEL.laneSel = { ...d.on.track, s0: asSeq(s0), s1: asSeq(s1) };
      if (SEL.foldSel) { SEL.foldSel = null; draw(); }
      drawSrc();
    }
    place();
  }

  function up(): void {
    window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up);
    const d = IX.selDrag;
    IX.selDrag = null;
    if (!d) return;
    if (!d.armed) { clear(); return; }   // a plain click; the lane's click handler seeks
    if (d.on.kind === "fold") {
      foldClicks.released();
      if (SEL.foldSel && SEL.foldSel.t1 - SEL.foldSel.t0 < SEL_MIN) SEL.foldSel = null;
      draw();
    } else {
      srcClicks.released();
      if (SEL.laneSel && SEL.laneSel.s1 - SEL.laneSel.s0 < SEL_MIN) SEL.laneSel = null;
      drawSrc();
    }
    place();
  }

  function begin(e: MouseEvent, on: MarqueeOn, fixed: number, armed: boolean): void {
    IX.selDrag = { on, fixed, armed, startX: e.clientX };
    window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
  }

  function extend(e: MouseEvent, on: MarqueeOn, head: number, to: number): void {
    const f = SEL.foldSel, l = SEL.laneSel;
    const was: [number, number] | null = on.kind === "fold" ? f && [f.t0, f.t1]
      : l && l.lane === on.track.lane && l.ref === on.track.ref ? [l.s0, l.s1] : null;
    begin(e, on, farEnd(was, head, to), true);
    move(e);
  }

  // sel.deleteOrSilence, what the bar and ⌫ run, is registered by edits-controller.ts.
  const widget: Widget = { id: "marquee", mount() {}, commands: [{ id: "sel.clear", run() { clear(); } }] };
  return { widget, begin, extend, place, clear };
}
