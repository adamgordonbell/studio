import type { Page, Locator } from "playwright";
import { pick } from "./pick.js";
import { logEvent } from "./cursor.js";

/**
 * In-page camera moves. Zoom transforms <body> (the cursor lives on <html>, so it stays put and
 * sharp); Chrome re-rasterises text at the new scale once the move ends, so the held frame is crisp.
 */
const EASE = "cubic-bezier(.45,0,.25,1)";

/**
 * Push in so `target` is centred at `scale` (or, with align "left", starts 6% in from the left —
 * for long log/code lines), clamped so no page edge shows.
 */
export async function zoomTo(page: Page, target: Locator, scale = 1.6, ms = 1200, align: "center" | "left" = "center") {
  const box = await (await pick(page, target)).boundingBox();
  if (!box) throw new Error("zoomTo: element not visible");
  if (postZoom()) {
    // Post-zoom capture: no in-page move (Studio's zoom=auto zooms later); log the target so the plan can.
    const start = Date.now() / 1000;
    await page.waitForTimeout(ms + 100);
    const r = (v: number) => Math.round(v);
    logEvent({
      type: "hover",
      start,
      t: Date.now() / 1000,
      x: r(box.x + box.width / 2),
      y: r(box.y + box.height / 2),
      box: { x: r(box.x), y: r(box.y), width: r(box.width), height: r(box.height) },
    });
    return;
  }
  await page.evaluate(
    ({ box, scale, ms, EASE, align }) => {
      const W = innerWidth,
        H = innerHeight;
      const cx = box.x + box.width / 2,
        cy = box.y + box.height / 2;
      const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
      const tx = clamp(align === "left" ? W * 0.06 - scale * box.x : W / 2 - scale * cx, W - scale * W, 0);
      const ty = clamp(H / 2 - scale * cy, H - scale * H, 0);
      const b = document.body;
      b.style.transformOrigin = "0 0";
      b.style.transition = `transform ${ms}ms ${EASE}`;
      b.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
    },
    { box, scale, ms, EASE, align },
  );
  await page.waitForTimeout(ms + 100);
}

/**
 * Supersampled (CAP_SUPERSAMPLE > 1) captures are zoomed afterwards by Studio (zoom=auto), so in-page
 * zoomTo/zoomOut only keep their timing (CAP_INPAGE_ZOOM=1 forces the in-page moves back on).
 */
export const postZoom = () => Number(process.env.CAP_SUPERSAMPLE ?? 1) > 1 && process.env.CAP_INPAGE_ZOOM !== "1";

export async function zoomOut(page: Page, ms = 1000) {
  if (postZoom()) return void (await page.waitForTimeout(ms + 100));
  await page.evaluate(
    ({ ms, EASE }) => {
      const b = document.body;
      b.style.transition = `transform ${ms}ms ${EASE}`;
      b.style.transform = "translate(0px, 0px) scale(1)";
    },
    { ms, EASE },
  );
  await page.waitForTimeout(ms + 100);
}

/**
 * Eased scroll of the nearest scrollable ancestor of `within` (or the window). SPAs scroll an
 * inner container, so window.scrollBy alone often does nothing.
 */
export async function smoothScroll(page: Page, dy: number, ms = 1500, within?: Locator) {
  const handle = within ? await within.elementHandle() : null;
  const start = Date.now() / 1000;
  const moved = await page.evaluate(
    ({ el, dy, ms }) =>
      new Promise<number>((done) => {
        const scrollable = (n: Element | null): Element => {
          for (let e = n; e; e = e.parentElement) {
            const s = getComputedStyle(e);
            if (/(auto|scroll|hidden)/.test(s.overflowY) && e.scrollHeight > e.clientHeight + 4) return e;
          }
          const doc = document.scrollingElement!;
          if (doc.scrollHeight > doc.clientHeight + 4) return doc;
          // fall back to the biggest scrollable element on the page
          let best: Element = doc;
          let bestArea = 0;
          for (const e of Array.from(document.querySelectorAll("*"))) {
            const s = getComputedStyle(e);
            if (/(auto|scroll)/.test(s.overflowY) && e.scrollHeight > e.clientHeight + 4) {
              const a = e.clientWidth * e.clientHeight;
              if (a > bestArea) {
                best = e;
                bestArea = a;
              }
            }
          }
          return best;
        };
        const target = scrollable(el as Element | null);
        const start = target.scrollTop;
        dy = Math.max(-start, Math.min(dy, target.scrollHeight - target.clientHeight - start));
        const fin = () => done(dy);
        const t0 = performance.now();
        const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
        const step = (now: number) => {
          const t = Math.min(1, (now - t0) / ms);
          target.scrollTop = start + dy * ease(t);
          if (t < 1) requestAnimationFrame(step);
          else fin();
        };
        requestAnimationFrame(step);
      }),
    { el: handle, dy, ms },
  );
  logEvent({ type: "scroll", start, t: Date.now() / 1000, dy: Math.round(moved) });
}

/**
 * Bring `target` to `offset` px from the top, smoothly. Uses the browser's own smooth
 * scrollIntoView (it walks every nested scroller, which SPAs are full of), then waits for it to settle.
 */
export async function scrollToEl(page: Page, target: Locator, offset = 140, ms = 1500) {
  const t = target.filter({ visible: true }).first();
  const box = await t.boundingBox();
  if (!box) throw new Error("scrollToEl: element not found");
  await smoothScroll(page, box.y - offset, ms, t); // eased, on the element's own scroller
  const after = await t.boundingBox();
  if (after && Math.abs(after.y - offset) > 60) {
    // the guessed scroller was wrong or clamped: let the browser bring it in (walks every scroller)
    await t.evaluate((el, offset) => {
      (el as HTMLElement).style.scrollMarginTop = offset + "px";
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }, offset);
    const start = Date.now() / 1000;
    await page.waitForTimeout(700);
    logEvent({ type: "scroll", start, t: Date.now() / 1000, dy: Math.round(after.y - offset) });
  }
}

export async function hold(page: Page, ms: number) {
  await page.waitForTimeout(ms);
}
