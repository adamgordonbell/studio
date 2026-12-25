// client/marquee-drag.ts — the arithmetic of a marquee, on either lane, and where its bar goes.
//
// A marquee has one end that stays and one that follows the pointer. Drawing a new one keeps the
// place it was pressed; grabbing an end of one already there keeps its other end. So both are the
// same drag, and it may cross over.
//
// In: the two ends, the stretches of sped clips, the last frames drawn and the selection. Out: the
// span selected, and what the bar says and where. Must not know: the page, mouse events or the
// store, or what the bar's button does.

import { compToX } from "../lib/fst/layout.js";
import { roomAround } from "../lib/fst/sped-clips.js";
import type { FoldFrame } from "./fold-frame.js";
import { DPR } from "./paint.js";
import { xAt, type SourceFrame } from "./source-frame.js";
import type { MarqueeOn, SelectionSlice } from "./store.js";
import { fmt } from "./util.js";

/** What the lanes ask of the marquee (widgets/marquee.ts). */
export interface Marquee {
  /** Follow the pointer from this press. `fixed` is the end that stays: composition time on the
   *  fold lane, sequence time on a source lane. `armed` = an end of the marquee already there was
   *  grabbed; otherwise it starts after DRAG_PX, and a plain click clears the selection. */
  begin: (e: MouseEvent, on: MarqueeOn, fixed: number, armed: boolean) => void;
  /** ⇧ press: the selection now reaches the pointer, from the playhead or from the far end of one
   *  already on that lane. Then it follows the pointer like any other. */
  extend: (e: MouseEvent, on: MarqueeOn, head: number, to: number) => void;
  /** put the bar where the selection is now, or away when there is none */
  place: () => void;
  clear: () => void;
}

/** Movement (CSS px) that turns a press into a marquee. */
export const DRAG_PX = 4;
/** The smallest span a marquee keeps (seconds); a smaller one was an accident. */
export const SEL_MIN = 0.05;

/** The span from `fixed` to `to`, stopping at the first sped clip on the way. */
export function marqueeSpan(sped: readonly [number, number][], fixed: number, to: number): [number, number] {
  const room = roomAround(sped, fixed), end = room ? Math.max(room[0], Math.min(room[1], to)) : fixed;
  return [Math.min(fixed, end), Math.max(fixed, end)];
}

/** The end that stays when a ⇧ click reaches for `to`: the one farther from it, or the playhead. */
export function farEnd(sel: readonly [number, number] | null, head: number, to: number): number {
  if (!sel) return head;
  return Math.abs(to - sel[0]) < Math.abs(to - sel[1]) ? sel[1] : sel[0];
}

/** The floating bar: over which canvas, where on it (CSS px; x is its middle), and its button. */
export interface SelectionBar { over: "fold" | "src"; x: number; y: number; label: string; title: string }

/** Null when the lane it belongs to is not on screen; the bar then stays as it was. */
export function selectionBar({ foldSel, laneSel }: Pick<SelectionSlice, "foldSel" | "laneSel">, fold: FoldFrame | null, source: SourceFrame | null): SelectionBar | null {
  if (foldSel) {
    if (!fold) return null;
    const x0 = compToX(fold.view, foldSel.t0), x1 = compToX(fold.view, foldSel.t1), mid = x0 >= 0 && x1 >= 0 ? (x0 + x1) / 2 : Math.max(x0, x1);
    return { over: "fold", x: mid - fold.view.scrollX, y: 6, label: "✂ delete " + (foldSel.t1 - foldSel.t0).toFixed(2) + "s", title: "" };
  }
  if (!laneSel || source?.kind !== "lanes") return null;
  const { cssH, rulerCss, NT } = source.lanes, cuts = source.selection?.silences ?? [];
  // what a silence will cut, which can be more than was marked; the hover lists it
  const secs = cuts.length ? cuts.reduce((t, c) => t + c.s1 - c.s0, 0) : laneSel.s1 - laneSel.s0;
  return {
    over: "src",
    x: xAt(source, (laneSel.s0 + laneSel.s1) / 2) / DPR,
    y: rulerCss + (laneSel.lane * (cssH - rulerCss)) / NT + 4,
    label: "silence " + laneSel.name + " " + secs.toFixed(2) + "s",
    title: cuts.length ? "silences " + cuts.map((c) => fmt(c.s0) + "–" + fmt(c.s1)).join(", ") + ": what the edit will cut, with any kept sliver under a frame folded in" : "",
  };
}
