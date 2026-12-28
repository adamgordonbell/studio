// client/waiting.ts — the badge beside the clock: how many edits Descript does not have yet, whether the line is
// down, how many need the person; and the window it opens, with each of those and the ways out of it.
//
//   in      the kept edits and the line (lib/fst/outbox.ts), and what to do on "go there" and "drop it"
//   out     DOM; its styles are the page's (cli/fst-html.ts)
//   not     what an edit is, or when it is sent
//
// Blue: on its way. Orange, with a sign: something is in the way. Never red against green.
import type { Kept, Line } from "../lib/fst/outbox.js";
import { fmt } from "./util.js";

export interface WaitingShown {
  line: Line;
  waiting: readonly Kept<unknown>[];
  held: readonly Kept<unknown>[];
  /** ignore marks on their way */
  notes: number;
  /** the browser would not store them */
  unstored: boolean;
  project: string;
  /** what goes with it when it is dropped */
  on: (id: string) => readonly unknown[];
}
export interface WaitingHands {
  goThere: (k: Kept<unknown>) => void;
  drop: (id: string) => void;
}

/** An edit is saved within a second or two: the badge comes up for one that is not. */
const LATE_MS = 3_000;
const many = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What the badge says; null: nothing. Pure, for the test. */
export function badgeOf(s: WaitingShown, now: number): { text: string; tone: "blue" | "orange"; title: string } | null {
  const n = s.waiting.length + s.notes, late = s.waiting.some((k) => now - k.when >= LATE_MS);
  const elsewhere = [...s.waiting, ...s.held].filter((k) => k.project !== s.project).length;
  if (s.line.up && s.held.length === 0 && !late && !s.unstored) return null;
  const parts = [
    ...(s.held.length > 0 ? [`⚠ ${s.held.length}`] : []),
    ...(!s.line.up ? [n > 0 ? `◌ offline · ${n}` : "◌ offline"] : late ? [`⇡ ${n}`] : []),
    ...(s.unstored ? ["⚠ not stored"] : []),
  ];
  const title = [
    ...(s.held.length > 0 ? [`${many(s.held.length, "edit")} could not be put in: click to see which, and why.`] : []),
    ...(!s.line.up ? [`Not saving: ${s.line.why ?? "no connection"}. You can go on editing: edits are kept in this browser and saved when it is back.`] : []),
    ...(n > 0 ? [`${many(n, "change")} not in Descript yet.`] : []),
    ...(elsewhere > 0 ? [`${many(elsewhere, "edit")} of another project: saved when that one is open.`] : []),
    ...(s.unstored ? ["This browser would not store them: keep the tab open until they are saved."] : []),
  ].join("\n");
  return { text: parts.join("  "), tone: s.held.length > 0 || !s.line.up || s.unstored ? "orange" : "blue", title };
}

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = ""): HTMLElementTagNameMap[K] => {
  const x = document.createElement(tag);
  x.className = cls;
  x.textContent = text;
  return x;
};

export function createWaiting(read: () => WaitingShown, hands: WaitingHands): { paint: () => void } {
  const badge = el("button", "waitbadge");
  badge.id = "waiting";
  badge.style.display = "none";
  badge.onclick = () => { open = !open; paint(); };
  document.querySelector("#time")?.after(badge);
  let open = false, known = 0, later: ReturnType<typeof setTimeout> | undefined;
  let box: HTMLElement | null = null;

  function paint(): void {
    const s = read(), b = badgeOf(s, Date.now());
    badge.style.display = b ? "" : "none";
    if (b) { badge.textContent = b.text; badge.title = b.title; badge.dataset.tone = b.tone; }
    clearTimeout(later);
    if (s.waiting.length > 0 && s.line.up) later = setTimeout(paint, LATE_MS + 50);
    if (s.held.length > known) open = true; // one more to decide about
    known = s.held.length;
    if (s.held.length + s.waiting.length === 0) open = false;
    draw(s);
  }
  function draw(s: WaitingShown): void {
    const had = box?.isConnected && box.contains(document.activeElement);
    box?.remove();
    box = null;
    if (!open) return;
    box = el("div", "waitbox");
    box.id = "waitbox";
    box.tabIndex = -1;
    box.setAttribute("role", "dialog");
    box.onkeydown = (e) => { e.stopPropagation(); if (e.key === "Escape") { open = false; paint(); } }; // no key here is an edit's
    const head = el("div", "waithead", s.held.length > 0 ? `⚠ ${many(s.held.length, "edit")} could not be put in` : `${many(s.waiting.length, "edit")} on the way to Descript`);
    head.dataset.tone = s.held.length > 0 ? "orange" : "blue";
    const close = el("button", "waitx", "×");
    close.title = "close (Esc)";
    close.onclick = () => { open = false; paint(); };
    head.append(close);
    box.append(head);
    for (const k of s.held) box.append(row(k, s));
    if (s.held.length === 0) for (const k of s.waiting) box.append(line(k));
    document.body.append(box);
    if (s.held.length > 0 && !had) box.focus();
  }
  const line = (k: Kept<unknown>): HTMLElement => {
    const what = el("div", "waitwhat", k.says.what);
    if (k.says.at !== undefined) what.append(el("span", "waitat", `${k.says.comp ? k.says.comp + " · " : ""}${fmt(k.says.at)}`));
    return what;
  };
  const row = (k: Kept<unknown>, s: WaitingShown): HTMLElement => {
    const r = el("div", "waitrow"), n = s.on(k.id).length;
    r.append(line(k), el("div", "waitwhy", (k.held?.how === "unsure" ? "Not sure: " : "Not made: ") + (k.held?.error ?? "")));
    if (k.held?.why) r.title = k.held.why;
    const ways = el("div", "waitways"), go = el("button", "", "go there"), drop = el("button", "", n > 0 ? `drop it and ${n} made on it` : "drop it");
    go.disabled = k.project !== s.project || k.says.at === undefined;
    go.title = "show the place, to make the edit again as things are now";
    drop.title = "forget the edit: the timeline stays as it is";
    go.onclick = () => { open = false; paint(); hands.goThere(k); };
    drop.onclick = () => hands.drop(k.id);
    ways.append(go, drop);
    r.append(ways);
    return r;
  };
  paint();
  return { paint };
}
