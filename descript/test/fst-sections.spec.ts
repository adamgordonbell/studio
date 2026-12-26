/**
 * fst-sections.spec.ts — the breadcrumb over the fold lane, its list of sections, and the lane from far out.
 */
import type { Page } from "@playwright/test";
import { test, expect } from "./fst-offline-server.js";
import { LONG_HEADING } from "./ui-edit-sections.js";

test.use({ sections: true });

interface Snap { headC: number; total: number; pxps: number; scrollX: number; playing: boolean; segs: { type: string; x: number; w: number; outStart: number; outEnd: number }[] }
const snap = (page: Page): Promise<Snap> => page.evaluate(() => (window as unknown as { __fst(): Snap }).__fst());
const foldW = async (page: Page): Promise<number> => (await page.locator("#fold").boundingBox())!.width;

test.beforeEach(async ({ page }) => {
  await page.goto("/");
  await page.waitForFunction(() => (window as unknown as { __fst?(): Snap }).__fst?.().segs.length);
});

test("the list opens from the breadcrumb; a pick goes there and fills the lane with it", async ({ page }) => {
  await expect(page.locator(".crumbname")).toHaveText("sections");   // the start is before the first heading
  const height = (await page.locator("#fold").boundingBox())!;
  await page.locator(".crumbhere").click();
  await expect(page.locator(".secrow .sect")).toHaveText(["Go", LONG_HEADING, "The Bitter Lesson"]);
  await page.locator(".secrow").nth(2).click();
  await expect(page.locator(".secmenu")).toHaveCount(0);
  await expect(page.locator(".crumbname")).toHaveText("The Bitter Lesson");
  await expect(page.locator(".crumbwhere")).toContainText("3 of 3");
  const s = await snap(page);
  expect(s.headC).toBeGreaterThan(5);
  expect((s.total - s.headC) * s.pxps / await foldW(page)).toBeCloseTo(0.94, 1);
  expect(await page.locator("#fold").boundingBox(), "the lane has not moved").toEqual(height);
});

test("a heading of any length stays in its line, its row and the page", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 700 });
  await page.locator(".crumbhere").click();
  const row = (await page.locator(".secrow").nth(1).boundingBox())!, first = (await page.locator(".secrow").nth(0).boundingBox())!;
  expect(row.height).toBe(first.height);
  await page.locator(".secrow").nth(1).click();
  await expect(page.locator(".crumbname")).toHaveText(LONG_HEADING);
  await expect(page.locator(".crumbhere")).toHaveAttribute("title", LONG_HEADING);
  const ph = (await page.locator(".sectioned").boundingBox())!, stat = (await page.locator("#stat").boundingBox())!;
  expect(ph.height).toBeLessThan(30);
  expect(stat.x + stat.width).toBeLessThanOrEqual(ph.x + ph.width + 1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("the open list has the keyboard: arrows and Enter pick, Esc closes, Space does not play", async ({ page }) => {
  await page.locator(".crumbhere").click();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Space");
  await expect(page.locator(".crumbname")).toHaveText(LONG_HEADING);
  expect((await snap(page)).playing).toBe(false);
  await page.locator(".crumbhere").click();
  await page.keyboard.press("Escape");
  await expect(page.locator(".secmenu")).toHaveCount(0);
  await page.locator(".crumbhere").click();
  await page.locator("#fold").click({ position: { x: 300, y: 200 } });
  await expect(page.locator(".secmenu")).toHaveCount(0);
});

test("Episode shows the whole of it; the overview names the section under the pointer", async ({ page }) => {
  await page.locator(".crumball").click();
  const s = await snap(page), last = s.segs[s.segs.length - 1], w = await foldW(page);
  expect(s.scrollX).toBe(0);
  expect((last.x + last.w) / w).toBeCloseTo(1, 1);
  await page.locator("#fold").hover({ position: { x: w - 40, y: 6 } });
  await expect(page.locator(".sectip")).toContainText("The Bitter Lesson");
  await page.mouse.click((await page.locator("#fold").boundingBox())!.x + w - 40, (await page.locator("#fold").boundingBox())!.y + 6);
  await expect(page.locator(".crumbname")).toHaveText("The Bitter Lesson");
  await page.locator("#src").hover();
  await expect(page.locator(".sectip")).toHaveCount(0);
});

test("the side panel's layers switch names and shading, both on until switched off, and the choice is kept", async ({ page }) => {
  const box = (label: string) => page.locator("#layerlist .lrow", { hasText: label }).locator("input");
  const layers = async (): Promise<void> => { if (!(await page.locator("#layerlist").isVisible())) await page.locator("#railLayers").click(); };
  await layers();
  await expect(box("section names")).toBeChecked();
  await expect(box("section shading")).toBeChecked();
  await box("section shading").uncheck();
  await page.reload();
  await page.waitForFunction(() => (window as unknown as { __fst?(): Snap }).__fst?.().segs.length);
  await layers();
  await expect(box("section shading")).not.toBeChecked();
  await expect(box("section names")).toBeChecked();
});
