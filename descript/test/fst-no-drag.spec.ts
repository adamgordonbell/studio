/**
 * fst-no-drag.spec.ts — editing without holding the button: ⇧ click to select, [ and ] to trim to the
 * playhead, and the arrow keys on a picked edge. Each is driven in a real browser on the offline fixture.
 */
import type { Page } from "@playwright/test";
import { test, expect } from "./fst-offline-server.js";

/** an edit is on the page at once; this only has to outlast a busy machine */
const SETTLE = 15_000;
/** ⌘Z right after an edit waits for the server to list that edit: 2 s, 10 s on a machine running every suite. */
const UNDO = 40_000;

interface Seg { type: string; tauId?: string; sourceStart: number; sourceEnd: number; outStart: number; outEnd: number; x: number; w: number }
interface Snap { scrollX: number; pxps: number; total: number; headC: number; segs: Seg[]; foldSel: { t0: number; t1: number } | null;
  edge: { tauId: string; edge: string } | null; playing: boolean; aud: { range: [number, number] | null };
  laneSel: { lane: number; s0: number; s1: number } | null }
type Win = Window & { __fst(): Snap; __srcFocusAt(t: number, px?: number): unknown;
  __src(): { w0: number; w1: number; rect: { left: number; top: number; width: number; height: number }; lanes: { NT: number; cssH: number; rulerCss: number; taus: [number, number][][] } } };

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
    await expect.poll(async () => (await snap(page)).total, { timeout: UNDO }).toBeCloseTo(before.total, 2);
  });
}

/** the fold lane's picked edge, and the clip it is on */
const edgeOf = (page: Page): Promise<{ tauId: string; edge: string } | null> => page.evaluate(() => (window as unknown as Win).__fst().edge);

test("↓ picks the next edge, ← ← moves it two words as one edit, Space plays across it, ⌘Z takes both back", async ({ page }) => {
  const c = await wideClip(page), before = await snap(page);
  await page.mouse.click(c.right - 60, c.y);
  await page.keyboard.press("ArrowDown");
  expect(await edgeOf(page)).toEqual({ tauId: c.id, edge: "end" });
  let trims = 0;
  page.on("request", (r) => { if (r.url().includes("/edit/trim")) trims++; });
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Space");   // before the run would save itself
  await expect.poll(async () => clipOf(await snap(page), c.id)!.sourceEnd, { timeout: SETTLE }).toBeLessThan(c.seg.sourceEnd - 0.05);
  await expect.poll(async () => (await snap(page)).playing, { timeout: SETTLE }).toBe(true);
  const s = await snap(page), join = clipOf(s, c.id)!.outEnd;
  expect(s.aud.range![0]).toBeLessThan(join);
  expect(s.aud.range![1]).toBeGreaterThan(join);
  await page.keyboard.press("Space");
  expect(trims).toBe(1);
  expect(await edgeOf(page), "still picked, for the next arrow").toEqual({ tauId: c.id, edge: "end" });
  await page.keyboard.press("ControlOrMeta+z");
  await expect.poll(async () => (await snap(page)).total, { timeout: UNDO }).toBeCloseTo(before.total, 2);
});

test("a run of arrows saves itself when it pauses; ⌥ moves a hair", async ({ page }) => {
  const c = await wideClip(page);
  await page.mouse.click(c.right - 60, c.y);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Alt+ArrowLeft");
  await page.keyboard.press("Alt+ArrowLeft");
  await expect.poll(async () => c.seg.sourceEnd - clipOf(await snap(page), c.id)!.sourceEnd, { timeout: SETTLE }).toBeCloseTo(0.06, 2);
});

test("← then ↓ at once: the move is saved, and the next edge has the pick and the listen", async ({ page }) => {
  const c = await wideClip(page);
  await page.mouse.click(c.right - 60, c.y);
  await page.keyboard.press("ArrowDown");
  await page.evaluate(() => { for (const key of ["ArrowLeft", "ArrowDown"]) document.body.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true })); });
  await expect.poll(async () => clipOf(await snap(page), c.id)!.sourceEnd, { timeout: SETTLE }).toBeLessThan(c.seg.sourceEnd - 0.02);
  await expect.poll(async () => (await edgeOf(page))!.edge, { timeout: SETTLE }).toBe("start");
  await page.waitForTimeout(500);
  const s = await snap(page), e = (await edgeOf(page))!, [a, b] = s.aud.range!;
  expect((a + b) / 2).toBeCloseTo(clipOf(s, e.tauId)!.outStart, 1);
});

test("esc puts a run back unsaved, then lets go of the edge", async ({ page }) => {
  const c = await wideClip(page);
  let writes = 0;
  page.on("request", (r) => { if (r.url().includes("/edit/")) writes++; });
  await page.mouse.click(c.right - 60, c.y);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(700);   // longer than a run waits
  expect(clipOf(await snap(page), c.id)!.sourceEnd).toBe(c.seg.sourceEnd);
  expect(await edgeOf(page)).not.toBeNull();
  await page.keyboard.press("Escape");
  expect(await edgeOf(page)).toBeNull();
  expect(writes).toBe(0);
});

test("a click on an edge picks it, one on the clip lets go; from far out ↓ zooms in to where edges show", async ({ page }) => {
  const c = await wideClip(page);
  await page.mouse.click(c.right, c.y);
  expect(await edgeOf(page)).toEqual({ tauId: c.id, edge: "end" });
  await page.keyboard.press("Escape");
  await page.mouse.click(c.right - 60, c.y);
  expect(await edgeOf(page)).toBeNull();
  await page.evaluate(() => { const f = document.querySelector("#fold")!, r = f.getBoundingClientRect();
    f.dispatchEvent(new WheelEvent("wheel", { deltaY: 3000, shiftKey: true, clientX: r.left + 200, clientY: r.top + 130, bubbles: true, cancelable: true })); });
  expect((await snap(page)).pxps).toBeLessThan(14);
  await page.keyboard.press("ArrowDown");
  const s = await snap(page), e = (await edgeOf(page))!, on = clipOf(s, e.tauId)!, x = (e.edge === "end" ? on.x + on.w : on.x) - s.scrollX;
  expect(s.pxps).toBeGreaterThan(14);
  expect(x).toBeGreaterThan(0);
  expect(x).toBeLessThan((await page.locator("#fold").boundingBox())!.width);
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
  await expect(page.locator("#keylist .khow")).toContainText("↓ goes to the next cut");
  await expect(page.locator("#keylist .krow").filter({ hasText: "start / end to the playhead" })).toBeVisible();
});
