// client/hint.ts — the one-line status at the right of the toolbar (#hint).
//
// Input: what to say and whether it is a failure. It must not know who is saying it. A failure
// carries the page's ⚠ (a style on .bad, so the text is only the message) as well as red, and
// stays until the next message; anything else clears itself.
import { A } from "./dom.js";

const SHOWN_MS = 3500;

export function showHint(msg: string, bad = false): void {
  const h = A("#hint");
  if (!h) return;
  h.style.color = bad ? "#ff6b6b" : "#7fd6a0";
  h.classList.toggle("bad", bad);
  h.textContent = msg;
  if (!bad) setTimeout(() => { if (h.textContent === msg) { h.textContent = ""; h.style.color = ""; } }, SHOWN_MS);
}
