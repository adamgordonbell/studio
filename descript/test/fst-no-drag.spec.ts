/**
 * fst-no-drag.spec.ts — editing without holding the button: ⇧ click to select, [ and ] to trim to the
 * playhead, and T to move an edge. Each is driven in a real browser on the offline fixture.
 */
import type { Page } from "@playwright/test";
import { test, expect } from "./fst-offline-server.js";

/** an edit is on the page at once; this only has to outlast a busy machine */
const SETTLE = 15_000;

interface Seg { type: string; tauId?: string; sourceStart: number; sourceEnd: number; outStart: number; outEnd: number; x: number; w: number }
interface Snap { scrollX: number; pxps: number; total: number; headC: number; segs: Seg[]; foldSel: { t0: number; t1: number } | null;
  laneSel: { lane: number; s0: number; s1: number } | null }
type Win = Window & { __fst(): Snap; __srcFocusAt(t: number, px?: number): unknown;
  __src(): { w0: number; w1: number; rect: { left: number; top: number; width: number; height: number }; lanes: { NT: number; cssH: number; rulerCss: number; taus: [number, number][][] } };
  __state(): { interaction: { drag: unknown } } };

const snap = (page: Page): Promise<Snap> => page.evaluate(() => (window as unknown as Win).__fst());
const kept = (s: Snap): number => s.segs.filter((c) => c.type === "kept").length;
const clipOf = (s: Snap, id: string): Seg | undefined => s.segs.find((c) => c.tauId === id);

/** A clip with 170 px of it on screen, its right edge included; y is in the half where that edge wins at a join. */
async function wideClip(page: Page): Promise<{ id: string; left: number; right: number; y: number; seg: Seg }> {
  const box = (await page.locator("#fold").boundingBox())!, s = await snap(page);
  for (const c of s.segs) {
    const left = Math.max(20, c.x - s.scrollX), right = c.x + c.w - s.scrollX;
    if (c.type === "kept" && c.tauId && right < box.width - 60 && right - left > 170) return { id: c.tauId, left: box.x + left, right: box.x + right, y: box.y + 130, seg: c };
  }
  throw new Error("no kept clip with 170 px on screen");
}

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => typeof (window as unknown as Win).__fst === "function" && (window as unknown as Win).__fst().segs.length > 0);
});

test("click, then ⇧ click selects between them; another ⇧ click moves the nearer end; ⌫ deletes it", async ({ page }) => {
  const c = await wideClip(page), before = await snap(page);
  await page.mouse.click(c.left + 50, c.y);
  const head = (await snap(page)).headC;
  await page.keyboard.down("Shift");
  await page.mouse.click(c.left + 110, c.y);
  const one = await snap(page);
  expect(one.foldSel!.t0).toBeCloseTo(head, 2);
  expect(one.foldSel!.t1 - one.foldSel!.t0).toBeCloseTo(60 / one.pxps, 1);
  expect(one.headC, "a ⇧ click is not a seek").toBeCloseTo(head, 3);
  await page.mouse.click(c.left + 130, c.y);
  await page.keyboard.up("Shift");
  const two = await snap(page);
  expect(two.foldSel!.t0).toBeCloseTo(head, 2);
  expect(two.foldSel!.t1).toBeGreaterThan(one.foldSel!.t1);
  const span = two.foldSel!.t1 - two.foldSel!.t0;
  await page.keyboard.press("Backspace");
  await expect.poll(async () => (await snap(page)).total, { timeout: SETTLE }).toBeCloseTo(before.total - span, 1);
  expect(kept(await snap(page))).toBe(kept(before) + 1);
});

for (const [key, edge] of [["[", "start"], ["]", "end"]] as const) {
  test(`${key} trims the clip's ${edge} to the playhead, in one undo`, async ({ page }) => {
    const c = await wideClip(page), before = await snap(page);
    await page.mouse.click(edge === "start" ? c.left + 60 : c.right - 60, c.y);
    const head = (await snap(page)).headC, gone = edge === "start" ? head - c.seg.outStart : c.seg.outEnd - head;
    await page.keyboard.press(key);
    await expect.poll(async () => (await snap(page)).total, { timeout: SETTLE }).toBeCloseTo(before.total - gone, 1);
    const after = await snap(page);
    expect(kept(after), "trimmed, not split").toBe(kept(before));
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(async () => (await snap(page)).total, { timeout: SETTLE }).toBeCloseTo(before.total, 2);
  });
}

