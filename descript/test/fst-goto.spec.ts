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
