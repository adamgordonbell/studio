// client/hint.ts — the one-line status at the right of the toolbar (#hint).
//
// Input: what to say and whether it is a failure. It must not know who is saying it. A failure
// carries the page's ⚠ (a style on .bad, so the text is only the message) as well as red, and
// stays until the next message; anything else clears itself. `why` is the message in full: it
// shows on hover and turns the line amber (a refusal with a reason, as against a plain failure).
import { A } from "./dom.js";

const SHOWN_MS = 3500;

export function showHint(msg: string, bad = false, why?: string): void {
  const h = A("#hint");
  if (!h) return;
  h.style.color = why ? "#ffd77a" : bad ? "#ff6b6b" : "#7fd6a0";
  h.title = why ?? "";
  h.classList.toggle("bad", bad && !msg.startsWith("⚠")); // a message that brings its own ⚠ gets no second one
  h.textContent = msg;
  if (!bad) setTimeout(() => { if (h.textContent === msg) { h.textContent = ""; h.style.color = ""; } }, SHOWN_MS);
}

/** Said where a press would edit, from too far out to see what. */
export const TOO_FAR_OUT = "zoom in to edit here (⇧ scroll, or pinch)";
