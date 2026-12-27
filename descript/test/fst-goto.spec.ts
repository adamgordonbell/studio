/**
 * fst-goto.spec.ts — `GET /goto` moves the page that is already open: to another composition and a time in it, as its
 * deep link would, without playing and without another page. What the route answers is test/fst-goto.test.ts.
 */
import { test, expect } from "./fst-offline-server.js";
import { COMP, PROJECT } from "./fst-e2e-helpers.js";

type FstWin = Window & typeof globalThis & { __fst(): { comp: string; headC: number; playing: boolean; total: number; segs: unknown[] } };

test("a link moves the open page to its time, also while it plays, and to its composition", async ({ page, context, request }) => {
  await page.goto("/");
  await page.waitForFunction(() => typeof (window as FstWin).__fst === "function" && (window as FstWin).__fst().segs.length > 0);
  const at = () => page.evaluate(() => { const { comp, headC, playing } = (window as FstWin).__fst(); return { comp, headC, playing }; });
  const go = async (query: string) => {
    const r = await request.get(`/goto?${query}`);
    expect(r.status(), await r.text()).toBe(200);
    expect(await r.text()).toContain("1 page followed");
  };
  await go(`comp=${COMP}&t=12.5`);
  expect(await at()).toEqual({ comp: COMP, headC: 12.5, playing: false });
  expect(page.url()).toContain(`#project=${PROJECT}&comp=${COMP}&t=12.5`);

  await page.keyboard.press("Space");
  await page.waitForFunction(() => (window as FstWin).__fst().playing && (window as FstWin).__fst().headC > 12.6);
  await go(`comp=${COMP}&t=3`);
  await page.waitForTimeout(200);
  expect(await at()).toEqual({ comp: COMP, headC: 3, playing: false });

  const other = await page.evaluate((c) => [...document.querySelectorAll<HTMLOptionElement>("#pickComp option")].map((o) => o.value).find((v) => v !== c)!, COMP);
  await go(`comp=${encodeURIComponent(other)}&t=1`);
  expect(await at()).toEqual({ comp: other, headC: 1, playing: false });
  await expect(page.locator("#pickComp")).toHaveValue(other);
  expect(context.pages()).toHaveLength(1);
});

test("a link clicked before the editor page is connected takes it there when it is", async ({ page, context }) => {
  const link = await context.newPage();
  await link.goto(`/goto?comp=${COMP}&t=7`);
  await expect(link.locator("body")).toContainText("0 pages open: trying again");
  await page.goto("/");
  await expect(link.locator("body")).toContainText("1 page followed");
  await page.waitForFunction(() => { const f = (window as Partial<FstWin>).__fst?.(); return !!f && f.segs.length > 0 && f.headC === 7; });
});

test("loaded again, the page goes back to where the playhead was, and not to the time its link said", async ({ page }) => {
  const ready = () => page.waitForFunction(() => typeof (window as FstWin).__fst === "function" && (window as FstWin).__fst().segs.length > 0);
  const headC = () => page.evaluate(() => (window as FstWin).__fst().headC);
  await page.goto(`/#project=${PROJECT}&comp=${COMP}&t=12.5`);
  await ready();
  await expect.poll(headC).toBe(12.5);
  await page.locator("#goto").fill("0:40");
  await page.locator("#goto").press("Enter");
  await expect.poll(headC).toBe(40);
  await page.reload();
  await ready();
  await expect.poll(headC).toBe(40);
  await page.goto("about:blank");
  await page.goto(`/#project=${PROJECT}&comp=${COMP}`);
  await ready();
  await expect.poll(headC, "a new visit too").toBe(40);
});