test("T held: the nearest edge follows the pointer with no button down, and drops when T is let go", async ({ page }) => {
  const c = await wideClip(page);
  const sent = page.waitForResponse((r) => r.url().includes("/edit/trim"));
  await page.mouse.move(c.right - 25, c.y);   // near the edge, out of a press's reach
  await page.keyboard.down("t");
  await page.mouse.move(c.right - 85, c.y, { steps: 10 });
  await page.keyboard.up("t");
  expect((await sent).ok()).toBeTruthy();
  const want = c.seg.sourceEnd - 60 / (await snap(page)).pxps;
  await expect.poll(async () => Math.abs((clipOf(await snap(page), c.id)?.sourceEnd ?? 1e9) - want), { timeout: SETTLE }).toBeLessThan(0.2);
});

test("at a join, the lower half of the lane takes the right clip's start", async ({ page }) => {
  const c = await wideClip(page);
  await page.mouse.move(c.right + 3, c.y + 100);
  await page.keyboard.down("t");
  const drag = await page.evaluate(() => (window as unknown as Win).__state().interaction.drag) as { edge: string; tauId: string };
  await page.keyboard.press("Escape");
  await page.keyboard.up("t");
  expect(drag.edge).toBe("start");
  expect(drag.tauId).not.toBe(c.id);
});

test("T tapped: the edge stays held, a click drops it without seeking", async ({ page }) => {
  const c = await wideClip(page), head = (await snap(page)).headC;
  await page.mouse.move(c.right - 10, c.y);
  await page.keyboard.press("t");
  await page.mouse.move(c.right - 70, c.y, { steps: 10 });
  const sent = page.waitForResponse((r) => r.url().includes("/edit/trim"));
  await page.mouse.click(c.right - 70, c.y);
  expect((await sent).ok()).toBeTruthy();
  expect((await snap(page)).headC).toBeCloseTo(head, 3);
});

test("T then esc puts the edge back and writes nothing", async ({ page }) => {
  const c = await wideClip(page);
  let writes = 0;
  page.on("request", (r) => { if (r.url().includes("/edit/")) writes++; });
  await page.mouse.move(c.right - 10, c.y);
  await page.keyboard.down("t");
  await page.mouse.move(c.right - 70, c.y, { steps: 5 });
  await page.keyboard.press("Escape");
  await page.keyboard.up("t");
  await page.mouse.move(c.right - 90, c.y);
  expect(await page.evaluate(() => (window as unknown as Win).__state().interaction.drag)).toBeNull();
  expect(clipOf(await snap(page), c.id)!.sourceEnd).toBe(c.seg.sourceEnd);
  expect(writes).toBe(0);
});

test("⇧ click on a microphone's lane selects from its playhead", async ({ page }) => {
  const c = await wideClip(page);
  await page.mouse.click(c.left + 60, c.y);   // the lanes are the selected clip's
  await page.waitForFunction(() => !!(window as unknown as Win).__src().lanes);
  const at = await page.evaluate(() => {
    const w = window as unknown as Win;
    const long = w.__src().lanes.taus[0].find(([a, b]) => b - a > 3)!;
    w.__srcFocusAt((long[0] + long[1]) / 2, 200);
    const s = w.__src(), laneH = (s.lanes.cssH - s.lanes.rulerCss) / s.lanes.NT;
    return { x: s.rect.left + s.rect.width / 2, y: s.rect.top + s.lanes.rulerCss + laneH * 0.6 };
  });
  await page.mouse.click(at.x, at.y);
  await page.keyboard.down("Shift");
  await page.mouse.click(at.x + 80, at.y);
  await page.keyboard.up("Shift");
  const sel = (await snap(page)).laneSel;
  expect(sel?.lane).toBe(0);
  expect(sel!.s1 - sel!.s0).toBeCloseTo(80 / 200, 1);
});

test("the keys panel opens with how to cut without dragging", async ({ page }) => {
  await expect(page.locator("#keylist .khow")).toContainText("hold T and move");
  await expect(page.locator("#keylist .krow").filter({ hasText: "start / end to the playhead" })).toBeVisible();
});
