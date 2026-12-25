// client/widgets/key-drag.ts — move an edge with a key held instead of the button.
//
// Hold T with the pointer by an edge and the edge follows the pointer; letting go of T drops it. A
// tap of T that moved nothing keeps hold of the edge, and a click or a second T drops it, for a
// trackpad that stands still while a key is down. Esc, or leaving the window, puts it back.
//
// In: the lanes, each of which can lift, move, drop and cancel an edge of its own. Out: which of
// those to call, and when. It must not know what an edge is or how a move is saved.

import { foldClicks, srcClicks } from "../click-guard.js";
import { A } from "../dom.js";
import type { EdgeLane } from "../edge-lane.js";
import { showHint } from "../hint.js";
import type { Widget } from "../registry.js";

/** Movement (CSS px) that makes letting go of the key a drop. */
const MOVED_PX = 3;

export function createKeyDrag(lanes: readonly EdgeLane[]): { widget: Widget; held: () => boolean } {
  let last: MouseEvent | null = null;
  let hold: { lane: EdgeLane; x: number; moved: boolean } | null = null;

  const on = (lane: EdgeLane, e: MouseEvent): boolean => {
    const r = A(`#${lane.canvas}`).getBoundingClientRect();
    return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
  };
  function end(how: "drop" | "cancel"): void {
    const h = hold;
    hold = null;
    h?.lane[how]();
  }
  function grab(): void {
    if (hold) { end("drop"); return; }
    const e = last, lane = e && lanes.find((l) => on(l, e));
    if (!e || e.buttons !== 0 || !lane?.lift(e)) return;
    hold = { lane, x: e.clientX, moved: false };
    showHint("moving the edge: let go of T to drop it, esc to put it back");
  }

  const widget: Widget = {
    id: "key-drag",
    mount() {
      window.addEventListener("mousemove", (e) => {
        last = e;
        if (!hold) return;
        if (Math.abs(e.clientX - hold.x) >= MOVED_PX) hold.moved = true;
        if (hold.moved) hold.lane.move(e);
      });
      window.addEventListener("keyup", (e) => {
        if (!hold || (e.code !== "KeyT" && e.key.toLowerCase() !== "t")) return;   // with ⌥ down the key is "†"
        if (hold.moved) end("drop");
        else showHint("holding the edge: move, then click or press T to drop it, esc to put it back");
      });
      // Before the lanes see the press: this one only drops the edge, and its click is not a seek.
      window.addEventListener("mousedown", (e) => {
        if (!hold) return;
        e.preventDefault(); e.stopPropagation();
        foldClicks.pressed(); srcClicks.pressed();
        end("drop");
      }, { capture: true });
      window.addEventListener("blur", () => end("cancel"));
    },
    commands: [
      { id: "edge.grab", run() { grab(); } },
      { id: "edge.cancel", run() { end("cancel"); } },
    ],
  };
  return { widget, held: () => hold !== null };
}
