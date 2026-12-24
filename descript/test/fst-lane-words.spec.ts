/**
 * fst-lane-words.spec.ts — no word of a source lane is hidden: at every zoom each has a mark on the
 * canvas or is counted in one, and one that is not heard says why.
 *
 * What a mark is, is unit-tested in test/client-word-marks.test.ts, and a word's state in
 * test/lane-words.test.ts. Here: the page, over a stretch of crosstalk with a silence in it.
 */
import type { Page } from "@playwright/test";
import type { LaneMarks } from "../client/source-frame.js";
import type { LaneWord, LaneWordState } from "../lib/fst/lane-words.js";
import { test, expect } from "./fst-offline-server.js";

type FstWin = Window & typeof globalThis & {
  __fst(): { scrollX: number; segs: { type: string; x: number; w: number }[] };
  __src(): { w0: number; w1: number; rect: { left: number; top: number; width: number }; words: LaneMarks[] | null; lanes: { NT: number; ref: string; cssH: number; rulerCss: number } | null };
  __srcFocusAt(t: number, px?: number): unknown;
  __state(): { view: { srcWordsByRef: Record<string, LaneWord[]> } };
};

/** Adam is silenced from 5718.6 to 5722.1, and both talk after it. */
const AT = 5722;
/** Too far out for texts, as the page opens, and close. */
const ZOOMS = [5, 32, 120];

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => typeof (window as FstWin).__fst === "function" && (window as FstWin).__fst().segs.length > 0);
  await page.evaluate(() => {
    const st = (window as FstWin).__fst(), c = document.querySelector("#fold")!, r = c.getBoundingClientRect(), s = st.segs.find((s) => s.type === "kept" && s.w > 80)!;
    c.dispatchEvent(new MouseEvent("click", { clientX: r.left + s.x + s.w / 2 - st.scrollX, clientY: r.top + 130, bubbles: true }));
  });
  await page.waitForFunction(() => !!(window as FstWin).__src().lanes);
});

/** The words of the window from the data, and the marks drawn for them, lane by lane. */
const look = (page: Page, zoom: number) => page.evaluate(([at, px]) => {
  const w = window as FstWin;
  w.__srcFocusAt(at, px);
  const s = w.__src(), words = w.__state().view.srcWordsByRef[s.lanes!.ref].filter((x) => x.t >= s.w0 && x.t < s.w1);
  return s.words!.map(({ lane, marks }) => ({ data: words.filter((x) => x.k === lane), marks }));
}, [AT, zoom]);

const key = (w: LaneWord) => `${w.t}|${w.w}|${w.state}`;

for (const zoom of ZOOMS) {
  test(`at ${zoom} px/s every word of each lane has a mark or is in a count, with its state`, async ({ page }) => {
    const lanes = await look(page, zoom);
    expect(lanes.length).toBe(2);
    for (const { data, marks } of lanes) {
      expect(data.length).toBeGreaterThan(0);
      expect(marks.flatMap((m) => (m.kind === "many" ? m.words : [m.word])).map(key).sort()).toEqual(data.map(key).sort());
    }
    const has = (state: LaneWordState) => lanes.some(({ data }) => data.some((w) => w.state === state));
    expect(has("silenced"), "a word under the silence").toBe(true);
    expect(has("dominated"), "a word the sequence does not have").toBe(true);
  });
}

test("each mark is on the canvas, and its hover says the word and why it is not heard", async ({ page }) => {
  for (const zoom of ZOOMS) {
    const lanes = await look(page, zoom);
    const blank = await page.evaluate(() => {
      const s = (window as FstWin).__src(), cv = document.querySelector<HTMLCanvasElement>("#src")!, k = cv.width / s.rect.width, l = s.lanes!, band = (cv.height - l.rulerCss * k) / l.NT;
      return s.words!.flatMap(({ lane, marks }) => marks.filter((m) => {
        if (m.x + 4 > cv.width) return false;   // it starts on the last pixels
        const foot = l.rulerCss * k + (lane + 1) * band, y = m.kind === "text" ? foot - 23 : foot - 41;
        const d = cv.getContext("2d")!.getImageData(m.x, y, Math.max(8, Math.min(m.w + 3, cv.width - m.x)), m.kind === "text" ? 21 : 15).data;
        for (let i = 0; i < d.length; i += 4) if (Math.max(d[i], d[i + 1], d[i + 2]) > 100) return false;
        return true;
      }));
    });
    expect(blank, `marks with nothing drawn at ${zoom} px/s`).toEqual([]);

    const box = await page.evaluate(() => { const s = (window as FstWin).__src(), l = s.lanes!, r = document.querySelector("#src")!.getBoundingClientRect(); return { left: r.left, top: r.top, ruler: l.rulerCss, h: (l.cssH - l.rulerCss) / l.NT }; });
    for (const [state, why] of [["silenced", "under a silence"], ["dominated", "not in the sequence"]] as const) {
      const lane = lanes.findIndex(({ marks }) => marks.some((m) => (m.kind === "many" ? m.words : [m.word]).some((w) => w.state === state)));
      const m = lanes[lane].marks.find((m) => (m.kind === "many" ? m.words : [m.word]).some((w) => w.state === state))!;
      await page.mouse.move(box.left + (m.x + m.w / 2) / 2, box.top + box.ruler + (lane + 1) * box.h - (m.kind === "text" ? 5 : 16));
      const title = await page.locator("#src").getAttribute("title");
      expect(title).toContain(why);
      expect(title).toContain(m.kind === "many" ? `${m.words.length} words` : `“${m.word.w}”`);
    }
  }
});
