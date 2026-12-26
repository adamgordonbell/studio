// client/widgets/sections.ts — where in the episode you are: Episode › the section, above the fold lane.
//
// The section's name opens the list of them; picking one shows it, Episode shows them all. The tip
// names the section under the pointer on the overview. A composition without headings has none of it.
//
// In: the store's sections, and which one the lane last drew as current (`at`). Out: DOM, and the
// fold's own commands. It never imports another widget; main.ts wires what crosses.

import { A } from "../dom.js";
import { exec, type Widget } from "../registry.js";
import { store } from "../store.js";
import { fmtR } from "../util.js";
import type { Section } from "../../lib/fst/sections.js";

export interface SectionsWidget {
  widget: Widget;
  /** the lane was drawn with this section current; -1 for none */
  at: (i: number) => void;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = text;
  return e;
}

export function createSections(): SectionsWidget {
  const V = store.state.view;
  const crumb = el("span", "crumb"), all = el("button", "crumball", "Episode"), here = el("button", "crumbhere"), name = el("span", "crumbname"), where = el("span", "crumbwhere");
  const menu = el("div", "secmenu"), tip = el("div", "sectip");
  let shown: { of: readonly Section[]; i: number } | null = null;
  const length = (s: Section): string => fmtR(s.t1 - s.t0);

  function close(): void { menu.remove(); here.setAttribute("aria-expanded", "false"); }
  function choose(i: number): void { close(); here.blur(); exec("fold.showSection", i); }
  function open(): void {
    const on = shown?.i ?? -1;
    menu.replaceChildren(...V.sections.map((s, i) => {
      const row = el("button", i === on ? "secrow on" : "secrow");
      row.title = s.text;
      row.append(el("span", "secn", String(i + 1)), el("span", "sect", s.text), el("span", "sectime", fmtR(s.t0)), el("span", "sectime", length(s)));
      row.onclick = () => choose(i);
      return row;
    }));
    crumb.append(menu);
    here.setAttribute("aria-expanded", "true");
    const row = menu.children[Math.max(0, on)];
    if (row instanceof HTMLElement) { row.focus(); row.scrollIntoView({ block: "center" }); }
  }

  /** The open list has the keyboard: none of the page's keys act on the timeline under it. */
  function keys(e: KeyboardEvent): void {
    if (!menu.isConnected || e.metaKey || e.ctrlKey) return;
    const rows = [...menu.children] as HTMLElement[], i = rows.indexOf(document.activeElement as HTMLElement);
    const to = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: rows.length - 1 }[e.key];
    if (e.key === "Tab") { close(); return; }
    e.stopPropagation();
    if (e.key === "Escape") { close(); here.blur(); }
    else if (e.key === "Enter" || e.code === "Space") { if (i >= 0) choose(i); }
    else if (to !== undefined) rows[Math.max(0, Math.min(rows.length - 1, to))].focus();
    else return;
    e.preventDefault();
  }

  function at(i: number): void {
    if (shown?.of === V.sections && shown.i === i) return;
    if (shown?.of !== V.sections) { close(); tip.remove(); }
    shown = { of: V.sections, i };
    const s = V.sections[i], n = V.sections.length;
    crumb.parentElement?.classList.toggle("sectioned", n > 0);
    name.textContent = s?.text ?? "sections";
    here.title = s?.text ?? "";
    where.textContent = s ? `${i + 1} of ${n} · ${length(s)}` : "";
  }

  return {
    at,
    widget: {
      id: "sections",
      mount() {
        here.append(name, el("span", "crumbmore", "▾"));
        here.setAttribute("aria-haspopup", "true");
        crumb.append(all, el("span", "crumbsep", "›"), here, where);
        A("#hdr").before(crumb);
        all.onclick = () => { all.blur(); exec("fold.showAll"); };
        here.onclick = () => { if (menu.isConnected) close(); else open(); };
        crumb.addEventListener("keydown", keys);
        window.addEventListener("mousedown", (e) => { if (menu.isConnected && !(e.target instanceof Node && crumb.contains(e.target))) close(); }, { capture: true });
      },
      commands: [
        { id: "section.tip", run(on) {
          const s = on && V.sections[on.i];
          if (!s) { tip.remove(); return; }
          tip.replaceChildren(el("b", "", s.text), el("span", "", `${fmtR(s.t0)} · ${length(s)}`));
          document.body.append(tip);
          tip.style.left = Math.max(8, Math.min(window.innerWidth - tip.offsetWidth - 8, on.x - tip.offsetWidth / 2)) + "px";
          tip.style.top = on.y + "px";
        } },
      ],
    },
  };
}
