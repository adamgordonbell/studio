// client/widgets/edge-pick.ts — a picked clip edge, and the arrow keys that go to one and move it.
//
// A click on an edge picks it, ↑ ↓ go to the next one, ← → move it a word (⌥ a hair). A run of
// arrows is drawn as a drag is and saved once, when it pauses or another key or a press comes: one
// edit, one undo. So is a run of . and , which put space at the picked cut, or in the picked space, and
// take it off. A picked edge has the listen armed across it, so Space plays the cut.
//
// In: the store, and the fold lane's camera and commit (deps). Out: SEL.edge, IX.drag and IX.space.
// The arithmetic is client/edge-keys.ts and client/space-drag.ts. It never imports another widget;
// main.ts wires what crosses.

import { edgeComp, nextEdge, nudge, type PickedEdge } from "../edge-keys.js";
import { showHint } from "../hint.js";
import { exec, type Widget } from "../registry.js";
import { store } from "../store.js";
import { spaceBeside, spaceNow, stepSpace, type HeldSpace } from "../space-drag.js";
import { seated } from "../trim-drag.js";
import type { CompT } from "../../lib/clock-types.js";
import { keptAt } from "../../lib/fst/types.js";

export interface EdgePickDeps {
  /** bring an instant into view, close enough in to see its edges */
  showEdge: (t: CompT) => void;
  /** save the edge IX.drag holds; `play`: then play across it */
  dropEdge: (play: boolean) => void;
  /** save the space IX.space holds; `pick`: and pick it; `play`: then play across it */
  dropSpace: (pick: boolean, play: boolean) => void;
  draw: () => void;
  /** settles when the last edit is on the timeline */
  drawn: () => Promise<unknown>;
  EDIT: boolean;
}

/** A pause this long ends a run of arrows. */
const RUN_MS = 450;
const MODIFIERS = new Set(["Shift", "Alt", "Meta", "Control"]);

export function createEdgePick({ showEdge, dropEdge, dropSpace, draw, drawn, EDIT }: EdgePickDeps): Widget {
  const V = store.state.view, SEL = store.state.selection, IX = store.state.interaction, PB = store.state.playback, SY = store.state.sync;
  /** the timer of a run not saved yet */
  let run: ReturnType<typeof setTimeout> | null = null;

  const picked = (): (PickedEdge & { segIdx: number }) | null => SEL.edge && seated(V.segs, { ...SEL.edge, segIdx: V.sel });

  function save(play = false): void {
    if (run === null) return;
    clearTimeout(run);
    run = null;
    if (IX.space) dropSpace(!SEL.edge, play);
    else dropEdge(play);
  }
  function putBack(): void {
    if (run === null) return;
    clearTimeout(run);
    run = null;
    IX.drag = null; IX.space = null;
    draw();
  }

  function pick({ tauId, edge }: PickedEdge): void {
    const at = seated(V.segs, { tauId, edge, segIdx: V.sel });
    if (!at) return;
    const t = edgeComp(V.segs, at);
    exec("sel.clear");
    SEL.edge = { tauId, edge };
    V.pick = null;   // ⌫ is for a clicked clip, not the clip this edge is on
    V.sel = at.segIdx;
    exec("aud.arm", { c0: t, c1: t, source: "splice" });
    showEdge(t);
  }

  /** After the last edit is drawn: until then the edge is where it was, and landing re-arms the listen on it. */
  const onceDrawn = (f: () => void): void => void drawn().then(f, f);

  function go(dir: 1 | -1): void {
    if (run !== null) { save(); onceDrawn(() => go(dir)); return; }
    const to = nextEdge(V.segs, picked(), PB.headC, dir);
    if (to) pick(to);
    else showHint(dir > 0 ? "that was the last cut" : "that was the first cut");
  }

  function move({ dir, fine }: { dir: 1 | -1; fine: boolean }): void {
    if (!EDIT || SY.frozen || ((IX.drag || IX.space) && run === null)) return;   // a drag has the edge
    const at = picked();
    if (!at) { showHint("pick a cut first: ↑ or ↓, or click its edge", true); return; }
    const s = keptAt(V.segs, at.segIdx), now = IX.drag?.previewSrc ?? (at.edge === "start" ? s.sourceStart : s.sourceEnd);
    const to = nudge(V, at, now, dir, V.srcWordsByRef[s.sourceId ?? ""] ?? [], fine);
    if (typeof to === "string") { showHint(to, true); return; }
    IX.drag = { ...at, previewSrc: to };
    again();
  }
  /** One more key of a run. */
  function again(): void {
    if (run !== null) clearTimeout(run);
    run = setTimeout(() => save(), RUN_MS);
    draw();
  }

  function space(dir: 1 | -1): void {
    if (!EDIT || SY.frozen || ((IX.drag || IX.space) && run === null)) return;
    const edge = picked(), at = edge ? spaceBeside(V.segs, edge) : V.pick ? { gap: V.pick } : null, gap = at && spaceNow(V.segs, at);
    if (!edge && !gap) { showHint("pick a cut first: ↑ or ↓, or click its edge", true); return; }
    if (!at) { showHint("no clip on that side: space goes between two", true); return; }
    const was = gap ? gap.outEnd - gap.outStart : 0, now: HeldSpace = IX.space ?? { at, was, seconds: was, side: "end" }, to = stepSpace(now, dir);
    if (to.seconds === now.seconds) { showHint(dir > 0 ? `${now.seconds.toFixed(2)} s is the most` : "no space here to take off", true); return; }
    IX.space = to;
    again();
  }

  return {
    id: "edge-pick",
    mount() {
      // Before the page's own keys: they act on the timeline with the run in it.
      window.addEventListener("keydown", (e) => {
        if (run === null || MODIFIERS.has(e.key) || (IX.space ? e.key === "." || e.key === "," : e.key === "ArrowLeft" || e.key === "ArrowRight")) return;
        if (e.key === "Escape") { e.stopImmediatePropagation(); putBack(); return; }
        if (e.code === "Space") { e.preventDefault(); e.stopImmediatePropagation(); save(true); } else save();
      }, { capture: true });
      window.addEventListener("mousedown", () => save(), { capture: true });
      window.addEventListener("blur", () => save());
    },
    commands: [
      { id: "edge.pick", run: pick },
      { id: "edge.go", run(dir) { onceDrawn(() => go(dir)); } },
      { id: "edge.move", run(arg) { onceDrawn(() => move(arg)); } },
      { id: "edge.space", run(dir) { onceDrawn(() => space(dir)); } },
      { id: "edge.clear", run() { SEL.edge = null; exec("aud.disarm"); draw(); } },
    ],
  };
}
