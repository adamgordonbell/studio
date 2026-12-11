import type { Page, Locator } from "playwright";
import { pick } from "./pick.js";

/**
 * A drawn cursor. Headless Chrome has no OS cursor, so the page draws one: a macOS-style arrow
 * (white fill, dark outline, soft shadow) that follows real mousemove events, plus a click ring.
 * It is appended to <html>, outside <body>, so the camera zoom (which transforms <body>) does not
 * scale or offset it.
 */
export const CURSOR_INIT_SCRIPT = `(() => {
  if (window.__captureCursor) return;
  window.__captureCursor = true;
  const make = () => {
    const c = document.createElement('div');
    c.id = '__cap_cursor';
    c.innerHTML = '<svg width="28" height="28" viewBox="0 0 28 28"><path d="M5 3 L5 23 L10 18 L13.5 25.5 L17 24 L13.6 16.8 L20.5 16.8 Z" fill="#fff" stroke="#111" stroke-width="1.6" stroke-linejoin="round"/></svg>';
    Object.assign(c.style, { position: 'fixed', left: '0px', top: '0px', width: '28px', height: '28px',
      zIndex: 2147483647, pointerEvents: 'none', transform: 'translate(-200px,-200px)',
      filter: 'drop-shadow(0 2px 3px rgba(0,0,0,.45))', willChange: 'transform' });
    document.documentElement.appendChild(c);
    const ring = document.createElement('div');
    ring.id = '__cap_ring';
    Object.assign(ring.style, { position: 'fixed', left: '0px', top: '0px', width: '36px', height: '36px', margin: '-18px 0 0 -18px',
      borderRadius: '50%', border: '3px solid rgba(140,110,255,.95)', zIndex: 2147483646, pointerEvents: 'none',
      opacity: '0', transform: 'scale(.4)' });
    document.documentElement.appendChild(ring);
    const pos = { x: -200, y: -200 };
    window.addEventListener('mousemove', (e) => {
      pos.x = e.clientX; pos.y = e.clientY;
      c.style.transform = 'translate(' + (e.clientX - 5) + 'px,' + (e.clientY - 3) + 'px)';
    }, true);
    window.__capPulse = (x, y) => {
      ring.style.left = x + 'px'; ring.style.top = y + 'px';
      ring.animate([{ opacity: 1, transform: 'scale(.4)' }, { opacity: 0, transform: 'scale(1.5)' }],
        { duration: 450, easing: 'cubic-bezier(.2,.7,.3,1)' });
      c.animate([{ transform: c.style.transform + ' scale(1)' }, { transform: c.style.transform + ' scale(.85)' }, { transform: c.style.transform + ' scale(1)' }], { duration: 220 });
    };
  };
  if (document.documentElement) make(); else document.addEventListener('DOMContentLoaded', make);
})();`;

let cur = { x: -1, y: -1 };

/**
 * Event log for post-zoom (the recorder's <id>.events.json). clip() points this at the recorder;
 * every public move below reports once (type, cursor x/y, target box, wall-clock times).
 */
type Box = { x: number; y: number; width: number; height: number };
type Logged = {
  type: "glide" | "hover" | "click" | "navClick" | "scroll";
  t: number;
  start?: number;
  x?: number;
  y?: number;
  box?: Box | null;
  dy?: number;
};
let sink: ((e: Logged) => void) | null = null;
export function onCursorEvent(fn: ((e: Logged) => void) | null) {
  sink = fn;
}
export function logEvent(e: Logged) {
  sink?.(e);
}
const wall = () => Date.now() / 1000;
const rbox = (b: Box | null): Box | null =>
  b && { x: Math.round(b.x), y: Math.round(b.y), width: Math.round(b.width), height: Math.round(b.height) };

/**
 * Glide the cursor to (x, y) in CSS px over `ms`. The drawn cursor is animated in the page on
 * requestAnimationFrame (a frame per vsync, so it records at full rate), along an eased, slightly
 * arced path; a real mouse move lands at the end so hover states fire on the target.
 */
export async function glide(page: Page, x: number, y: number, ms = 700) {
  const start = wall();
  await moveTo(page, x, y, ms);
  logEvent({ type: "glide", start, t: wall(), x, y, box: null });
}

async function moveTo(page: Page, x: number, y: number, ms: number) {
  if (cur.x < 0) {
    // enter from just off the bottom-right quarter so the first appearance isn't a teleport
    const vp = page.viewportSize()!;
    cur = { x: vp.width * 0.75, y: vp.height + 20 };
    await page.mouse.move(cur.x, cur.y);
  }
  const from = { ...cur };
  await page.evaluate(
    ({ from, x, y, ms }) =>
      new Promise<void>((done) => {
        const c = document.getElementById("__cap_cursor");
        if (!c) return done();
        const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
        const lift = Math.min(40, Math.hypot(x - from.x, y - from.y) * 0.08);
        const t0 = performance.now();
        const step = (now: number) => {
          const t = Math.min(1, (now - t0) / ms);
          const e = ease(t);
          const px = from.x + (x - from.x) * e;
          const py = from.y + (y - from.y) * e - Math.sin(Math.PI * t) * lift;
          c.style.transform = "translate(" + (px - 5) + "px," + (py - 3) + "px)";
          if (t < 1) requestAnimationFrame(step);
          else done();
        };
        requestAnimationFrame(step);
      }),
    { from, x, y, ms },
  );
  await page.mouse.move(x, y); // real event at the end: hover state, and the cursor's resting place
  cur = { x, y };
}

/** Glide onto the centre of an element (hover states fire on the way). */
export async function hoverOn(page: Page, target: Locator, ms = 700) {
  const start = wall();
  const box = await moveOnto(page, target, ms);
  logEvent({ type: "hover", start, t: wall(), x: cur.x, y: cur.y, box });
}

async function moveOnto(page: Page, target: Locator, ms: number): Promise<Box | null> {
  const box = await (await pick(page, target)).boundingBox();
  if (!box) throw new Error("hoverOn: element not visible");
  await moveTo(page, box.x + box.width / 2, box.y + box.height / 2, ms);
  return rbox(box);
}

/**
 * A click for the camera only: glide to the element, press-pulse the cursor, but dispatch
 * NOTHING to the page. Use for Merge / Approve / Run, whose real click belongs to the live demo.
 */
export async function fakeClick(page: Page, target: Locator, ms = 700) {
  const start = wall();
  const box = await moveOnto(page, target, ms);
  logEvent({ type: "click", start, t: wall(), x: cur.x, y: cur.y, box });
  await page.evaluate(([x, y]) => (window as any).__capPulse?.(x, y), [cur.x, cur.y]);
  await page.waitForTimeout(450);
}

/**
 * A real click, for navigation only (tabs, "Files changed", expanding a log). The read-only guard
 * in browser.ts still aborts any write request it might trigger.
 */
export async function navClick(page: Page, target: Locator, ms = 700) {
  const t = await pick(page, target);
  const start = wall();
  const box = await moveOnto(page, t, ms);
  logEvent({ type: "navClick", start, t: wall(), x: cur.x, y: cur.y, box });
  await page.evaluate(([x, y]) => (window as any).__capPulse?.(x, y), [cur.x, cur.y]);
  await t.click(); // Playwright's click lands on the element's centre, where the drawn cursor already is
}

export function resetCursor() {
  cur = { x: -1, y: -1 };
}
