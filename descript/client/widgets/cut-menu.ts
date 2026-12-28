// client/widgets/cut-menu.ts — the right-click menu of the fold lane: split a clip, put space at a cut, take one out.
//
// A line on the lane shows where a split would go while the menu is open: between words, near the pointer.
//
// In: the lane's last frame, and the document on screen (for its words). Out: IX.spot while it is open, and
// exec "edit.split", "edit.space". What a place means and which rows it gets is client/space-drag.ts; where a
// clip may be split is lib/fst/space-edits.ts. It never imports another widget; main.ts wires what crosses.

import { foldClicks } from "../click-guard.js";
import { A, pointIn } from "../dom.js";
import { menuSpotAt, type FoldFrame } from "../fold-frame.js";
import { showHint, TOO_FAR_OUT } from "../hint.js";
import { exec, type Widget } from "../registry.js";
import { menuRows, SPACE_NEW_S, type MenuDoes } from "../space-drag.js";
import { store } from "../store.js";
import { shown } from "../../lib/fst/page-sync.js";
import { splitSpot } from "../../lib/fst/space-edits.js";
import { keptAt } from "../../lib/fst/types.js";

export interface CutMenuDeps {
  frame: () => FoldFrame | null;
  draw: () => void;
  EDIT: boolean;
}

export function createCutMenu({ frame, draw, EDIT }: CutMenuDeps): Widget {
  const V = store.state.view, IX = store.state.interaction, SY = store.state.sync;
  const menu = document.createElement("div");
  menu.className = "cutmenu"; menu.setAttribute("role", "menu"); menu.tabIndex = -1;

  function close(): void {
    if (!menu.isConnected) return;
    menu.remove();
    IX.spot = null;
    draw();
  }

  function open(e: MouseEvent): void {
    const f = frame(), { x, y } = pointIn(A("#fold"), e), spot = f && menuSpotAt(f, x, y);
    close();
    if (!f || !spot) return;   // the browser's own menu
    e.preventDefault();
    if (SY.frozen || IX.drag || IX.space) return;
    if (spot === "far") { showHint(TOO_FAR_OUT, true); return; }
    const doc = shown(SY.page);
    const where = spot.on === "clip" && doc ? splitSpot(doc, V.comp, spot.tauId, spot.near) : null;
    if (typeof where === "number" && spot.on === "clip") IX.spot = { tauId: spot.tauId, at: where };
    if (spot.on === "join") { const s = keptAt(f.view.segs, spot.edge.segIdx); IX.spot = { tauId: s.tauId, at: spot.edge.edge === "end" ? s.sourceEnd : s.sourceStart }; }
    const act = (does: MenuDoes): void => {
      const at = IX.spot;
      close();
      if (does === "remove") { if (spot.on === "gap") exec("edit.space", { at: { gap: spot.tauId }, was: spot.was, seconds: 0, pick: true }); }
      else if (spot.on === "join") exec("edit.space", { at: spot.at, was: 0, seconds: SPACE_NEW_S, pick: true });
      else if (at) exec("edit.split", { ...at, ...(does === "space" ? { space: SPACE_NEW_S } : {}) });
    };
    menu.replaceChildren(...menuRows(spot, typeof where === "number" ? null : where?.why ?? null).map(({ does, label, title, off }) => {
      const b = document.createElement("button");
      b.textContent = label; b.title = title; b.setAttribute("role", "menuitem");
      if (off) b.setAttribute("aria-disabled", "true");   // not `disabled`: that has no hover text
      else b.onclick = () => act(does);
      return b;
    }));
    document.body.append(menu);
    // beside the pointer, so the line stays in sight
    menu.style.left = Math.max(4, Math.min(window.innerWidth - menu.offsetWidth - 4, e.clientX + 12)) + "px";
    menu.style.top = Math.max(4, Math.min(window.innerHeight - menu.offsetHeight - 4, e.clientY + 4)) + "px";
    menu.focus({ preventScroll: true });
    draw();
  }

  /** The open menu has the keyboard: none of the page's keys act on the timeline under it. */
  function keys(e: KeyboardEvent): void {
    if (!menu.isConnected || e.metaKey || e.ctrlKey) { close(); return; }
    e.stopImmediatePropagation();
    const rows = [...menu.children] as HTMLElement[], i = rows.indexOf(document.activeElement as HTMLElement);
    const to = { ArrowDown: i + 1, ArrowUp: i < 0 ? rows.length - 1 : i - 1, Home: 0, End: rows.length - 1 }[e.key];
    if (e.key === "Escape" || e.key === "Tab") close();
    else if (to !== undefined) rows[Math.max(0, Math.min(rows.length - 1, to))].focus();
    else if (e.key === "Enter" || e.code === "Space") rows[i]?.click();
    e.preventDefault();
  }

  return {
    id: "cut-menu",
    mount() {
      if (!EDIT) return;
      A("#fold").addEventListener("contextmenu", open);
      menu.addEventListener("contextmenu", (e) => e.preventDefault());
      window.addEventListener("keydown", (e) => { if (menu.isConnected) keys(e); }, { capture: true });
      window.addEventListener("mousedown", (e) => {
        if (!menu.isConnected || (e.target instanceof Node && menu.contains(e.target))) return;
        close();
        // the click that puts the menu away does nothing else on the lane
        if (e.target === A("#fold") && e.button === 0 && !e.ctrlKey) { foldClicks.pressed(); e.stopPropagation(); e.preventDefault(); }
      }, { capture: true });
      window.addEventListener("wheel", close, { capture: true, passive: true });
      window.addEventListener("blur", close);
      window.addEventListener("resize", close);
    },
    commands: [],
  };
}
